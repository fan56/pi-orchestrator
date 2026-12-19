/**
 * `orchestrator_handoff` — Planner-only, sequential, model-only built-in tool
 * (WP-09, architecture §5.3 item 1).
 *
 * The tool performs no filesystem work of its own beyond the task-graph
 * artifact: it validates the invariant, optionally validates the structured
 * task graph (`tasks[]` + `dependencyAnalysis`), appends one
 * `orchestrator:role(executor, handoff)` entry, synchronises the runtime
 * through `applyCommittedEntry`, and injects the hidden executor anchor via
 * `pi.sendMessage(..., { deliverAs: "steer" })` (call shape locked by the
 * compatibility line — never add `triggerTurn` here).
 *
 * With `tasks` (2 or more entries), the validated DAG opens a serial task run
 * (`runtime.taskRun = startTaskRun(...)`), is persisted to
 * `plan-<round>.tasks.json`, and the steer notice becomes the executor tail
 * notice with the task graph. Validation failures return `isError` before
 * anything is committed: they consume no review round and write no entry.
 *
 * `commitHandoff` is the programmatic commit entry (slash-skill direct run,
 * sync-v2 §4.7/§4.11); `OrchestratorHookCallbacks` is the type hooks.ts
 * consumes via `import type` only.
 *
 * P0-3: `runtime.stepRole` is deliberately NEVER touched here. It stays
 * `"planner"` until the next `turn_start`, so a same-message `[handoff, write]`
 * batch is still judged as Planner by every Guardrail hook.
 */

import { Type, type Static } from "typebox";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { validateEffectiveConfig, VIRTUAL_PROVIDER } from "../core/config-model.ts";
import { buildClosedCardSnapshot } from "../core/fold.ts";
import { executorStateNotice, NOTICES } from "../core/prompts.ts";
import { validatePlanTasks } from "../core/plan-tasks.ts";
import { startTaskRun } from "../core/task-ledger.ts";
import { writePlanTasks } from "../infra/plan-artifacts.ts";
import { ENTRY_ROLE, MSG_NOTICE, PLAN_MAX_CHARS } from "../core/types.ts";
import type { PhaseCardSnapshot, RoleEntryData } from "../core/types.ts";
import type { PlanTaskSpec } from "../core/task-types.ts";
import type { SessionRuntime } from "../runtime/session-runtime.ts";

const TaskSpecParameters = Type.Object({
  id: Type.String({
    description: "Task id matching ^[a-z][a-z0-9_-]{0,23}$; referenced by dependsOn.",
  }),
  title: Type.String({ description: "Short imperative title (<= 120 chars)." }),
  instruction: Type.String({ description: "Self-contained instructions for this task (<= 2000 chars)." }),
  verify: Type.String({ description: "How to verify this task is done (<= 500 chars)." }),
  dependsOn: Type.Array(Type.String(), {
    description: "Ids of tasks that must complete before this one starts. Empty for root tasks.",
  }),
  writes: Type.Array(Type.String(), {
    description:
      "Repo-relative file paths or directory prefixes this task may write; two tasks without a dependency path must not overlap. Empty array = read-only.",
  }),
  sharedResources: Type.Optional(
    Type.Array(Type.String(), {
      description: "Non-file resources two tasks without a dependency path must not both touch.",
    }),
  ),
  mode: Type.Optional(
    Type.Union([Type.Literal("inline"), Type.Literal("subagent")], {
      description: 'Execution mode; "subagent" runs inline on pi.',
    }),
  ),
});

