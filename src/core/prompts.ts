/**
 * Planner / Executor prompts: the static system-prompt section, the tail
 * `<orchestrator-state>` notices and the legacy role-section shim.
 *
 * Pure module: no Pi/TUI/Node runtime dependency and no module-level mutable
 * state. All authored text is English (Batch 1 scope); terminology follows
 * `CONTEXT.md` (Virtual Model, Planner, Executor, Plan, Handoff, Review Round,
 * Guardrail, Phase, Phase Card).
 *
 * `staticOrchestratorPrompt()` is rendered as the `orchestrator:role`
 * system-prompt section and stays byte-identical across the entire active
 * session so provider prefix caches never bust. Dynamic state (role switches,
 * plan, review notes, review round, decision style, extra allowed tools, task
 * results) is delivered via the tail `<orchestrator-state>` notices rendered
 * by `plannerStateNotice` / `executorStateNotice`; the notices carry all
 * varying numbers (step cap, failure threshold, review rounds) so the static
 * section never contains a per-session value. Phase-stability rule: a view
 * may not contain step-by-step quantities (step counts, consecutive failure
 * counts) — only phase-level fields.
 *
 * The Planner tool prose is rendered from the same policy table the Guardrail
 * enforces, so the prompt cannot drift from the allowlist in `policy.ts`.
 */

