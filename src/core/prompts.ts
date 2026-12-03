/**
 * Planner / Executor role prompts and implicit notice templates.
 *
 * Pure module: no Pi/TUI/Node runtime dependency and no module-level mutable
 * state. All authored text is English (Batch 1 scope); terminology follows
 * `CONTEXT.md` (Virtual Model, Planner, Executor, Plan, Handoff, Review Round,
 * Guardrail, Phase, Phase Card). The role section is injected into the first
 * system message by `context_with_system` only while a role is active.
 *
 * The Planner tool prose is rendered from the same policy table the Guardrail
 * enforces, so the prompt cannot drift from the allowlist in `policy.ts`.
 */

import {
  PLAN_MAX_CHARS,
  type OrchestratorReason,
  type OrchestratorRole,
} from "./types.ts";
import { PLANNER_ALLOWED_TOOLS, PLANNER_DENIED_GROUPS } from "./policy.ts";

/** Minimal structural view of `OrchestratorState` needed for prompt rendering. */
export interface RolePromptState {
  readonly role: OrchestratorRole | null;
  readonly reason: OrchestratorReason;
  readonly plan: string | null;
  readonly reviewRound: number;
  readonly planTruncated?: boolean;
  readonly notes?: string | null;
  readonly executorSteps?: number;
  readonly consecutiveFailures?: number;
  /** `prev === "executor"` with a fresh user message means an interrupted Executor. */
  readonly prev?: OrchestratorRole | null;
  /** Explicit override used by the runtime for the interrupted-recover path. */
  readonly interrupted?: boolean;
}

/** Effective numeric Guardrails from the resolved configuration. */
export interface RolePromptLimits {
  readonly executorStepCap: number;
  readonly toolFailThreshold: number;
  readonly maxReviewRounds: number;
}

// ---------------------------------------------------------------------------
// Implicit notices (single-line, display:false, English — architecture §4.3)
// ---------------------------------------------------------------------------

export const NOTICES = {
  handoff:
    "Handoff accepted — you are the Executor now. Carry out the Plan above step by step and reply with no tool call when it is done. Do not re-summarize the Planner's steps.",
  review:
    "Executor stopped. Review its work against the Plan: hand back with notes via orchestrator_handoff, or give the user the final answer.",
  progress: (steps: number) =>
    `Progress review: the Executor has run ${steps} steps. Review the work, then hand back with notes via orchestrator_handoff or give the user the final answer.`,
  toolFailures: (count: number) =>
    `The Executor hit ${count} consecutive tool failures. Review the work, then hand back with notes via orchestrator_handoff or give the user the final answer.`,
  abortedSummary:
    "Orchestration completed: Executor delivered the work, and the Planner's final reply was interrupted during review.",
} as const;

// ---------------------------------------------------------------------------
// Shared text
// ---------------------------------------------------------------------------

const COMMON = `# Orchestrator loop
Two roles take turns behind one Virtual Model: the Planner (plans and reviews; never runs the work) and the Executor (carries out the Plan). The "Your role" heading below identifies your role in this step. Reply in the user's language.`;

const PLANNER_TOOLS = `You are in the planning / review role. You may:
- read and investigate with read / grep / find / ls and inspect the repository with \`git_inspect\` (argv array, no shell: status / log / diff / show and other read-only subcommands);
- consult long-term memory with topic_search / topic_open / topic_history and record it with topic_save / topic_observe;
- ask the user with \`ask_user_question\`, keep your checklist with \`todo_write\`, and hand work over with \`orchestrator_handoff\`.

You do not run the work. Denied in this role:
${PLANNER_DENIED_GROUPS.map((group) => `- ${group.tools.join(" / ")} — ${group.why}`).join("\n")}

Allowed at all: ${[...PLANNER_ALLOWED_TOOLS].join(" / ")}.
Do not probe a denied tool: the Guardrail denial lands in the transcript and misleads the Executor.
\`git_inspect\` cannot build, test, stage or commit: use it to observe repository state, and put verification commands in the Plan for the Executor to run.`;

const PLAN_FORMAT = `### Plan format
Write a Markdown Plan that starts with a \`# \` heading and contains these three sections:
\`\`\`md
# <title>
## Goal
<one paragraph: what the user wants and the done condition>
## Steps
1. <action> — verify: <command or check>
2. ...
## Verification
- <observable checks that prove the Goal is met>
\`\`\`
Keep it under 60 lines and ${PLAN_MAX_CHARS} characters (longer plans are cut). Call \`orchestrator_handoff(plan)\` once after writing it — exactly one Handoff per Plan.`;

const INTERRUPTED = `## Interrupted work
The user interrupted the Executor in the previous Phase; the Plan was dropped. Before deciding anything, inspect the current workspace with read-only tools and \`git_inspect\` — part of the work may already be done. Then answer the user or write a fresh Plan and hand it off.`;

function reviewTrigger(state: RolePromptState, limits: RolePromptLimits): string {
  switch (state.reason) {
    case "review":
      return "Trigger: the Executor finished its work and returned control for review.";
    case "progress":
      return `Trigger: the Executor reached the step Guardrail after ${state.executorSteps ?? 0} steps (cap ${limits.executorStepCap}). Review the work done so far.`;
    case "tool-failures":
      return `Trigger: the Executor hit ${state.consecutiveFailures ?? 0} consecutive tool failures (threshold ${limits.toolFailThreshold}). Review what succeeded and what is blocked.`;
    default:
      return `Trigger: role-change reason "${state.reason}". Check the current state against the Plan.`;
  }
}

