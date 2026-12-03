/**
 * `orchestrator_handoff` — Planner-only, sequential, model-only built-in tool
 * (WP-09, architecture §5.3 item 1).
 *
 * The tool performs no filesystem work and owns no state of its own: it only
 * validates the invariant, appends one `orchestrator:role(executor, handoff)`
 * entry, synchronises the runtime through `applyCommittedEntry`, and injects
 * the hidden executor anchor via `pi.sendMessage(..., { deliverAs: "steer" })`.
 *
 * P0-3: `runtime.stepRole` is deliberately NEVER touched here. It stays
 * `"planner"` until the next `turn_start`, so a same-message `[handoff, write]`
 * batch is still judged as Planner by every Guardrail hook.
 */

import { Type, type Static } from "typebox";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { validateEffectiveConfig, VIRTUAL_PROVIDER } from "../core/config-model.ts";
import { buildClosedCardSnapshot } from "../core/fold.ts";
import { NOTICES } from "../core/prompts.ts";
import { ENTRY_ROLE, MSG_NOTICE, PLAN_MAX_CHARS } from "../core/types.ts";
import type { PhaseCardSnapshot, RoleEntryData } from "../core/types.ts";
import type { SessionRuntime } from "../runtime/session-runtime.ts";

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
});

type HandoffParams = Static<typeof HandoffParameters>;

export interface HandoffResultDetails {
  readonly reviewRound: number;
  readonly truncated: boolean;
  /** Present on a denial; omitted on success. */
  readonly error?: string;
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

export function createHandoffTool(pi: ExtensionAPI, runtime: SessionRuntime): ToolDefinition {
  return {
    name: "orchestrator_handoff",
    label: "Orchestrator Handoff",
    description:
      "Hand the current Markdown Plan to the Executor. Planner only; one Handoff per Plan. " +
      "On a review send-back pass notes describing what must be fixed.",
    // No promptSnippet / promptGuidelines: the tool stays undeclared in Pi's
    // default system prompt and is only described by the active role section.
    exposure: "model-only",
    executionMode: "sequential",
    parameters: HandoffParameters,
    execute: async (
      _toolCallId: string,
      params: HandoffParams,
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: ExtensionToolContext,
    ): Promise<AgentToolResult<HandoffResultDetails>> => {
      const state = runtime.getState();
      const deny = (reason: string): AgentToolResult<HandoffResultDetails> =>
        result(
          `orchestrator_handoff: ${reason}`,
          { reviewRound: state.reviewRound, truncated: false, error: reason },
          true,
        );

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

      const plan = params.plan.trim();
      if (!plan.startsWith("# ") || !/^#\s+\S/.test(plan)) {
        return deny("plan must be Markdown starting with a non-empty '# ' heading.");
      }

      const truncated = plan.length > PLAN_MAX_CHARS;
      const storedPlan = truncated ? plan.slice(0, PLAN_MAX_CHARS) : plan;
      const notes =
        typeof params.notes === "string" && params.notes.trim() !== ""
          ? params.notes.trim()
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

      pi.appendEntry(ENTRY_ROLE, entry);
      runtime.applyCommittedEntry(ctx.sessionManager.getBranch().at(-1));

      pi.sendMessage(
        {
          customType: MSG_NOTICE,
          content: NOTICES.handoff,
          display: false,
          details: { v: 1, kind: "handoff", reviewRound, reason: "handoff" },
        },
        { deliverAs: "steer" },
      );

      // P0-3: do not assign runtime.stepRole — the current step remains Planner.
      const prefix =
        reviewRound === 0
          ? "Handoff accepted — the next step runs as the Executor and carries out the plan."
          : `Sent back to the Executor (review round ${reviewRound}) — the next step resumes the plan.`;
      return result(
        `${prefix}${truncated ? " The plan was truncated to the length limit." : ""}`,
        { reviewRound, truncated },
      );
    },
  };
}