import {
  PLAN_MAX_CHARS,
  type OrchestratorReason,
  type OrchestratorRole,
} from "./types.ts";
import {
  TASK_ERROR_MAX_CHARS,
  TASK_RESULTS_NOTICE_BUDGET,
  TASK_SUMMARY_MAX_CHARS,
  type PlanTaskSpec,
  type TaskResultSummary,
} from "./task-types.ts";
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
  /**
   * The decision layer's read of the executor's report (hint mode), consumed
   * from `runtime.decisionReviewHint` by the hooks layer. Advisory only: the
   * planner still decides, and the absence of this field is the
   * pre-decision-layer behaviour verbatim.
   */
  readonly reviewHint?: string;
  /**
   * The decision layer's classification notice for the current user turn
   * (from `runtime.decisionClassifyNotice`). Rendered on the first pass only;
   * the planner still emits its own marker line.
   */
  readonly decisionNotice?: string;
  /** The decision layer's goal hint (from `runtime.decisionGoalHint`). */
  readonly decisionHint?: string;
  /**
   * Durable continuation budget reached (design §3.3): this review is the
   * closing pass — `orchestrator_handoff` is closed, end with a final answer.
   * Absent (stable hosts) renders nothing.
   */
  readonly finalReview?: boolean;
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
  comboNotConfigured:
    "Orchestrator not activated: the selected combination has no complete Planner and Executor routes. Running as the Planner model only.",
  unknownCombo: (names: readonly string[]) =>
    names.length === 0
      ? 'Unknown combination. No usable combinations are configured; run /orchestrator config and use plain "/orchestrator on".'
      : `Unknown combination. Available: ${names.join(", ")}.`,
  resume:
    "Resume notice: the Planner's last reply ended without a handoff and without stating a delivery, so the loop is continuing instead of stopping. Carry on from the first todo that is not `completed`. If the work is now truly finished, report it with explicit delivery wording (what changed, how it was verified) — the Planner reviews that report.",
  interceptQuestions:
    "Your reply wrote the questions into the body instead of asking them. Re-ask them now with a single `ask_user_question` call carrying the whole batch, then wait for the answers. Do not write them into prose again.",
  /** Lead line for the executor tail notice when the loop resumes an interrupted Executor run. */
  resumeLead:
    "Resume: the previous Executor run was interrupted before the work was done. Continue from the first task or step that is not `completed`; do not redo work that is already done.",
  /** Boundary notice entering the durable continuation budget's final review round (design §3.3). */
  finalReview:
    "Host continuation limit reached: this is the final review round. Do not call orchestrator_handoff — verify the work against the plan, then report the outcome to the user.",
  /**
   * Chain-end notice for busy-time inputs the host never delivered into any
   * request context (design §3.1 rule 6a, v4.1). The originals are listed
   * under this lead line (folded, truncated) by the caller.
   */
  undeliveredInputs: (count: number) =>
    `Orchestrator: ${count} message(s) you sent while the agent was running were not processed by the host and were not saved. Send them again.`,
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
Write a Markdown Plan that starts with a \`# \` heading and contains these five sections:
\`\`\`md
# <title>
## Goal
<one paragraph: what the user wants and the done condition>
## Steps
1. <action> — verify: <command or check>
2. ...
## Acceptance criteria
- <observable, checkable>
## Proof
<required | none — required when the change has a runtime surface; the Executor then runs the proof-it-works skill and reports evidence files under the proof root>
## Re-plan triggers
- <condition under which the Executor must stop and return instead of continuing>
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
      "- Explore with read-only tools only (read / grep / glob / git_inspect / web_search / web_fetch); do not edit files or run commands.",
      "- Emit your own classification marker on its own line as exactly `Classification: request|change|unrelated|status|cancel` — a decision-layer notice, when present below, is only an input to this line.",
      "- Raise every clarification through `ask_user_question` rather than asking in the reply body; a question written into prose is dropped, not asked. If the user declines or is unavailable, proceed with the best evidence-based assumption and state it in the Plan.",
      "- If the request depends on material you cannot read, add a verification step for the Executor instead of guessing.",
      "",
      "## Session goal",
      "A goal is the loop's completion contract across plans. When the task will span more than one handoff (a multi-step build, a migration, anything the Executor may need several review rounds for), agree the goal with the user before writing the Plan:",
      "- call `ask_user_question` with the objective text you propose and the **observable** done condition (what the user can check to call it finished);",
      "- once the user confirms, call `create_goal` with that objective;",
      "- if the user skips the question, do not create a goal — the loop then falls back to its plan-only completion rules.",
      "",
    );
    if (state.decisionNotice !== undefined || state.decisionHint !== undefined) {
      parts.push("### Decision layer");
      if (state.decisionNotice !== undefined) parts.push(state.decisionNotice);
      if (state.decisionHint !== undefined) parts.push(state.decisionHint);
      parts.push("");
    }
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
    // Proof discipline (0.2.0): a plan that declared `Proof: required` must
    // be accepted only with cited evidence files.
    "If the Plan declared `Proof: required`, the report must cite evidence files under the proof root; no evidence means the work is not accepted — send back.",
    "",
  );
  if (state.reviewHint !== undefined && state.reviewHint !== "") {
    parts.push("### Decision layer", state.reviewHint, "");
  }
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
  if (state.finalReview === true) {
    parts.push(
      "- **Final review** — the host continuation limit is reached: this is the closing pass and `orchestrator_handoff` is closed for this task. Verify the work against the Plan and give the user the final answer now (what changed, how it was verified, what remains open).",
    );
  }
  return parts.join("\n");
}

/** Executor, with the Plan and optional review notes from the Planner. */
export function executorSection(state: RolePromptState, limits: RolePromptLimits): string {
  const plan = state.plan ?? "";
  const proofLine = /(^|\n)##\s*Proof\s*\n/.test(plan)
    ? "- The Plan declares a Proof section — if it says `required`, run the `proof-it-works` skill before claiming done: capture reproducible evidence (commands, outputs, screenshots) and cite the evidence files in your final report. Its PASS-BY-USER / USER-JUDGMENT paths need the user: do NOT call ask_user_question — stop and report the pending question to the Planner."
    : "";
  const parts: string[] = [
    COMMON,
    "",
    "## Your role: EXECUTOR",
    "Carry out the Plan below exactly. You have the full toolset; the Planner does not run the work. Earlier steps in this transcript — including any \"The Planner role does not run the work\" Guardrail denial — belong to the Planner, not to you. A handoff confirmation above addressed the Planner; this step is yours.",
    "",
    "- Work step by step; run each step's verification before moving on and base your report on evidence, not intent.",
    "- Keep your progress synced with `todo_write`: set the current step `in_progress` and every finished step `completed` so the Phase Card shows live progress.",
    "- Do not emit redundant commentary or status chatter between tool calls; invoke tools directly and only produce a concise report when blocked or finished",
  ];
  if (proofLine !== "") parts.push(proofLine);
  parts.push(
    "- Blocked, or a re-plan condition fires → stop immediately with no tool call and report to the Planner; do not address the user or ask for confirmation.",
    "- Do not call `orchestrator_handoff` (Planner only). Reaching the step Guardrail (" +
      `${limits.executorStepCap} steps) or the tool-failure Guardrail (${limits.toolFailThreshold} consecutive failures) returns control to the Planner automatically.`,
    "- **Done** — a final reply to the Planner summarizing what changed, how it was verified and what remains open, with no tool call. That reply returns control to the Planner.",
    "",
    "## Plan",
  );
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

// ---------------------------------------------------------------------------
// Static orchestrator prompt (cache-invariant system-prompt section, WP-01)
// ---------------------------------------------------------------------------
//
// Everything below is assembled once at module load from module constants
// only: no runtime state, no configuration value. The rendered section must
// stay byte-identical for the whole active session; every varying number
// (step cap, failure threshold, review rounds) is carried by the tail
// `<orchestrator-state>` notices instead.

/** Shared header: what the loop is, who is listening, and the state protocol. */
const STATIC_COMMON = `# Orchestrator loop
Two roles take turns behind one Virtual Model: the Planner (plans and reviews; never runs the work) and the Executor (carries out the work). The "Your role" headings below describe both roles; the latest \`<orchestrator-state>\` notice tells you which one is yours. Reply in the user's language.

State protocol:
- A fresh user turn starts in the PLANNER (first-pass, no active plan) role by default.
- Whenever your active role, plan, review round, review notes, session decision style, or extra allowed tools change, an \`<orchestrator-state>\` notice is appended to the end of the latest user message.
- **Always follow the latest \`<orchestrator-state>\` notice** — it supersedes earlier role, plan, and state messages.`;