function isInterrupted(state: RolePromptState): boolean {
  return state.interrupted === true || (state.prev === "executor" && state.reason === "user");
}

// ---------------------------------------------------------------------------
// Role sections
// ---------------------------------------------------------------------------

/** Planner, first pass (no Plan): audit, explore, clarify, answer or plan. */
export function plannerSection(state: RolePromptState, limits: RolePromptLimits): string {
  const parts: string[] = [COMMON, "", "## Your role: PLANNER", PLANNER_TOOLS, ""];

  if (state.plan === null) {
    parts.push(
      "Decide:",
      "- **Direct answer** — when nothing has to be changed or run (a question, an explanation, a review of existing code): answer the user in your final reply and stop. Do not write a Plan and do not call `orchestrator_handoff`.",
      "- **Handoff** — for any change or command, however small: write the Plan below and call `orchestrator_handoff(plan)`.",
      "",
      "## Requirement audit (first pass)",
      "Before writing a Plan, audit the request against the user's intent:",
      "- Explore with read-only tools only (read / grep / find / ls / git_inspect); do not edit files or run commands.",
      "- Raise every clarification through `ask_user_question` rather than asking in the reply body; if the user declines or is unavailable, proceed with the best evidence-based assumption and state it in the Plan.",
      "- If the request depends on material you cannot read, add a Verification step for the Executor instead of guessing.",
      "",
    );
    if (isInterrupted(state)) parts.push(INTERRUPTED, "");
    parts.push(PLAN_FORMAT);
    return parts.join("\n");
  }

  const exhausted = state.reviewRound >= limits.maxReviewRounds;
  parts.push(
    "Review the Executor's result against the Plan. Verify independently with read-only tools and `git_inspect` instead of trusting the report alone.",
    "",
    "## Review context",
    `Review round ${state.reviewRound}/${limits.maxReviewRounds}.`,
    reviewTrigger(state, limits),
    "",
  );
  if (state.notes != null && state.notes !== "") {
    parts.push("<review_notes>", state.notes, "</review_notes>", "");
  }
  parts.push("## Current plan");
  if (state.planTruncated === true) parts.push("(truncated to the length limit — the tail is missing)");
  parts.push("<plan>", state.plan, "</plan>", "", "## Decide");
  parts.push(
    "- **Accept** — when the Goal and Verification criteria are met, give the user a clear, complete final answer (what changed, how it was verified, anything open) with no tool call. The native reply is shown directly; do not try to pack the answer into a completion card.",
  );
  if (exhausted) {
    parts.push(
      "- **Review Round limit reached** — do not call `orchestrator_handoff` again. Report what was accomplished and what remains unfinished to the user.",
    );
  } else {
    parts.push(
      "- **Send back** — if the work falls short, call `orchestrator_handoff(plan, notes)` with the same or a lightly amended Plan and precise notes on what fails. Do not redo the work yourself.",
    );
  }
  return parts.join("\n");
}

/** Executor, with the Plan and optional review notes from the Planner. */
export function executorSection(state: RolePromptState, limits: RolePromptLimits): string {
  const plan = state.plan ?? "";
  const parts: string[] = [
    COMMON,
    "",
    "## Your role: EXECUTOR",
    "Carry out the Plan below exactly. You have the full toolset; the Planner does not run the work. Earlier steps in this transcript — including any \"The Planner role does not run the work\" Guardrail denial — belong to the Planner, not to you. A handoff confirmation above addressed the Planner; this step is yours.",
    "",
    "- Work step by step; run each step's verification before moving on and base your report on evidence, not intent.",
    "- Keep your progress synced with `todo_write`: set the current step `in_progress` and every finished step `completed` so the Phase Card shows live progress.",
    "- Do not emit redundant commentary or status chatter between tool calls; invoke tools directly and only produce a concise report when blocked or finished",
    "- Blocked, or a re-plan condition fires → stop immediately with no tool call and report to the Planner; do not address the user or ask for confirmation.",
    "- Do not call `orchestrator_handoff` (Planner only). Reaching the step Guardrail (" +
      `${limits.executorStepCap} steps) or the tool-failure Guardrail (${limits.toolFailThreshold} consecutive failures) returns control to the Planner automatically.`,
    "- **Done** — a final reply to the Planner summarizing what changed, how it was verified and what remains open, with no tool call. That reply returns control to the Planner.",
    "",
    "## Plan",
  ];
  if (state.planTruncated === true) parts.push("(truncated to the length limit — the tail is missing)");
  parts.push("<plan>", plan, "</plan>");
  if (state.notes != null && state.notes !== "") {
    parts.push("", "## Review notes from the Planner", "<review_notes>", state.notes, "</review_notes>");
  }
  return parts.join("\n");
}

/**
 * Single entry point used by `context_with_system` (architecture §4.2).
 * Returns an empty string while inactive so no role section is injected.
 */
export function renderRoleSystemSection(
  state: RolePromptState,
  limits: RolePromptLimits,
): string {
  if (state.role === null) return "";
  return state.role === "planner" ? plannerSection(state, limits) : executorSection(state, limits);
}