const HandoffParameters = Type.Object({
  plan: Type.String({
    description:
      "The complete Markdown plan, starting with a '# ' heading, with Goal, Steps and Verification sections.",
  }),
  notes: Type.Optional(
    Type.String({
      description:
        "Review notes for the Executor on a send-back: what failed and what to fix. Omit on the first handoff.",
    }),
  ),
  tasks: Type.Optional(
    Type.Array(TaskSpecParameters, {
      description:
        "Structured task graph to execute serially in dependency order. Provide it whenever the work decomposes into 2+ steps; omit it for a simple single-threaded plan.",
    }),
  ),
  dependencyAnalysis: Type.Optional(
    Type.String({
      description:
        "One short paragraph on why this decomposition and its order are safe (required whenever tasks has 2 or more entries).",
    }),
  ),
});

type HandoffParams = Static<typeof HandoffParameters>;

export interface HandoffResultDetails {
  readonly reviewRound: number;
  readonly truncated: boolean;
  /** Present on a denial; omitted on success. */
  readonly error?: string;
}

/** Hook a host (hooks.ts) can pass to `createHandoffTool` (sync-v2 §4.7). */
export interface HandoffHook {
  /**
   * Called only before the first handoff of a plan (`state.plan === null`);
   * review send-backs never re-trigger it. Return `true` to abort: the tool
   * answers `isError` and writes no entry.
   */
  readonly beforeFirstHandoff?: (
    ctx: ExtensionToolContext,
    signal: AbortSignal | undefined,
  ) => Promise<boolean>;
}

/**
 * Extension callbacks consumed by hooks.ts via `import type` only (sync-v2
 * §4.11). All members optional; a missing `commitHandoff` makes the
 * slash-direct path skip silently.
 */
export interface OrchestratorHookCallbacks {
  readonly commitHandoff?: (
    ctx: ExtensionContext,
    input: Parameters<typeof commitHandoff>[3],
  ) => Promise<AgentToolResult<HandoffResultDetails>>;
}