/** Search discipline shared by both roles: enumerate with ls-files, never sweep wide roots. */
const STATIC_SEARCH_DISCIPLINE = `Search discipline:
- In a git repo, enumerate files with \`git_inspect\` instead of broad \`find\` / \`ls\` sweeps: \`args: ["ls-files", "<pathspec>"]\` for tracked files, or \`args: ["ls-files", "--cached", "--others", "--exclude-standard", "<pathspec>"]\` when newly created, untracked files matter. It honours .gitignore and skips node_modules. \`ls-files\` paths are relative to the repo root — prefix \`<repo>/\` before passing them to \`read\` when the repo is below the session directory.
- Never start a search from \`$HOME\` or any root containing \`Library/\`; always narrow \`path\` to the target directory. When the session directory sits above the repo, point \`grep\` / \`find\` at the explicit repo path, and give \`git_inspect\` an explicit repo (e.g. \`args: ["status", "--short"]\` run in the repo) — otherwise it runs in the session directory and fails there when that is not a git repo.
- Partial results mean the sweep was too broad: a \`Permission denied\` line, a truncation notice, or a huge result set — narrow the path (or add a pathspec) and retry the SAME query instead of switching tools. Exact identifiers first: when you can spell a symbol, path, or error code, \`grep\` the literal (regex-safe) or \`read\` the file instead of enumerating.
- Batch independent lookups in one message; keep each search to one hypothesis. Default exploration order: structure first (\`ls-files\`), then \`grep\` for the symbol, then \`read\` with offset/limit on the hit — never sweep a broad tree and read whole files.`;

/** Planner first-pass rules: decide direct answer vs handoff, audit, then the Plan format. */
const STATIC_PLANNER_FIRST_PASS = `### Planner — First pass (no active plan)
Decide:
- **Direct answer** — only when nothing has to be changed or run (a question, an explanation, a review of existing code): answer the user and stop. Do not write a Plan and do not call \`orchestrator_handoff\`.
- **Handoff** — for any change or command, however small, write a Plan and call \`orchestrator_handoff(plan)\`. Exactly one Handoff per Plan.

## Requirement audit (first pass)
Before writing a Plan, audit the request against the user's intent:
- Explore with read-only tools only (read / grep / find / ls / git_inspect); do not edit files or run commands.
- Emit your own classification marker on its own line as exactly \`Classification: request|change|unrelated|status|cancel\` — a decision-layer notice, when present, is only an input to this line.
- Raise every clarification through \`ask_user_question\` rather than asking in the reply body; a question written into prose is dropped, not asked. If the user declines or is unavailable, proceed with the best evidence-based assumption and state it in the Plan.
- If the request depends on material you cannot read, add a verification step for the Executor instead of guessing.

${PLAN_FORMAT}`;

/** Planner review-pass rules: continue / send back vs end of round, plus the task-results ledger. */
const STATIC_PLANNER_REVIEW = `### Planner — Review pass (reviewing Executor output)
Check the Executor's report (the last assistant message before the review notice) against the current Plan and acceptance criteria:
- **Continue / send back** → call \`orchestrator_handoff(plan, notes)\`: the work falls short → the same Plan (or a lightly amended one) with precise \`notes\` on what fails; a re-plan trigger fired or the approach does not work → a revised Plan with \`notes\` saying why and what to focus on. Do not redo the work yourself.
- **End of round** → a reply with **no tool call at all**, stating the delivery explicitly (what changed, how it was verified, anything open). When \`<orchestrator-state>\` says review rounds are exhausted, \`orchestrator_handoff\` is no longer available — close the round with such a reply.
- If the Plan declared \`Proof: required\`, the report must cite evidence files under the proof root; no evidence means the work is not accepted — send back.
- **Reviewing task runs** (when \`<task_results>\` is attached in \`<orchestrator-state>\`):
  - Trust the \`<task_results>\` ledger over the Executor's prose if they disagree (a task with \`status !== "completed"\` or \`verify.passed === false\` is unverified).
  - Cross-check \`filesChanged\` across tasks against \`git_inspect\` (\`status --short\`, \`diff --stat\`) for stray or out-of-scope edits.
  - Drill down on failures or critical contract changes by task \`id\` with \`read\` / \`grep\` / \`git_inspect\` before deciding.
  - On partial failure, hand back a targeted sub-plan fixing only the failed / blocked tasks rather than re-running already completed work.
- On a "progress review" or "tool failures" notice, make the same review decision.`;

/** Executor rules: serial task execution, per-task updates, write scopes, no user questions. */
const STATIC_EXECUTOR_RULES = `## Role: EXECUTOR
Carry out the active Plan in the latest \`<orchestrator-state role="executor">\` notice exactly. Never re-plan on your own.

- When the latest \`<orchestrator-state>\` switches you to EXECUTOR, earlier steps in this transcript — including any "The Planner role does not run the work" Guardrail denial — belong to the Planner, not to you. You have the full toolset.
- Work step by step; run each step's verification before moving on and base your report on evidence, not intent.
- When the notice carries a task graph, run the tasks one at a time, strictly in the given \`order\` (serial execution — never run tasks in parallel).
- After you start a task, call \`orchestrator_task_update\` with \`status: "running"\`; when it ends, call \`orchestrator_task_update\` with \`status: "completed"\` (summary, verifyPassed, filesChanged) or \`status: "failed"\` (error). Every task gets its update before you move on.
- Stay inside the task's \`writes\` scope: never create, modify, or delete files outside it. Out-of-scope writes are recorded as scope violations and surface to the Planner.
- Keep your progress synced with \`todo_write\`: set the current step \`in_progress\` and every finished step \`completed\` so the Phase Card shows live progress.
- Do not emit redundant commentary or status chatter between tool calls; invoke tools directly and only produce a concise report when blocked or finished.
- If the review sent the work back with \`<review_notes>\`, fix exactly those points first, then re-verify everything the acceptance criteria list.
- If the Plan declares a Proof section with \`required\`, run the \`proof-it-works\` skill before claiming done: capture reproducible evidence (commands, outputs, screenshots) and cite the evidence files in your final report. Its PASS-BY-USER / USER-JUDGMENT paths need the user: do NOT call \`ask_user_question\` — stop and report the pending question to the Planner.
- Blocked, or a re-plan trigger fires → stop immediately with no tool call and report what happened; the Planner decides next.
- A \`resume\` notice means the previous reply was not a handoff and not a delivery: continue from the first task or step that is not \`completed\`.
- Do not call \`orchestrator_handoff\` (Planner only).
- Never call \`ask_user_question\`: missing information → stop and report the missing information to the Planner.
- **Done** — a final reply to the Planner summarizing what changed, how it was verified and what remains open, with no tool call. That reply returns control to the Planner.`;