function result(
  text: string,
  details: HandoffResultDetails,
  isError = false,
): AgentToolResult<HandoffResultDetails> {
  return {
    content: [{ type: "text", text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * First Handoff carries round 0; every send-back from a review phase advances
 * the round by one. A fresh user turn (`plan === null`) restarts at 0.
 */
function nextReviewRound(reviewRound: number, plan: string | null): number {
  return plan !== null ? reviewRound + 1 : 0;
}

/**
 * Programmatic handoff commit shared by the tool and the slash-skill direct
 * path (sync-v2 §4.7). Performs every invariant check, then appends the role
 * entry, folds it into the runtime, opens the task run for a validated task
 * graph and steers the executor anchor. Denials are pure: they consume no
 * review round and write no entry.
 */
export async function commitHandoff(
  pi: ExtensionAPI,
  runtime: SessionRuntime,
  ctx: ExtensionContext | ExtensionToolContext,
  input: {
    readonly plan: string;
    readonly notes?: string | null;
    readonly tasks?: readonly PlanTaskSpec[];
    readonly dependencyAnalysis?: string;
  },
): Promise<AgentToolResult<HandoffResultDetails>> {
  const state = runtime.getState();
  const deny = (reason: string): AgentToolResult<HandoffResultDetails> =>
    result(
      `orchestrator_handoff: ${reason}`,
      { reviewRound: state.reviewRound, truncated: false, error: reason },
      true,
    );

  if (runtime.pendingOff) {
    return deny("An /orchestrator off is pending; the handoff is refused.");
  }
  // WP-13b: a session the user closed with off stays closed — the handoff
  // must not re-enter an orchestration the user explicitly ended.
  if (runtime.userClosed()) {
    return deny("Orchestration was closed by the user; run /orchestrator on to re-activate.");
  }
  if (state.role === null) return deny("Orchestration is not active.");
  if (state.role !== "planner") {
    return deny("Only the Planner can hand off; finish without tool calls to return control.");
  }

  const effective = runtime.getEffectiveConfig(ctx.cwd);
  if (state.reviewRound >= effective.maxReviewRounds) {
    return deny(
      `Review round limit reached (${effective.maxReviewRounds}); report the outcome to the user.`,
    );
  }
  if (!validateEffectiveConfig(effective).valid) {
    return deny("Orchestrator configuration is invalid. Run /orchestrator config.");
  }

  const executor = effective.executor;
  if (
    executor.provider === "" ||
    executor.model === "" ||
    executor.provider === VIRTUAL_PROVIDER
  ) {
    return deny("Executor model is not configured. Run /orchestrator config.");
  }
  const physical = ctx.modelRegistry.find(executor.provider, executor.model);
  if (physical === undefined) {
    return deny(
      `Executor model "${executor.provider}/${executor.model}" was not found in the model catalog. Run /orchestrator config.`,
    );
  }
  if (!ctx.modelRegistry.hasConfiguredAuth(physical)) {
    return deny(
      `No credentials configured for "${executor.provider}" (Executor model). Run /login ${executor.provider}.`,
    );
  }

  const plan = input.plan.trim();
  if (!plan.startsWith("# ") || !/^#\s+\S/.test(plan)) {
    return deny("plan must be Markdown starting with a non-empty '# ' heading.");
  }

  // Structured task graph (sync-v2 §4.7): validated statically before anything
  // is committed, so a malformed DAG consumes no review round and writes no
  // entry. A missing `tasks` array — or a single task — degrades to the plain
  // serial loop (no validation, no task run, no artifact, plain handoff
  // notice): simple plans must not cost the Executor extra tool calls.
  const tasks = input.tasks;
  let taskOrder: readonly string[] = [];
  if (tasks !== undefined && tasks.length >= 2) {
    const validation = validatePlanTasks(tasks, {
      dependencyAnalysis: input.dependencyAnalysis,
      requireDependencyAnalysis: true,
    });
    if (!validation.ok) {
      return deny(`Invalid task graph: ${validation.errors.join("; ")}`);
    }
    taskOrder = validation.order;
  }
  const hasTasks = tasks !== undefined && tasks.length >= 2;

  const truncated = plan.length > PLAN_MAX_CHARS;
  const storedPlan = truncated ? plan.slice(0, PLAN_MAX_CHARS) : plan;
  const notes =
    typeof input.notes === "string" && input.notes.trim() !== ""
      ? input.notes.trim()
      : null;
  const reviewRound = nextReviewRound(state.reviewRound, state.plan);

  // Freeze the closing Planner card: the handoff tool call itself is now
  // done, and the persisted snapshot keeps at most one short reply preview.
  const activeCard = state.activeCard;
  let closedCard: PhaseCardSnapshot | undefined;
  if (activeCard !== null) {
    const snapshot = activeCard.card;
    const latestTool = snapshot.latestTool;
    const frozen: PhaseCardSnapshot =
      latestTool !== null &&
      latestTool.name === "orchestrator_handoff" &&
      latestTool.status === "running"
        ? { ...snapshot, latestTool: { ...latestTool, status: "done" } }
        : snapshot;
    closedCard = buildClosedCardSnapshot(frozen);
  }

  const entry: RoleEntryData = {
    v: 1,
    role: "executor",
    reason: "handoff",
    plan: storedPlan,
    ...(truncated ? { planTruncated: true } : {}),
    notes,
    reviewRound,
    prev: state.role,
    selection: {
      provider: executor.provider,
      model: executor.model,
      ...(executor.effort !== "" ? { effort: executor.effort } : {}),
    },
    phase: state.phase,
    // P2-4: this entry closes one Planner phase, not the whole turn;
    // executor steps from earlier phases must not be folded into it.
    phaseSteps: Math.max(0, state.turnSteps - state.executorSteps),
    ...(closedCard !== undefined ? { closedCard } : {}),
  };

  if (hasTasks && tasks !== undefined) {
    // Open the serial task run for this round and persist the DAG artifact
    // (best-effort: a failed write returns null and the handoff proceeds).
    runtime.taskRun = startTaskRun(tasks, taskOrder, reviewRound);
    writePlanTasks(ctx.sessionManager.getSessionId(), reviewRound, tasks);
  }

  pi.appendEntry(ENTRY_ROLE, entry);
  runtime.applyCommittedEntry(ctx.sessionManager.getBranch().at(-1));

  const notice =
    hasTasks && tasks !== undefined
      ? executorStateNotice({
          plan: storedPlan,
          notes,
          planTruncated: truncated,
          resume: false,
          stepCap: effective.executorStepCap,
          toolFailThreshold: effective.toolFailThreshold,
          tasks,
          order: taskOrder,
        })
      : NOTICES.handoff;

  pi.sendMessage(
    {
      customType: MSG_NOTICE,
      content: notice,
      display: false,
      details: { v: 1, kind: "handoff", reviewRound, reason: "handoff" },
    },
    // Call shape locked by the compatibility line (I-H1): steer, no triggerTurn.
    { deliverAs: "steer" },
  );

  // P0-3: do not assign runtime.stepRole — the current step remains Planner.
  const prefix =
    reviewRound === 0
      ? "Handoff accepted — the next step runs as the Executor and carries out the plan."
      : `Sent back to the Executor (review round ${reviewRound}) — the next step resumes the plan.`;
  const tasksLine = hasTasks && tasks !== undefined
    ? ` Tasks: ${tasks.length} (serial order: ${taskOrder.join(" → ")})`
    : "";
  return result(
    `${prefix}${truncated ? " The plan was truncated to the length limit." : ""}${tasksLine}`,
    { reviewRound, truncated },
  );
}

export function createHandoffTool(
  pi: ExtensionAPI,
  runtime: SessionRuntime,
  hooks: HandoffHook = {},
): ToolDefinition {
  return {
    name: "orchestrator_handoff",
    label: "Orchestrator Handoff",
    description:
      "Hand the current Markdown Plan — optionally with a structured tasks[] task graph — to the Executor. " +
      "Planner only; one Handoff per Plan. On a review send-back pass notes describing what must be fixed.",
    // No promptSnippet / promptGuidelines: the tool stays undeclared in Pi's
    // default system prompt and is only described by the active role section.
    exposure: "model-only",
    executionMode: "sequential",
    parameters: HandoffParameters,
    execute: async (
      _toolCallId: string,
      params: HandoffParams,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: ExtensionToolContext,
    ): Promise<AgentToolResult<HandoffResultDetails>> => {
      // beforeFirstHandoff fires only on the first handoff of a plan
      // (`state.plan === null`); review send-backs never re-trigger it.
      if (hooks.beforeFirstHandoff !== undefined && runtime.getState().plan === null) {
        const aborted = await hooks.beforeFirstHandoff(ctx, signal);
        if (aborted) {
          const state = runtime.getState();
          return result(
            "orchestrator_handoff: aborted before the first handoff by an extension hook.",
            {
              reviewRound: state.reviewRound,
              truncated: false,
              error: "aborted by beforeFirstHandoff",
            },
            true,
          );
        }
      }
      return commitHandoff(pi, runtime, ctx, params);
    },
  };
}

/**
 * Short English plan for the slash-skill direct-to-executor path (sync-v2
 * §4.7): names the skill and its arguments only — never embeds the skill body,
 * which the Executor loads itself by invoking the skill.
 */
export function skillRunPlan(name: string, args: string): string {
  const skill = name.trim();
  const argv = args.trim();
  const invocation = `/skill:${skill}${argv === "" ? "" : ` ${argv}`}`;
  return [
    "# Plan",
    "## Goal",
    `Run the skill "${skill}" with the arguments supplied by the user.`,
    "## Steps",
    `1. Invoke ${invocation} and follow its instructions exactly — verify: the skill's steps complete without errors.`,
    "## Verification",
    "- The skill finished and its outcome is reported with explicit evidence.",
  ].join("\n");
}