/** Decision-style rules: which plan-level decision categories need the user's sign-off. */
const STATIC_DECISION_STYLE = `Decision style — which categories of decisions need the user's sign-off is a CONFIG value (\`askStyle\`: the workspace override first, then the global one). When it is configured the loop never asks the first-time panel: checked categories need the user (when a plan-level decision in such a category comes up, ask with \`ask_user_question\` before baking it into the plan) and unchecked categories are yours — decide (or let the plan decide) and do not ask. This only constrains plan-level decision categories, not the user's explicit requests. Only when neither layer is configured does the loop ask once (a multi-select \`ask_user_question\` panel, id \`decision-style\`, options \`Technical decisions / Security decisions / Scope changes\`, plus anything typed as free text) and save the answer for every later session. The current state is injected in \`<orchestrator-state>\` as \`Session decision style\` when present. Re-confirm ONLY when the user explicitly asks to redo this confirmation: call \`ask_user_question\` yourself with ONE question, id \`decision-style\`, multiSelect, options \`Technical decisions / Security decisions / Scope changes\` — the answer overwrites this session's selection (it does not rewrite the saved config).`;

/**
 * Byte-invariant system-prompt section for `orchestrator:role`.
 * Never varies across turns, roles, plans, or review rounds so provider KV caches stay intact.
 */
const ORCHESTRATOR_STATIC_PROMPT = [
  STATIC_COMMON,
  "",
  "## Role: PLANNER",
  PLANNER_TOOLS,
  "",
  STATIC_SEARCH_DISCIPLINE,
  "",
  STATIC_PLANNER_FIRST_PASS,
  "",
  STATIC_PLANNER_REVIEW,
  "",
  STATIC_EXECUTOR_RULES,
  "",
  STATIC_DECISION_STYLE,
].join("\n");

/** Returns the static orchestrator system-prompt section (module constant; no runtime state). */
export function staticOrchestratorPrompt(): string {
  return ORCHESTRATOR_STATIC_PROMPT;
}

// ---------------------------------------------------------------------------
// Tail `<orchestrator-state>` notices (WP-01)
// ---------------------------------------------------------------------------

/** What the planner state notice needs beyond the plan text (phase-level fields only). */
export interface PlannerStateView {
  readonly plan: string | null;
  readonly reviewRound: number;
  readonly maxReviewRounds: number;
  readonly planTruncated: boolean;
  /** The user interrupted the Executor; the plan was dropped. */
  readonly interrupted: boolean;
  /** The loop resumed because the previous Planner reply was neither a handoff nor a delivery. */
  readonly resume: boolean;
  /** Closing review pass (e.g. the durable continuation budget's final round). */
  readonly finalReview: boolean;
  /** The session's decision style text; absent before the first-ask happened. */
  readonly decisionStyleText?: string;
  /** Extra planner-allowed tool names beyond the built-in allowlist. */
  readonly extraTools?: readonly string[];
  /** Authoritative per-task outcomes from the latest Executor run. */
  readonly taskResults?: readonly TaskResultSummary[];
  /** Persistent decision-layer text for the current phase (supersedes the v1 one-off hints). */
  readonly decisionText?: string;
}

/** What the executor state notice needs (phase-level fields only; numbers are thresholds, not counters). */
export interface ExecutorStateView {
  readonly plan: string;
  readonly notes: string | null;
  readonly planTruncated: boolean;
  /** The loop resumed an interrupted Executor run; renders NOTICES.resumeLead. */
  readonly resume: boolean;
  /** Step Guardrail cap; 0 renders as `unlimited`. */
  readonly stepCap: number;
  readonly toolFailThreshold: number;
  /** Task graph handed off with the Plan (serial execution in `order`). */
  readonly tasks?: readonly PlanTaskSpec[];
  /** Execution order for `tasks`; defaults to the task declaration order. */
  readonly order?: readonly string[];
}

/** Clamp a free-text field to one line of at most `limit` characters (ellipsis-terminated). */
function clampStr(value: string | null | undefined, limit: number): string {
  if (typeof value !== "string") return "";
  const oneLine = value.replace(/\s+/g, " ").trim();
  if (oneLine.length <= limit) return oneLine;
  return `${oneLine.slice(0, Math.max(0, limit - 1))}…`;
}

/**
 * Format task results as bounded, valid JSON for `<task_results>` injection.
 * Trimmed progressively (summary 300 → 140 → 60 → empty, then filesChanged /
 * scopeViolations narrowed) until the payload fits `budgetChars`; when even
 * the smallest form would still overflow (very many extreme tasks), a final
 * floor keeps only each task's `id` and `status`. The output is always valid
 * JSON. Defined here (not in task-ledger.ts) so WP-01 stays independent of
 * the parallel ledger package; later packages import it from this module.
 */
export function formatTaskResultsForNotice(
  results: readonly TaskResultSummary[],
  budgetChars: number = TASK_RESULTS_NOTICE_BUDGET,
): string {
  const entries = results.map((r) => ({
    id: r.id,
    title: clampStr(r.title, 80),
    mode: r.mode,
    status: r.status,
    ...(r.durationMs === undefined ? {} : { durationMs: r.durationMs }),
    filesChanged: r.filesChanged.slice(0, 20),
    verify: { cmd: clampStr(r.verify.cmd, 120), passed: r.verify.passed },
    summary: clampStr(r.summary, TASK_SUMMARY_MAX_CHARS),
    error: r.error === null ? null : clampStr(r.error, TASK_ERROR_MAX_CHARS),
    ...(r.blockedBy === undefined ? {} : { blockedBy: r.blockedBy }),
    scopeViolations: r.scopeViolations.slice(0, 10),
  }));

  let json = JSON.stringify(entries);
  if (json.length <= budgetChars) return json;

  // Progressively trim verbose summary fields while preserving valid JSON.
  for (const sumCap of [140, 60, 0] as const) {
    for (const item of entries) {
      item.summary = sumCap === 0 ? "" : clampStr(item.summary, sumCap);
      if (sumCap === 0) {
        item.filesChanged = item.filesChanged.slice(0, 5);
        item.scopeViolations = item.scopeViolations.slice(0, 3);
      }
    }
    json = JSON.stringify(entries);
    if (json.length <= budgetChars) return json;
  }
  // Final floor: with enough extreme tasks even the empty-summary form can
  // exceed the budget — degrade to bare id + status. The three emptied
  // summary/filesChanged/scopeViolations placeholders keep the documented
  // trim-ladder endpoint shape; the output stays valid JSON.
  return JSON.stringify(
    results.map((r) => ({
      id: r.id,
      status: r.status,
      summary: "",
      filesChanged: [],
      scopeViolations: [],
    })),
  );
}

function extraToolsLines(extraTools: readonly string[] | undefined): string[] {
  if (extraTools === undefined || extraTools.length === 0) return [];
  return [`Extra allowed tools (configured): ${extraTools.join(" / ")}.`];
}

/** Tail notice injected when entering or returning to the PLANNER role. */
export function plannerStateNotice(view: PlannerStateView): string {
  const { plan, reviewRound, maxReviewRounds } = view;
  const firstPass = plan === null;
  const exhausted = !firstPass && reviewRound >= maxReviewRounds;
  const mode = firstPass ? "first-pass" : "review";
  const lines: string[] = [`<orchestrator-state role="planner" mode="${mode}">`];

  if (firstPass) {
    lines.push(
      "Active role: PLANNER (first pass — no active plan). Follow the Planner first-pass rules (Requirement audit, Plan format).",
    );
    lines.push(...extraToolsLines(view.extraTools));
    if (view.interrupted) {
      lines.push(
        "The user interrupted the Executor mid-task; the plan was dropped. Check the repository state (the work may be partly done) and answer the user or write a fresh Plan and hand it off.",
      );
    }
    if (view.resume) {
      lines.push(
        "Resume: your previous reply ended without a handoff and without stating a delivery, so the loop is continuing instead of stopping. Decide again: hand off a Plan or answer the user.",
      );
    }
    if (view.decisionText !== undefined && view.decisionText !== "") {
      lines.push("", "### Decision layer", view.decisionText);
    }
    if (view.decisionStyleText !== undefined && view.decisionStyleText !== "") {
      lines.push("", "## Session decision style", view.decisionStyleText);
    }
  } else {
    if (exhausted) {
      lines.push(
        `Active role: PLANNER (review pass — Review round ${reviewRound}/${maxReviewRounds} — rounds exhausted). \`orchestrator_handoff\` is no longer available. Close the round with a reply that has **no tool call at all**: what changed, how it was verified, and precisely what is still unfinished or open.`,
      );
    } else if (view.finalReview) {
      lines.push(
        `Active role: PLANNER (review pass — Review round ${reviewRound}/${maxReviewRounds} — final review). This is the closing pass: complete the review and end the round with a final answer to the user (no \`orchestrator_handoff\`) — what changed, how it was verified, and what remains open.`,
      );
    } else {
      lines.push(
        `Active role: PLANNER (review pass — Review round ${reviewRound}/${maxReviewRounds}). Two outcomes only: **Continue / send back** via \`orchestrator_handoff(plan, notes)\` (do not redo the work yourself), or **End of round** with a reply that has **no tool call at all**.`,
      );
    }
    lines.push(...extraToolsLines(view.extraTools));
    if (view.resume) {
      lines.push(
        "Resume: your previous reply ended without a handoff and without stating a delivery, so the loop is continuing instead of stopping. Decide again: hand back with notes or end the round with an explicit delivery.",
      );
    }
    if (view.taskResults !== undefined && view.taskResults.length > 0) {
      lines.push(
        "",
        "## Task results (authoritative runtime ledger)",
        "<task_results>",
        formatTaskResultsForNotice(view.taskResults),
        "</task_results>",
      );
    }
    if (view.decisionText !== undefined && view.decisionText !== "") {
      lines.push("", "### Decision layer", view.decisionText);
    }
    if (view.decisionStyleText !== undefined && view.decisionStyleText !== "") {
      lines.push("", "## Session decision style", view.decisionStyleText);
    }
    lines.push("", "## Current plan");
    if (view.planTruncated) lines.push("(truncated to the length limit — the tail is missing)");
    lines.push("<plan>", plan, "</plan>");
  }

  lines.push("</orchestrator-state>");
  return lines.join("\n");
}

/** Tail notice injected when handing off or resuming the EXECUTOR role. */
export function executorStateNotice(view: ExecutorStateView): string {
  const lines: string[] = [`<orchestrator-state role="executor">`];
  if (view.resume) lines.push(NOTICES.resumeLead);
  lines.push("Active role: EXECUTOR. Carry out the plan below exactly; never re-plan on your own.");
  lines.push(
    `Guardrails: the step cap is ${view.stepCap === 0 ? "unlimited" : String(view.stepCap)} steps and the tool-failure threshold is ${view.toolFailThreshold} consecutive failures; reaching either returns control to the Planner automatically.`,
  );
  if (view.notes !== null) {
    lines.push(
      "- The last review sent the work back; fix exactly the points in `<review_notes>` below first, then re-verify everything the acceptance criteria list.",
    );
  }
  if (view.tasks !== undefined && view.tasks.length > 0) {
    lines.push("", "## Task graph (execute serially, in this order)");
    const byId = new Map(view.tasks.map((t) => [t.id, t] as const));
    const order = view.order ?? view.tasks.map((t) => t.id);
    for (const id of order) {
      const task = byId.get(id);
      if (task === undefined) continue;
      const deps = task.dependsOn.length === 0 ? "none" : task.dependsOn.join(", ");
      const writes = task.writes.length === 0 ? "read-only" : task.writes.join(", ");
      lines.push(`- ${task.id} (deps: ${deps}; writes: ${writes}): ${task.title}`);
    }
    lines.push(
      "- Work through the tasks one at a time in the order above; after starting and again after finishing each task, report it with `orchestrator_task_update`, and never touch files outside the task's `writes` scope.",
    );
  }
  lines.push("", "## Plan");
  if (view.planTruncated) lines.push("(truncated to the length limit — the tail is missing)");
  lines.push("<plan>", view.plan, "</plan>");
  if (view.notes !== null) {
    lines.push("", "## Review notes from the Planner", "<review_notes>", view.notes, "</review_notes>");
  }
  lines.push("</orchestrator-state>");
  return lines.join("\n");
}
