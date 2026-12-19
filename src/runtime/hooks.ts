/**
 * Pi lifecycle hooks and orchestration state-machine wiring (WP-08b).
 *
 * This module is deliberately decoupled from `virtual-model.ts`, `registry.ts`
 * and `dock.ts`: everything those work packages own is injected through
 * `OrchestratorHookCallbacks`. No module-level mutable state exists — all
 * per-session flags live on `SessionRuntime`, and the two small de-dup indexes
 * below live in this function's closure (the Pi host re-runs the extension
 * factory on `/new`, `/resume` and `/fork` while jiti may reuse module cache).
 *
 * `entry_appended` is NOT a public `ExtensionEvent` (P0-2): committed entries
 * are synced through `SessionRuntime.applyCommittedEntry` and boundary drafts
 * through `stageBoundaryTransition` + `reconcilePendingBoundary`.
 *
 * Every event field used below was verified against
 * `@earendil-works/pi-coding-agent@1.5.2` `dist/core/extensions/types.d.ts`:
 *   session_start   { reason }
 *   session_tree    { newLeafId, oldLeafId, summaryEntry?, fromExtension? }
 *   session_compact { compactionEntry, fromExtension, reason, willRetry }
 *   session_shutdown{ reason, targetSessionFile? }
 *   model_select    { model, previousModel, source: "set"|"cycle"|"restore" }
 *   before_agent_start { messageType: "user"|"custom", prompt?/message?, ... }
 *                      -> { message?, systemPrompt? }  (we return neither)
 *   context_with_system { messages } -> { messages? }
 *   turn_start      { turnIndex, timestamp }
 *   message_update  { message, assistantMessageEvent }
 *   message_end     { message } -> { message? }
 *   tool_call       { toolCallId, parentToolCallId?, toolName, input }
 *                   -> { block?, reason?, terminate? }
 *   tool_execution_start { toolCallId, toolName, args, parentToolCallId? }
 *   tool_execution_end   { toolCallId, toolName, result, isError, durationMs?, parentToolCallId? }
 *   turn_end        extends BoundaryState { outcome, entries, continue, ... }
 *                   -> { entries?, continue? }
 *   agent_before_settle extends BoundaryState { outcome, ... } -> { entries?, continue? }
 *   agent_settled   { aborted }
 */

import type {
  AgentBeforeSettleEventResult,
  AgentToolResult,
  ContextEventResult,
  ExtensionAPI,
  ExtensionContext,
  MessageEndEventResult,
  ToolCallEventResult,
  TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
// WP-14c (hooks D): runtime import from the host package root. Both supported
// hosts (1.8.0 and 1.10.0) export `parseSkillBlock` from `dist/index.d.ts`, so
// the design's "skip the whole path when the import fails (older host)" branch
// is unreachable on the floor host — no dynamic-import defence is built.
import { parseSkillBlock } from "@earendil-works/pi-coding-agent";
import { buildClosedCardSnapshot, isExecutorFailure } from "../core/fold.ts";
import type { MutableOrchestratorState, ToolResultLike } from "../core/fold.ts";
import { scopeViolationsOf, taskResultsOf } from "../core/task-ledger.ts";
import {
  effectivePlannerExtraTools,
  executorDenialReason,
  isOrchestratorOwnedToolName,
  plannerDenialReason,
} from "../core/policy.ts";
import {
  executorStateNotice,
  NOTICES,
  plannerStateNotice,
  staticOrchestratorPrompt,
} from "../core/prompts.ts";
import type { RolePromptLimits } from "../core/prompts.ts";
import { ENTRY_PHASE_SEAL, ENTRY_ROLE, MSG_NOTICE, SUMMARY_MAX_CHARS } from "../core/types.ts";
import type {
  OrchestratorNoticeDetails,
  OrchestratorReason,
  OrchestratorRole,
  OrchestratorState,
  PhaseAskBatch,
  PhaseAskItem,
  PhaseCardSnapshot,
  PhaseSealEntryData,
  RoleActivity,
  RoleEntryData,
  RoleSelection,
} from "../core/types.ts";
import type { RouteConfig } from "../core/types.ts";
import {
  computeHiddenToolNames,
  isStillOwnedTool,
  projectContextWithSystem,
} from "./tool-visibility.ts";
import type { ToolInfoLike } from "./tool-visibility.ts";
import type { DecisionCaller } from "../core/decision/caller.ts";
import type { DecisionLog } from "../core/decision/log.ts";
import { isDurableHost, isFinalReview, reviewContinuationBudget } from "./continuation-budget.ts";
import { decisionStyleText, styleFromAskStyle } from "../core/decision-style.ts";
// WP-14c (hooks D): runtime import of `skillRunPlan` (coordinator decision —
// design §4.11's "hooks.ts does not import tools/" contradicts WP-14c's own
// `skillRunPlan(...)` call; precedent: decision-style-ask.ts imports tools/
// ask-user-question.ts, and handoff.ts does not import hooks.ts, so there is
// no cycle).
import { skillRunPlan } from "../tools/handoff.ts";
import type {
  CommitHandoffOptions,
  commitHandoff as CommitHandoffFn,
  HandoffResultDetails,
} from "../tools/handoff.ts";
import type { RunInputRecord, SessionRuntime } from "./session-runtime.ts";

// ---------------------------------------------------------------------------
// Callback contracts (injected by the composition root / WP-08a / WP-10 / WP-11b)
// ---------------------------------------------------------------------------

/** Minimal structural view of a Pi `Model<any>` used by `isVirtualModel`. */
export interface VirtualModelLike {
  readonly provider: string;
  readonly id: string;
}

/**
 * Flexible result of the activation precheck. `null` / `true` mean "valid",
 * `false` means "invalid (no reason supplied)", a string is the reason to
 * notify, and the object form is the canonical explicit result.
 */
export type ActivationPreconditionResult =
  | boolean
  | string
  | null
  | { readonly valid: boolean; readonly reason?: string };

/**
 * Everything hooks need from sibling modules, injected by the composition
 * root. Since WP-14c the pure helpers `parseSkillBlock` (host package root)
 * and `skillRunPlan` (`../tools/handoff.ts`) are imported directly; this
 * contract itself stays injection-only.
 */
export interface OrchestratorHookCallbacks {
  /** One-shot conflict probe / optional tool registration (WP-10 registry). */
  probeOptionalTools(ctx: ExtensionContext): void | Promise<void>;
  /** Re-register the virtual model only when `{contextWindow, maxTokens}` changed (WP-08a). */
  syncVirtualModelCapacity(ctx: ExtensionContext): void | Promise<void>;
  /** Idempotent `aboveEditor` Dock mount and `tui` Proxy capture (WP-11b). */
  ensureDockMounted(ctx: ExtensionContext): void | Promise<void>;
  /** Config / credentials / `orchestrator_handoff` preflight before activation. */
  validateActivationPreconditions(
    ctx: ExtensionContext,
  ): ActivationPreconditionResult | Promise<ActivationPreconditionResult>;
  /** Restore a physical model when leaving the virtual one; returns success. */
  switchToPhysicalFallback(ctx: ExtensionContext): boolean | Promise<boolean>;
  /** P1-1: switch into the virtual model before writing an `activate` entry. */
  switchToVirtualModel?(ctx: ExtensionContext): Promise<boolean>;
  /** True only for this extension's `orchestrator/orchestrator*` virtual models. */
  isVirtualModel(model: VirtualModelLike | undefined): boolean;
  /**
   * The decision-layer caller, or `null` when the host registry is absent.
   * Every call is fire-and-forget from the loop's perspective (fail-open).
   */
  decisionCaller?(): DecisionCaller | null;
  /** Local decisions.jsonl telemetry, or `null` when disabled. */
  decisionLog?(): DecisionLog | null;
  /**
   * WP-14c (hooks D, sync-v2 §4.11): programmatic handoff commit for the
   * slash-skill direct path. Optional — when absent the direct path is
   * skipped and the prompt goes through the normal planner flow (pre-14c
   * callbacks are unaffected).
   */
  commitHandoff?: (
    ctx: ExtensionContext,
    input: Parameters<typeof CommitHandoffFn>[3],
    options?: CommitHandoffOptions,
  ) => Promise<AgentToolResult<HandoffResultDetails>>;
}

// ---------------------------------------------------------------------------
// Pure low-level readers (hostile / partial event payloads never throw)
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function read(record: Record<string, unknown>, key: string): unknown {
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

interface LiveToolCall {
  readonly id: string;
  readonly name: string;
}

/** Every `type === "toolCall"` block of an assistant message. */
function liveToolCalls(message: unknown): LiveToolCall[] {
  const record = asRecord(message);
  if (record === null) return [];
  const content = read(record, "content");
  if (!Array.isArray(content)) return [];
  const calls: LiveToolCall[] = [];
  for (const block of content) {
    const item = asRecord(block);
    if (item === null || read(item, "type") !== "toolCall") continue;
    const rawId = read(item, "id") ?? read(item, "callId");
    const name = read(item, "name");
    if (typeof rawId === "string" && rawId !== "" && typeof name === "string" && name !== "") {
      calls.push({ id: rawId, name });
    }
  }
  return calls;
}

/**
 * Stable identity of one assistant message between the live `message_end`
 * event and its later persisted branch entry. Used only to keep the real-time
 * projection from being folded twice by `reconcilePendingBoundary`.
 */
function assistantSignature(message: unknown): string {
  const record = asRecord(message);
  if (record === null) return "empty";
  const content = read(record, "content");
  let text = "";
  if (Array.isArray(content)) {
    for (const block of content) {
      const item = asRecord(block);
      if (item === null || read(item, "type") !== "text") continue;
      const value = read(item, "text");
      if (typeof value === "string") text += value;
    }
  }
  const timestamp = read(record, "timestamp");
  const parsedTime =
    typeof timestamp === "number"
      ? timestamp
      : typeof timestamp === "string"
        ? Date.parse(timestamp)
        : Number.NaN;
  const stopReason = read(record, "stopReason");
  return [
    Number.isFinite(parsedTime) ? parsedTime : 0,
    typeof stopReason === "string" ? stopReason : "",
    text.length,
    text.slice(0, 120),
    // P2-7: same-millisecond empty-text tool-call messages must not collide.
    liveToolCalls(message).map((call) => call.id).join(","),
  ].join("|");
}

/** P2-7: keep the live projection de-dup indexes bounded in long sessions. */
const PROJECTION_CAP = 2000;

/**
 * C-07 (design §3.3, §7 open question 1): continuations kept in reserve for
 * messages the user may send during the final review. Each busy-time input
 * already conservatively reserves one continuation (it is added to
 * `queuedInputs` in the budget decision). Default 0: every continuation the
 * budget allows goes to a review round. Setting this to 1 tightens the budget
 * by one more, so the final review starts one round earlier and a spare
 * continuation remains for a late input — on the durable common path that
 * leaves only 4 review rounds instead of 5.
 */
const LATE_INPUT_RESERVE = 0;

/** C-07 (design §3.3): one-shot UI warning when the final review starts. */
const FINAL_REVIEW_UI_NOTICE =
  "Orchestrator: host continuation limit reached. Starting the final review round; handoff is closed for this task.";

/** C-07 (design §3.3): one-shot UI warning for an input sent during the final review. */
const LATE_INPUT_UI_NOTICE =
  "Orchestrator: host continuation limit reached. The message sent during the final review was not run; send it again.";

/** C-07 (design §3.3): tool_call denial while the final review is running. */
const FINAL_REVIEW_HANDOFF_BLOCK =
  "Review round limit reached (host continuation limit); report the outcome to the user.";

function capProjection(index: Set<string>): void {
  if (index.size <= PROJECTION_CAP) return;
  let excess = index.size - PROJECTION_CAP;
  for (const value of index) {
    if (excess <= 0) break;
    index.delete(value);
    excess -= 1;
  }
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  let text = "";
  for (const block of value) {
    const item = asRecord(block);
    if (item === null || read(item, "type") !== "text") continue;
    const part = read(item, "text");
    if (typeof part === "string") text += part;
  }
  return text;
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return asRecord(value);
  try {
    const parsed: unknown = JSON.parse(value);
    return asRecord(parsed);
  } catch {
    return null;
  }
}

/**
 * P0-5: backfill an externally-supplied `ask_user_question` result into the
 * active phase card. A same-`callId` batch is replaced in place by the runtime.
 */
function askBatchFromResult(
  callId: string,
  result: Record<string, unknown> | null,
): PhaseAskBatch | null {
  if (result === null) return null;
  const details = asRecord(read(result, "details"));
  const fromContent = parseJsonRecord(contentText(read(result, "content")));
  const payload = details ?? fromContent;
  if (payload === null) return null;
  const answersRaw = read(payload, "answers");
  const questionsRaw = read(payload, "questions");
  if (!Array.isArray(answersRaw) && !Array.isArray(questionsRaw)) return null;
  const cancelled =
    read(payload, "cancelled") === true ||
    read(payload, "reason") === "user-cancelled" ||
    read(payload, "reason") === "non-interactive";

  const answerById = new Map<string, { readonly question: string; readonly answer: string }>();
  if (Array.isArray(answersRaw)) {
    for (const [index, raw] of answersRaw.entries()) {
      const item = asRecord(raw);
      if (item === null) continue;
      const rawId = read(item, "id");
      const id =
        typeof rawId === "string" && rawId !== "" ? rawId : String(index + 1);
      const custom = read(item, "custom");
      const selected = read(item, "selected");
      const selectedText = Array.isArray(selected)
        ? selected.filter((value): value is string => typeof value === "string" && value.trim() !== "").join(", ")
        : "";
      const customText = typeof custom === "string" ? custom.trim() : "";
      const answer = customText !== "" ? customText : selectedText;
      const question = read(item, "question");
      answerById.set(id, {
        question: typeof question === "string" ? question : "",
        answer,
      });
    }
  }

  const source: readonly unknown[] =
    Array.isArray(questionsRaw) && questionsRaw.length > 0
      ? questionsRaw
      : Array.isArray(answersRaw)
        ? answersRaw
        : [];
  const items: PhaseAskItem[] = [];
  for (const [index, raw] of source.entries()) {
    const item = asRecord(raw);
    if (item === null) continue;
    const rawId = read(item, "id");
    const id = typeof rawId === "string" && rawId !== "" ? rawId : String(index + 1);
    const rawQuestion = read(item, "question");
    const found = answerById.get(id);
    const question =
      (typeof rawQuestion === "string" && rawQuestion !== ""
        ? rawQuestion
        : found?.question) ?? "";
    const answer = found?.answer ?? "";
    items.push({
      id,
      question,
      answer: answer === "" ? null : answer,
      status: cancelled || answer === "" ? "cancelled" : "answered",
    });
  }
  return items.length > 0 ? { callId, items } : null;
}

function bumpActivity(
  activity: RoleActivity,
  failures: number,
  reasoning: number,
): RoleActivity {
  if (failures === 0 && reasoning === 0) return activity;
  return {
    toolCalls: activity.toolCalls,
    toolFailures: activity.toolFailures + failures,
    reasoningBlocks: activity.reasoningBlocks + reasoning,
    byTool: activity.byTool,
  };
}

function precheckFailure(result: ActivationPreconditionResult): string | null {
  if (result === true || result === null) return null;
  if (result === false) return "Orchestrator is not configured. Run /orchestrator config.";
  if (typeof result === "string") {
    return result === "" ? "Orchestrator is not configured. Run /orchestrator config." : result;
  }
  if (result.valid) return null;
  return result.reason ?? "Orchestrator is not configured. Run /orchestrator config.";
}

function selectRoute(route: RouteConfig): RoleSelection {
  return {
    provider: route.provider,
    model: route.model,
    ...(route.effort !== "" ? { effort: route.effort } : {}),
  };
}

  function capText(text: string, limit: number): string {
    return text.length > limit ? text.slice(0, limit) : text;
  }

  /**
   * The session id for plan-artifact writes, read defensively: older hosts
   * (and the test doubles) may not expose `sessionManager.getSessionId`.
   * An empty id degrades to the shared artifacts subdirectory — the writes
   * are best-effort either way.
   */
  function sessionIdOf(ctx: ExtensionContext): string {
    const manager = ctx.sessionManager as { getSessionId?: unknown } | undefined;
    const get = manager?.getSessionId;
    if (typeof get !== "function") return "";
    try {
      const id = (get as () => unknown).call(manager);
      return typeof id === "string" ? id : "";
    } catch {
      return "";
    }
  }

/** Cap on the classify/goal de-dup indexes (P2-7 style bounding). */
const DECISION_DEDUP_CAP = 2000;

/**
 * Stable synthetic id for a user prompt. The 1.8.0 `before_agent_start` user
 * event carries only the prompt text (no message id), so the text itself is
 * hashed (FNV-1a 32-bit + length). A collision requires the same text twice,
 * which dsh treats as "cannot be proven new → skip" anyway.
 */
function promptIdentity(prompt: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < prompt.length; index += 1) {
    hash ^= prompt.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `prompt:${(hash >>> 0).toString(36)}:${prompt.length}`;
}

/** Cap a Set used as a de-dup index, dropping oldest-first (insertion order). */
function capDedupIndex(index: Set<string>): void {
  if (index.size <= DECISION_DEDUP_CAP) return;
  let excess = index.size - DECISION_DEDUP_CAP;
  for (const value of index) {
    if (excess <= 0) break;
    index.delete(value);
    excess -= 1;
  }
}

/**
 * C-06 shared Executor Guardrail decision (design §3.2): one pure function
 * behind both boundary paths — the `turn_end` block on stable hosts and the
 * `agent_before_settle` executor branch (durable primary path, stable
 * fallback). Returns which limit tripped, or `null` when none did.
 * `executorStepCap === 0` means "no step cap" (the `cap > 0` guard below).
 */
function executorGuardrail(
  state: { readonly consecutiveFailures: number; readonly executorSteps: number },
  config: { readonly toolFailThreshold: number; readonly executorStepCap: number },
): "tool-failures" | "progress" | null {
  if (state.consecutiveFailures >= config.toolFailThreshold) return "tool-failures";
  if (config.executorStepCap > 0 && state.executorSteps >= config.executorStepCap) {
    return "progress";
  }
  return null;
}

/**
 * C-06 short-circuit: whether the `turn_end` boundary still owns the
 * Guardrail decision. Durable hosts discard `turn_end` return values and
 * never persist their drafts, so there `turn_end` must stage nothing and
 * return nothing — the settle boundary is the only effective Guardrail path.
 */
function guardrailAtTurnEnd(durableHost: boolean): boolean {
  return !durableHost;
}

/**
 * C-05c / C-05d (design §3.1 rule 6, v4.1): whether a busy-time input has
 * reached the request context. A plain-text input counts as delivered when
 * some `user` message's full text equals the input's text exactly. A
 * slash-prefixed input is expanded by the host before it reaches a request,
 * so full-text equality can never match it; per assumption A-8 the host
 * stamps user messages no earlier than the `input` event, so such an input
 * counts as delivered once a `user` message whose timestamp is not earlier
 * than the input's arrival exists (design §3.1 rule 6b, C-10b to re-measure).
 */
function inputReachedContext(messages: unknown, marker: RunInputRecord): boolean {
  if (!Array.isArray(messages)) return false;
  const slashPrefixed = marker.text.startsWith("/");
  for (const message of messages) {
    const record = asRecord(message);
    if (record === null || read(record, "role") !== "user") continue;
    if (slashPrefixed) {
      // A-8: timestamp-based delivery check (the host expands the input).
      const timestamp = read(record, "timestamp");
      const time =
        typeof timestamp === "number"
          ? timestamp
          : typeof timestamp === "string"
            ? Date.parse(timestamp)
            : Number.NaN;
      if (Number.isFinite(time) && time >= marker.at) return true;
      continue;
    }
    if (contentText(read(record, "content")) === marker.text) return true;
  }
  return false;
}

/** C-05d (rule 6a): fold whitespace runs and truncate to 200 chars for the notice. */
const UNDELIVERED_TEXT_MAX_CHARS = 200;

function foldInputText(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, UNDELIVERED_TEXT_MAX_CHARS);
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

export function registerOrchestratorHooks(
  pi: ExtensionAPI,
  runtime: SessionRuntime,
  callbacks: OrchestratorHookCallbacks,
): void {
  // Closure-local de-dup indexes: a live assistant/toolResult message is
  // projected once here, then hidden from the branch tail handed to the
  // boundary reconciler so counters are never double-applied.
  const projectedAssistant = new Set<string>();
  const projectedToolResults = new Set<string>();
  /** P2-4: ≤80ms throttle for live stream previews (coalesces text deltas). */
  const STREAM_PREVIEW_INTERVAL_MS = 80;
  let lastStreamPreviewAt = 0;
  let pendingStreamDelta = "";
  // C-07 (design §3.3): set by the `input` listener when a message arrives
  // while `runtime.finalReview` is up; consumed (and cleared) at the
  // budget-exhausted done boundary. Cleared wherever finalReview clears.
  let lateInputDuringFinalReview = false;

  function resetProjection(): void {
    projectedAssistant.clear();
    projectedToolResults.clear();
    pendingStreamDelta = "";
    lastStreamPreviewAt = 0;
  }

  function isProjectedAssistant(entry: unknown): boolean {
    const record = asRecord(entry);
    if (record === null || read(record, "type") !== "message") return false;
    const message = asRecord(read(record, "message"));
    if (message === null || read(message, "role") !== "assistant") return false;
    return projectedAssistant.has(assistantSignature(message));
  }

  function isProjectedToolResult(entry: unknown): boolean {
    const record = asRecord(entry);
    if (record === null || read(record, "type") !== "message") return false;
    const message = asRecord(read(record, "message"));
    if (message === null || read(message, "role") !== "toolResult") return false;
    const id = read(message, "toolCallId");
    return typeof id === "string" && projectedToolResults.has(id);
  }

  function reconcile(ctx: ExtensionContext): void {
    // P1-3: pass the FULL branch so a rejected boundary draft can be refolded
    // from complete truth; only the incremental tail scan skips live projections.
    const refolded = runtime.reconcilePendingBoundary(
      ctx.sessionManager.getBranch(),
      (entry) => isProjectedAssistant(entry) || isProjectedToolResult(entry),
    );
    if (refolded) resetProjection();
  }

  function limits(ctx: ExtensionContext): RolePromptLimits {
    const config = runtime.getEffectiveConfig(ctx.cwd);
    return {
      executorStepCap: config.executorStepCap,
      toolFailThreshold: config.toolFailThreshold,
      maxReviewRounds: config.maxReviewRounds,
    };
  }

  /**
   * WP-13a: the phase-stable tail `<orchestrator-state>` notice for the
   * current request; `""` while inactive. Views are built from the LIVE
   * runtime state (design §4.2) and carry every varying number (step cap,
   * failure threshold, review rounds) so the static section stays
   * byte-identical for the whole session. Evaluated AFTER the compat-line
   * `ensureRunStarted` call in `context_with_system`, so queued-input runs
   * see the folded state. Fields a package chose not to render (the
   * Executor's task list / execution order — review R1) keep their neutral
   * value; see the comment in the executor branch below.
   */
  function tailNotice(
    ctx: ExtensionContext,
    state: OrchestratorState,
    hints: { readonly decisionText: string | null },
  ): string {
    const role = state.role;
    if (role === null) return "";
    const config = runtime.getEffectiveConfig(ctx.cwd);
    if (role === "planner") {
      // Session decision style: the first-ask record first, then the
      // configured `askStyle` (workspace override, then global).
      const style = runtime.decisionStyle ?? styleFromAskStyle(config.askStyle);
      const styleText = decisionStyleText(style);
      const extraTools = effectivePlannerExtraTools(config.plannerExtraTools);
      // WP-14a: the authoritative `<task_results>` ledger, read live from the
      // open task run; empty until a handoff opened one (rendered in the
      // review mode only, after settleTaskRunLedger closed the round).
      const taskResults = runtime.taskRun === null ? [] : taskResultsOf(runtime.taskRun);
      return plannerStateNotice({
        plan: state.plan,
        reviewRound: state.reviewRound,
        maxReviewRounds: config.maxReviewRounds,
        planTruncated: state.planTruncated === true,
        // The live interrupted invariant (fold: prev executor + user reason,
        // plan dropped). A Stop during the Executor reaches the same
        // invariant through the user turn that drops the aborted marker;
        // a non-user-driven Stop recovery rides `resume` below instead.
        interrupted: state.plan === null && state.prev === "executor" && state.reason === "user",
        // WP-14a: true while a Stop-recovery resume segment is pending;
        // cleared when the next role entry lands (session-runtime fold).
        resume: runtime.resumePending,
        // Compat-line field: the durable continuation budget's closing pass.
        finalReview: runtime.finalReview,
        ...(styleText !== "" ? { decisionStyleText: styleText } : {}),
        ...(extraTools.length > 0 ? { extraTools } : {}),
        ...(taskResults.length > 0 ? { taskResults } : {}),
        // Decision-layer hints ride the tail (WP-13a). They are
        // phase-persistent slots (design §4.2): they render on every request
        // of the phase that owns them and are reset only by the next
        // classifyUserTurn / prefetchReviewHint cycle, so the tail stays
        // byte-stable within a phase. The per-phase persistent fields above
        // carry everything §4.2 allows into the tail.
        ...(hints.decisionText !== null && hints.decisionText !== ""
          ? { decisionText: hints.decisionText }
          : {}),
      });
    }
    return executorStateNotice({
      plan: state.plan ?? "",
      notes: state.notes ?? null,
      planTruncated: state.planTruncated === true,
      // WP-14a: true while a Stop-recovery resume segment is pending.
      resume: runtime.resumePending,
      stepCap: config.executorStepCap,
      toolFailThreshold: config.toolFailThreshold,
      // No task list / execution order here by decision (review R1): the
      // task graph reaches the Executor through the handoff's hidden notice
      // and the plan body in context, not through this per-request tail.
      // `TaskRecord` carries execution state only (no instruction/verify), so
      // the plan's task specs cannot be reconstructed from `runtime.taskRun`;
      // the cross-compact fidelity gap this leaves is recorded in ADR-0009.
    });
  }

  function syncHiddenThinking(ctx: ExtensionContext): void {
    runtime.setHiddenThinkingActive(ctx.ui, runtime.getState().role !== null);
  }

  function closedCard(): PhaseCardSnapshot | undefined {
    const active = runtime.getState().activeCard;
    return active !== null && active.kind === "phase"
      ? buildClosedCardSnapshot(active.card)
      : undefined;
  }

  /** Build a whole-value role entry, freezing the open card unless told not to. */
  function roleData(
    role: OrchestratorRole | null,
    reason: OrchestratorReason,
    overrides: Partial<Omit<RoleEntryData, "v" | "role" | "reason">> = {},
  ): RoleEntryData {
    const frozen = closedCard();
    return {
      v: 1,
      role,
      reason,
      plan: null,
      notes: null,
      reviewRound: 0,
      prev: runtime.getState().role,
      selection: null,
      ...(frozen !== undefined && overrides.closedCard === undefined ? { closedCard: frozen } : {}),
      ...overrides,
    };
  }

  function appendRole(ctx: ExtensionContext, data: RoleEntryData): void {
    pi.appendEntry(ENTRY_ROLE, data);
    runtime.applyCommittedEntry(ctx.sessionManager.getBranch().at(-1));
  }

  function appendSeal(ctx: ExtensionContext, data: PhaseSealEntryData): void {
    pi.appendEntry(ENTRY_PHASE_SEAL, data);
    runtime.applyCommittedEntry(ctx.sessionManager.getBranch().at(-1));
  }

  function hiddenNotice(
    content: string,
    details: OrchestratorNoticeDetails,
  ): {
    readonly type: "custom_message";
    readonly customType: typeof MSG_NOTICE;
    readonly content: string;
    readonly display: false;
    readonly details: OrchestratorNoticeDetails;
  } {
    return { type: "custom_message", customType: MSG_NOTICE, content, display: false, details };
  }

  /**
   * WP-14a (behavior 5): append the write-scope breaches of one tool call to
   * the currently running task's `scopeViolations` (record-only; dsh denies,
   * pi keeps evidence). The run is rebuilt immutably; no running task or no
   * breach leaves everything untouched.
   */
  function recordTaskScopeViolations(toolName: string, args: unknown, cwd: string): void {
    const run = runtime.taskRun;
    if (run === null) return;
    const violations = scopeViolationsOf(run, toolName, args, cwd);
    if (violations.length === 0) return;
    const index = run.tasks.findIndex((task) => task.status === "running");
    if (index < 0) return;
    runtime.taskRun = {
      ...run,
      tasks: run.tasks.map((task, position) =>
        position === index
          ? { ...task, scopeViolations: [...task.scopeViolations, ...violations] }
          : task,
      ),
    };
  }

  // -- decision layer (all fire-and-forget: the loop never awaits) ----------

  /** The executor report cap sent to the review screener. */
  const REVIEW_REPORT_MAX_CHARS = 4000;

  function decisionTelemetry(
    site: "classify" | "review" | "goal",
    messageId: string | undefined,
    result: Awaited<ReturnType<DecisionCaller["classify"]>>,
  ): void {
    const log = callbacks.decisionLog?.();
    if (log === undefined || log === null) return;
    try {
      log.append({
        site,
        kind: result.kind,
        ...(messageId !== undefined ? { messageId } : {}),
        ...(result.kind === "failed" ? { code: result.code } : {}),
        ...(result.kind === "ok"
          ? {
              confidence: result.confidence,
              latencyMs: result.latencyMs,
              model: result.model,
              truncated: result.truncated,
            }
          : {}),
      });
    } catch {
      // Telemetry never affects the loop.
    }
  }

  /**
   * Classify + goal-check a user turn. De-duplicated per message identity:
   * the host may re-present the same prompt (steer/follow-up), and a message
   * that cannot be proven new is skipped rather than re-billed (dsh parity).
   */
  function classifyUserTurn(prompt: string): void {
    // WP-13b: a pending off or a user-closed session never bills the decision
    // layer. The guard MUST sit before the de-dup marker below — the marker
    // maps deliberately survive an off, so a marked-but-skipped message
    // would never be classified after a later re-activation.
    if (runtime.pendingOff || runtime.userClosed()) return;
    const caller = callbacks.decisionCaller?.();
    if (caller === undefined || caller === null) return;
    const messageId = promptIdentity(prompt);
    const classified = runtime.classifiedMessageIds;
    // A2: a NEW user turn invalidates hints left over from the previous one —
    // a hint that never met its render condition must not surface a turn later.
    // This MUST run before the de-dup early return below: a re-presented
    // message id skips re-classification, and leaving the slots uncleared on
    // that path would surface the previous turn's hints in this turn's tail.
    runtime.decisionClassifyNotice = null;
    runtime.decisionGoalHint = null;
    if (classified.has(messageId)) return;
    classified.set(messageId, "classify");
    if (classified.size > DECISION_DEDUP_CAP) {
      for (const key of classified.keys()) {
        if (classified.size <= DECISION_DEDUP_CAP) break;
        classified.delete(key);
      }
    }

    void caller
      .classify(prompt, messageId)
      .then((result) => {
        decisionTelemetry("classify", messageId, result);
        const notice = caller.classifyNotice(result);
        if (notice !== undefined) runtime.decisionClassifyNotice = notice;
      })
      .catch(() => {});

    // The goal gate keeps its own de-dup so a classify-only config never
    // consumes the goal identity.
    if (!runtime.goalAskedMessageIds.has(messageId)) {
      runtime.goalAskedMessageIds.add(messageId);
      capDedupIndex(runtime.goalAskedMessageIds);
      void caller
        .goal(prompt)
        .then((result) => {
          decisionTelemetry("goal", messageId, result);
          const hint = caller.goalHint(result);
          if (hint !== undefined) runtime.decisionGoalHint = hint;
        })
        .catch(() => {});
    }
  }

  /** Pre-screen the executor report before the planner's review step. */
  function prefetchReviewHint(report: string, plan: string | null): void {
    const caller = callbacks.decisionCaller?.();
    if (caller === undefined || caller === null) return;
    // A2: a new review cycle starts — any unconsumed hint from the previous
    // cycle is dropped so it cannot leak into this one.
    runtime.decisionReviewHint = null;
    void caller
      .review(capText(report, REVIEW_REPORT_MAX_CHARS), plan)
      .then((result) => {
        decisionTelemetry("review", undefined, result);
        const hint = caller.reviewHint(result);
        runtime.decisionReviewHint = hint ?? null;
      })
      .catch(() => {});
  }

  // -- user turn transition (design §3.1 rule 1) ------------------------------
  // Shared by the `before_agent_start` start path and the run-start
  // compensation path (C-05b). Extracted verbatim: stable output is
  // byte-for-byte identical to the previously inlined block.

  /**
   * WP-14a (behavior 2): the `done(aborted)` entry for a Stop-interrupted
   * planner review. Since WP-14a, `agent_settled` only stages the resume
   * marker instead of writing this entry; it lands here, when the user's
   * next turn opens — BEFORE the `user` entry, so the fold sees the closed
   * round first (the entry order is load-bearing).
   */
  function writeAbortResumeDone(ctx: ExtensionContext): void {
    const state = runtime.getState();
    const config = runtime.getEffectiveConfig(ctx.cwd);
    appendRole(
      ctx,
      roleData("planner", "done", {
        plan: state.plan,
        notes: state.notes,
        reviewRound: state.reviewRound,
        prev: "planner",
        selection: selectRoute(config.planner),
        phase: state.activity,
        phaseSteps: state.turnSteps,
        aborted: true,
        summary: capText(NOTICES.abortedSummary, SUMMARY_MAX_CHARS),
      }),
    );
  }

  /**
   * Seal the open phase card (unless it is an empty activate shell) and write
   * the `user` role entry that opens the next planner turn.
   */
  function applyUserTurnTransition(ctx: ExtensionContext, prompt: string): void {
    // Design §2: a user turn ran since the last settle (WP-14a Stop recovery
    // reads this). The final-review flag also ends here: a new user turn
    // reopens handoff.
    runtime.userTurnInRun = true;
    runtime.finalReview = false;
    lateInputDuringFinalReview = false;
    // The `user` entry below resets the plan to null, so the previous run's
    // task ledger can never belong to the new turn — clear it unconditionally.
    // This closes the S-1 leftovers: a task run abandoned by an executor
    // Stop, a prepare failure (F-3) or a model-changed would otherwise ride
    // into the next review's `<task_results>` (done and off remain the other
    // clears; a fresh handoff opens a new run).
    runtime.taskRun = null;
    // An interrupted Executor is encoded through `prev: "executor"` on the
    // new entry; prompts.ts `isInterrupted()` reads exactly that invariant.
    // classifyUserTurn below only writes the decision hint slots, so this
    // read stays valid for both the marker guard and the seal below.
    const state = runtime.getState();
    // WP-14a (behavior 2): consume the abort-resume marker. A planner-review
    // Stop writes its `done(aborted)` entry FIRST (see above); an executor
    // marker is dropped — the `user` entry itself produces the interrupted
    // invariant (prev executor + user reason, plan dropped). Either way the
    // marker cannot survive into the new turn. S-2: the deferred banner is
    // only written when the folded state still IS a planner review; a
    // model-changed / re-activation in between leaves a plan-less planner
    // state, and writing `done(aborted)` there would fabricate a completion
    // banner for a plan that no longer exists — the marker is just dropped.
    if (runtime.pendingAbortResume !== null) {
      if (
        runtime.pendingAbortResume.kind === "planner-review" &&
        state.role === "planner" &&
        state.plan !== null &&
        state.reason !== "done"
      ) {
        writeAbortResumeDone(ctx);
      }
      runtime.pendingAbortResume = null;
    }
    // A2 (review slot): a new user turn also expires any unconsumed review
    // hint. On non-durable hosts the Guardrail handback opens the review
    // phase WITHOUT the settle path's `prefetchReviewHint` cycle, so a hint
    // left over from the previous plan's review would otherwise render in
    // this plan's guardrail review tail.
    runtime.decisionReviewHint = null;
    // Decision layer: classify + goal-check the incoming turn. Fire-and-
    // forget — the loop's timing never depends on the decision model.
    classifyUserTurn(prompt);
    if (state.plan === null && state.activeCard !== null && state.activeCard.kind === "phase" && !state.activeCard.closed) {
      // P2-7: `/orchestrator on` + first user message would otherwise seal
      // a brand-new, completely empty `activate` card before opening the
      // real `user` card. Skip the seal for that empty shell.
      const openCard = state.activeCard;
      const emptyActivateCard =
        openCard.reason === "activate" &&
        openCard.card.replies.length === 0 &&
        openCard.card.latestTool === null &&
        openCard.card.asks.length === 0;
      if (!emptyActivateCard) {
        appendSeal(ctx, {
          v: 1,
          openEntryId: openCard.entryId,
          card: buildClosedCardSnapshot(openCard.card),
          phase: state.phase,
          closedAt: Date.now(),
        });
      }
    }
    const config = runtime.getEffectiveConfig(ctx.cwd);
    appendRole(
      ctx,
      roleData("planner", "user", {
        plan: null,
        notes: null,
        reviewRound: 0,
        prev: state.role,
        selection: selectRoute(config.planner),
        phase: state.phase,
        phaseSteps: state.turnSteps,
      }),
    );
  }

  // -- session lifecycle ----------------------------------------------------

  pi.on("session_start", async (_event, ctx) => {
    runtime.cleanupTimers();
    runtime.stepRole = null;
    runtime.pendingActivate = false;
    runtime.pendingOff = false;
    runtime.pendingBoundarySync = false;
    runtime.internalModelSwitch = false;
    runtime.previousModel = null;
    runtime.isRunning = false;
    runtime.resetRunTracking();
    // WP-13a (R-12): feature-line session-scoped fields reset alongside the
    // compat-line run tracking on every session lifecycle event.
    runtime.resetFeatureFields();
    lateInputDuringFinalReview = false;
    resetProjection();

    await callbacks.probeOptionalTools(ctx);
    // Full O(N) deterministic rebuild; rehydrateFromBranch sets hydrated=true.
    runtime.rehydrateFromBranch(ctx.sessionManager.getBranch());
    // P1-10: never mount a terminal widget in rpc / print / json modes.
    if (ctx.mode === "tui") await callbacks.ensureDockMounted(ctx);
    await callbacks.syncVirtualModelCapacity(ctx);
    syncHiddenThinking(ctx);
    // Decision telemetry: create the parent dir + one retention sweep per day.
    const decisionLog = callbacks.decisionLog?.();
    if (decisionLog !== undefined && decisionLog !== null) {
      decisionLog.initialize(runtime.getEffectiveConfig(ctx.cwd).decisionLogRetentionDays);
    }
    const warning = runtime.consumeConfigWarning();
    if (warning !== null) ctx.ui.notify(warning, "warning");
    runtime.requestRender();
  });

  pi.on("session_tree", (_event, ctx) => {
    // P2-7: control flags from the old branch must not leak into the new tree.
    runtime.stepRole = null;
    runtime.pendingOff = false;
    runtime.pendingActivate = false;
    runtime.resetRunTracking();
    runtime.resetFeatureFields();
    // R-3: `lateInputDuringFinalReview` lives in this closure, outside
    // `resetRunTracking()` — a `/tree` during the final review must not carry
    // a stale flag into the next chain's done boundary.
    lateInputDuringFinalReview = false;
    resetProjection();
    runtime.rehydrateFromBranch(ctx.sessionManager.getBranch());
    syncHiddenThinking(ctx);
    runtime.requestRender();
  });

  pi.on("session_compact", (_event, ctx) => {
    resetProjection();
    runtime.rehydrateFromBranch(ctx.sessionManager.getBranch());
    syncHiddenThinking(ctx);
    runtime.requestRender();
  });

  pi.on("session_shutdown", (_event, ctx) => {
    runtime.cleanupTimers();
    runtime.isRunning = false;
    runtime.stepRole = null;
    runtime.resetRunTracking();
    runtime.resetFeatureFields();
    lateInputDuringFinalReview = false;
    // P1-10: remove the terminal widget so a reload does not stack dock lines.
    if (ctx.mode === "tui") ctx.ui.setWidget("orchestrator:dock", undefined);
    runtime.setHiddenThinkingActive(ctx.ui, false);
    runtime.detachTui();
  });

  // -- model selection ------------------------------------------------------

  pi.on("model_select", async (event, ctx) => {
    // `/orchestrator on|off` drives setModel itself (try/finally in commands).
    if (runtime.internalModelSwitch) return;

    const state = runtime.getState();
    const selectedVirtual = callbacks.isVirtualModel(event.model);

    if (event.source === "restore") {
      // Session_start folding is authoritative; never mutate role here.
      syncHiddenThinking(ctx);
      return;
    }
    if (event.source !== "set" && event.source !== "cycle") return;

    if (selectedVirtual) {
      const previous = event.previousModel;
      if (previous !== undefined && !callbacks.isVirtualModel(previous)) {
        runtime.previousModel = { provider: previous.provider, model: previous.id, effort: "" };
      }
      const failure = precheckFailure(await callbacks.validateActivationPreconditions(ctx));
      if (failure !== null) {
        // Leave the session inactive; no role entry, no dirty `message`.
        ctx.ui.notify(failure, "warning");
        return;
      }
      const config = runtime.getEffectiveConfig(ctx.cwd);
      // S-2 symmetry with the before_agent_start activation: a fresh
      // activation must not inherit a staged Stop-recovery marker.
      runtime.pendingAbortResume = null;
      appendRole(
        ctx,
        roleData("planner", "activate", {
          prev: null,
          plan: null,
          notes: null,
          reviewRound: 0,
          selection: selectRoute(config.planner),
        }),
      );
      runtime.setHiddenThinkingActive(ctx.ui, true);
      runtime.requestRender();
      return;
    }

    const previous = event.previousModel;
    const wasVirtual = previous !== undefined && callbacks.isVirtualModel(previous);
    if (wasVirtual && state.role !== null) {
      // Orchestration exits here: the ledger no longer belongs to any plan
      // and a staged Stop-recovery marker would fabricate a banner after a
      // later re-activation (S-1 / S-2).
      runtime.taskRun = null;
      runtime.pendingAbortResume = null;
      appendRole(
        ctx,
        roleData(null, "model-changed", {
          plan: null,
          notes: null,
          reviewRound: state.reviewRound,
          prev: state.role,
          selection: { provider: event.model.provider, model: event.model.id },
          phase: state.phase,
          phaseSteps: state.turnSteps,
        }),
      );
      runtime.setHiddenThinkingActive(ctx.ui, false);
      runtime.requestRender();
    }
  });

  // -- run start ------------------------------------------------------------

  pi.on("before_agent_start", async (event, ctx) => {
    reconcile(ctx);
    // Design §3.1 rule 1: the normal start path claims the run chain. Any
    // pending busy-time marker is dropped here — this run's prompt IS that
    // input, and the `user` entry below is written by the shared transition.
    runtime.chainActive = true;
    runtime.runStarted = true;
    runtime.undeliveredRunInputs = [];
    runtime.isRunning = true;
    const warning = runtime.consumeConfigWarning();
    if (warning !== null) ctx.ui.notify(warning, "warning");

    // WP-14c / R3: consume the one-shot slash-skill gesture marker at the
    // entry, BEFORE any branch. The justActivated branch returns before the
    // direct branch below, so consuming only there would leave the marker
    // staged past an activation turn (a `/skill:x` submitted with the very
    // turn that activates would misfire on a later turn). Only the direct
    // branch acts on the value; every other branch drops it.
    const gestureSkill = runtime.pendingSlashSkillName;
    runtime.pendingSlashSkillName = null;

    if (runtime.pendingOff) {
      runtime.pendingOff = false;
      runtime.finalReview = false;
      // WP-13b (M8): unified off landing — clear every session-scoped field.
      runtime.resetSessionScopedState();
      const state = runtime.getState();
      if (state.role !== null) {
        appendRole(
          ctx,
          roleData(null, "off", {
            plan: null,
            notes: null,
            reviewRound: state.reviewRound,
            prev: state.role,
            selection: state.selection,
            phase: state.phase,
            phaseSteps: state.turnSteps,
          }),
        );
      }
      runtime.setHiddenThinkingActive(ctx.ui, false);
      await callbacks.switchToPhysicalFallback(ctx);
      return undefined;
    }

    const pendingActivate = runtime.pendingActivate;
    runtime.pendingActivate = false;
    let state = runtime.getState();
    let justActivated = false;

    // WP-13b (H3): a session the user explicitly closed with off must not
    // silently re-activate just because the virtual model is still selected
    // (physical fallback failed). An explicit `/orchestrator on`
    // (`pendingActivate`) always activates; an explicit `model_select` of
    // the virtual model writes its own activate entry before this point, so
    // `userClosed()` never gates that path.
    if (
      state.role === null &&
      (pendingActivate || (callbacks.isVirtualModel(ctx.model) && !runtime.userClosed()))
    ) {
      const failure = precheckFailure(await callbacks.validateActivationPreconditions(ctx));
      if (failure !== null) {
        // P1-4: warn only. Returning a `message` would write a dirty custom
        // entry and duplicate the clear error later raised by `route()`.
        ctx.ui.notify(failure, "warning");
      } else {
        // P1-1: a deferred `/orchestrator on` must switch into the virtual
        // model BEFORE the activate entry lands. Otherwise the guard below
        // sees a physical model and immediately writes `model-changed`.
        const ok = pendingActivate
          ? (await callbacks.switchToVirtualModel?.(ctx)) ?? callbacks.isVirtualModel(ctx.model)
          : true;
        if (!ok) return undefined;
        const config = runtime.getEffectiveConfig(ctx.cwd);
        // S-2: a fresh activation must not inherit a staged Stop-recovery
        // marker — the folded state after `activate` is a plan-less planner,
        // and the consumer guard would drop the banner anyway; clearing here
        // makes the intent explicit.
        runtime.pendingAbortResume = null;
        appendRole(
          ctx,
          roleData("planner", "activate", {
            prev: null,
            plan: null,
            notes: null,
            reviewRound: 0,
            selection: selectRoute(config.planner),
          }),
        );
        runtime.setHiddenThinkingActive(ctx.ui, true);
        justActivated = true;
        state = runtime.getState();
      }
    }

    if (state.role !== null && !callbacks.isVirtualModel(ctx.model)) {
      // The model was switched away without `model_select` (e.g. a host
      // restore). Preserve history and exit read-only for this run.
      // Symmetry with the `model_select` model-changed branch: the ledger no
      // longer belongs to any plan, and a staged Stop-recovery marker would
      // fabricate a banner after a later re-activation (S-1 / S-2).
      runtime.taskRun = null;
      runtime.pendingAbortResume = null;
      appendRole(
        ctx,
        roleData(null, "model-changed", {
          plan: null,
          notes: null,
          reviewRound: state.reviewRound,
          prev: state.role,
          selection: null,
          phase: state.phase,
          phaseSteps: state.turnSteps,
        }),
      );
      runtime.setHiddenThinkingActive(ctx.ui, false);
      return undefined;
    }

    if (state.role !== null && !justActivated && event.messageType === "user") {
      // WP-14c (hooks D, slash-skill direct): when the host already expanded
      // the prompt's `/skill:<name>` gesture into a skill block, the run goes
      // straight to the Executor through the injected `commitHandoff` (never
      // through the handoff tool's execute, so no decision-style first ask
      // fires here). Gated on the planner's first pass of a plan, a
      // user-closed session and the callback itself; everything else keeps
      // the normal planner flow. The skill body stays in the user message —
      // the committed plan only names the skill.
      //
      // C-2: the conditions are judged on the POST-transition state — after
      // `applyUserTurnTransition` every fresh user turn is a planner first
      // pass (plan null), so a slash gesture following a Stop-interrupted
      // executor or review run still goes direct instead of degrading to the
      // normal planner flow.
      //
      // R3 relevance guard: the prompt's skill block only triggers the direct
      // path when this submission's pre-expansion text was the matching
      // `/skill:<name>` gesture (recorded one-shot by the `input` listener);
      // a hand-pasted block has no matching gesture and keeps the planner
      // flow. The marker itself was already consumed at the entry above.
      // Entry order is load-bearing: the user-turn transition lands the
      // `user` entry first, then the handoff commit writes the executor
      // entry.
      applyUserTurnTransition(ctx, event.prompt);
      const postTransition = runtime.getState();
      const commit = callbacks.commitHandoff;
      const skillBlock =
        commit !== undefined &&
        postTransition.role === "planner" &&
        postTransition.plan === null &&
        !runtime.userClosed()
          ? parseSkillBlock(event.prompt)
          : null;
      if (commit !== undefined && skillBlock !== null && skillBlock.name === gestureSkill) {
        const committed = await commit(
          ctx,
          { plan: skillRunPlan(skillBlock.name, skillBlock.userMessage ?? "") },
          // B-1: no hidden steer notice on this path — the run's first request
          // has no assistant/toolResult pair between the user prompt and the
          // notice, so the notice would land as a second adjacent user
          // message. The same request's `context_with_system` tail already
          // carries the executor view.
          { notify: false },
        );
        if (committed.isError) {
          // C-2: a refused commit (bad config, missing credentials) must not
          // be silent — warn once, then fall through to the normal planner
          // flow.
          ctx.ui.notify(
            `Slash-skill direct run refused: ${committed.details?.error ?? "unknown reason"} — continuing with the normal planner flow.`,
            "warning",
          );
        }
      }
    }

    runtime.requestRender();
    return undefined;
  });

  // -- run-start compensation (design §3.1 rules 3-4, C-05b) -----------------

  /**
   * Idempotent "make sure this run started" path for runs that never saw
   * `before_agent_start` — durable busy-time queued inputs, settle
   * continuations, retry/overflow continuations and restart resumes all fire
   * `agent_start` only. Runs started the normal way return right after the
   * `chainActive` claim, so stable output stays byte-for-byte identical.
   *
   * C-05c (design §3.1 rule 3, v4): the compensation NEVER writes an entry
   * and never runs the user-turn transition — a busy-time input keeps the
   * current role on both hosts, which is exactly the 0.2.1 stable behaviour
   * (review F-1 / F-8). It only reconciles once and claims `isRunning`, and
   * marks the segment as announced (F-3). Returns whether the compensation
   * actually ran, so `context_with_system` / `turn_start` only reconcile
   * themselves when it did not (F-7). Synchronous by design: no await, no
   * entry I/O.
   */
  function ensureRunStarted(ctx: ExtensionContext): boolean {
    runtime.chainActive = true;
    runtime.segmentAnnounced = true;
    if (runtime.runStarted) return false;
    runtime.runStarted = true;
    reconcile(ctx);
    runtime.isRunning = true;
    return true;
  }

  pi.on("agent_start", (_event, ctx) => {
    // Rule 4: unconditional chain claim + compensation. `registerOrchestratorHooks`
    // runs BEFORE the composition root's spinner-only `agent_start` listener
    // (index.ts step 8), so the run flags are settled before the dock reads
    // them.
    ensureRunStarted(ctx);
  });

  // -- busy-time input observation (design §3.1 rule 2) ----------------------

  pi.on("input", (event, ctx) => {
    // Pure observation (F5): this listener never rewrites input — no
    // `transform` / `handled` result, that right belongs to WP-14.
    // Extension-issued input is never a run input. Idle input (no chain)
    // drops a stale marker instead (v4): the user started fresh, so a
    // leftover from a chain that ended abnormally must not surface in some
    // later run. Input while an off is pending (I-R7) is not a run input
    // either.
    if (event.source === "extension") {
      return undefined;
    }
    if (!runtime.chainActive) {
      runtime.undeliveredRunInputs = [];
      // WP-14c / R3 relevance guard (one-shot, see
      // `SessionRuntime.pendingSlashSkillName`): the host expands a
      // `/skill:<name>` gesture only AFTER this event, so the pre-expansion
      // text is the only proof that the prompt's skill block came from a real
      // gesture. Extension sources never reach this branch (early return
      // above). Still pure observation: no transform, no `handled`, the
      // listener keeps returning `undefined` (contract (e)).
      const raw = event.text.trimStart();
      const gestureName = raw.startsWith("/skill:")
        ? raw.slice("/skill:".length).trim().split(/\s+/)[0] ?? ""
        : "";
      runtime.pendingSlashSkillName = gestureName === "" ? null : gestureName;
      return undefined;
    }
    if (runtime.pendingOff) {
      return undefined;
    }
    // C-07 (design §3.3): a message sent while the final review is running
    // cannot be run — the chain has no continuation left, and the durable
    // host drops the queued input at the final boundary. Remember it so the
    // done boundary can tell the user once to send it again.
    const duringFinalReview = runtime.finalReview;
    if (duringFinalReview) lateInputDuringFinalReview = true;
    // C-05d (v4.1 §2): bounded queue instead of a single slot — several
    // busy-time inputs may go unprocessed and must all surface in the
    // chain-end notice (rule 6a). Final-review arrivals carry the R-2 flag:
    // the done boundary's late-input warning reports them, so rule 6a must
    // not repeat them.
    runtime.recordRunInput({
      text: event.text,
      source: event.source,
      at: Date.now(),
      ...(duringFinalReview ? { duringFinalReview: true } : {}),
    });
    runtime.queuedInputsInChain += 1;
    return undefined;
  });

  // -- per-request context --------------------------------------------------

  pi.on("context_with_system", (event, ctx): ContextEventResult => {
    // C-05c rule 4 (F-7): request-first compensation (A-1). Chain membership
    // is required (`chainActive`): an out-of-chain auxiliary request must
    // never claim the run. The compensation reconciles internally, so this
    // handler only folds again when the compensation did NOT run.
    const compensated =
      !runtime.runStarted && runtime.chainActive ? ensureRunStarted(ctx) : false;
    if (!compensated) reconcile(ctx);
    // WP-14a (behavior 3): non-user-driven Stop recovery. A staged
    // abort-resume marker meeting a run that started WITHOUT a user turn
    // (`userTurnInRun` false — per the v4 contract only
    // `applyUserTurnTransition` sets it) becomes a pending resume: the tail
    // carries `resume` for this segment and the review round stays
    // untouched. No role entry is written here. `resumePending` clears when
    // the next role entry lands (session-runtime fold).
    if (
      runtime.pendingAbortResume !== null &&
      runtime.chainActive &&
      runtime.runStarted &&
      !runtime.userTurnInRun
    ) {
      runtime.resumePending = true;
      runtime.pendingAbortResume = null;
    }
    // C-05c rule 6 / C-05d rule 6b (v4.1): an undelivered busy-time input
    // confirmed inside a request context leaves the notice queue (rule 6a)
    // and refunds its continuation reserve — it no longer tightens the
    // budget (F-8 / F-4). Slash-prefixed inputs are confirmed by timestamp
    // (assumption A-8), plain ones by full-text equality.
    if (runtime.undeliveredRunInputs.length > 0) {
      const stillUndelivered = runtime.undeliveredRunInputs.filter(
        (record) => !inputReachedContext(event.messages, record),
      );
      const deliveredCount = runtime.undeliveredRunInputs.length - stillUndelivered.length;
      if (deliveredCount > 0) {
        runtime.undeliveredRunInputs = stillUndelivered;
        runtime.queuedInputsInChain = Math.max(0, runtime.queuedInputsInChain - deliveredCount);
      }
    }
    const state = runtime.getState();
    const hiddenTools = computeHiddenToolNames({
      ownedTools: runtime.ownedTools,
      allTools: pi.getAllTools() as ToolInfoLike[],
      extensionSourcePath: runtime.extensionSourcePath,
      role: state.role,
    });
    // Decision-layer hints (fail-open): the slots are PHASE-PERSISTENT
    // fields (design §4.2 — the one-shot "read then clear" tail fields are an
    // explicitly rejected alternative), so reading them here does NOT clear
    // them. `decisionReviewHint` renders on every review-phase request until
    // the next `prefetchReviewHint` cycle, `decisionClassifyNotice` /
    // `decisionGoalHint` on every planner first-pass request until the next
    // `classifyUserTurn` — each of those nulls the slots before re-firing, so
    // a stale hint can never leak into a later, unrelated turn. An
    // Executor-phase request reads neither slot, so a hint parked during the
    // first pass still reaches the review phase instead of being silently
    // dropped. WP-13a: the hint rides the tail `<orchestrator-state>` notice
    // (never the static section).
    const plannerPlanning = state.role === "planner" && state.plan === null;
    const plannerReviewing = state.role === "planner" && state.plan !== null;
    let decisionText: string | null = null;
    if (plannerReviewing && runtime.decisionReviewHint !== null) {
      decisionText = runtime.decisionReviewHint;
    }
    if (plannerPlanning) {
      if (runtime.decisionClassifyNotice !== null) {
        decisionText = runtime.decisionClassifyNotice;
      }
      if (runtime.decisionGoalHint !== null) {
        decisionText =
          decisionText === null ? runtime.decisionGoalHint : `${decisionText}\n${runtime.decisionGoalHint}`;
      }
    }
    // WP-13a: the system-prompt section is the byte-invariant static prompt;
    // every dynamic piece (role, plan, review round, thresholds, hints) rides
    // the tail notice on the anchor user message. Evaluated AFTER the
    // compat-line `ensureRunStarted` above (handover contract).
    const rolePrompt = state.role === null ? "" : staticOrchestratorPrompt();
    const tailState = tailNotice(ctx, state, { decisionText });
    return {
      messages: projectContextWithSystem(event.messages, {
        hiddenToolNames: hiddenTools,
        rolePrompt,
        ...(tailState !== "" ? { tailState } : {}),
      }),
    };
  });

  // -- per-step events ------------------------------------------------------

  pi.on("turn_start", (_event, ctx) => {
    // C-05c rule 4: compensate BEFORE the stepRole lock. The compensation
    // writes no entry (v4), so the lock simply sees the current role; only
    // fold again here when the compensation did not already run (F-7).
    if (!ensureRunStarted(ctx)) reconcile(ctx);
    // P0-3: lock the role for this whole step. Same-message handoffs must not
    // retroactively promote a Planner `[handoff, write]` batch to Executor.
    runtime.stepRole = runtime.getState().role;
    runtime.requestRender();
  });

  pi.on("message_update", (event) => {
    if (runtime.getState().role === null) return;
    // P0-1: pre-register every toolCall id on the FIRST streamed frame, before
    // InteractiveMode creates its ToolExecutionComponent (zero-flicker 0 rows).
    for (const call of liveToolCalls(event.message)) {
      runtime.registerMutedToolCall(call.id, call.name);
    }
    const streamEvent = asRecord(event.assistantMessageEvent);
    if (streamEvent !== null && read(streamEvent, "type") === "text_delta") {
      const delta = read(streamEvent, "delta");
      if (typeof delta === "string") {
        // Coalesce deltas instead of dropping them: no text is lost, but at
        // most one repaint per 80ms reaches the card renderer.
        pendingStreamDelta += delta;
        const now = Date.now();
        if (now - lastStreamPreviewAt >= STREAM_PREVIEW_INTERVAL_MS) {
          lastStreamPreviewAt = now;
          runtime.recordStreamDelta(pendingStreamDelta);
          pendingStreamDelta = "";
        }
      }
    }
  });

  pi.on("message_end", (event, _ctx): MessageEndEventResult | undefined => {
    const state = runtime.getState();
    if (state.role === null) return undefined;
    runtime.clearStreamPreview();
    if (event.message.role !== "assistant") {
      // P1-4: a streamed steer / follow-up keeps the current role in place.
      return undefined;
    }
    pendingStreamDelta = "";
    const signature = assistantSignature(event.message);
    if (projectedAssistant.has(signature)) return undefined;
    projectedAssistant.add(signature);
    capProjection(projectedAssistant);
    // Reuse the fold's exact reply / activity / step logic (valid steps only:
    // stopReason !== "error" && stopReason !== "aborted"), keyed by a live id.
    runtime.applyCommittedEntry({
      type: "message",
      id: `live:assistant:${signature}`,
      timestamp: Date.now(),
      message: event.message,
    });
    runtime.clearStreamPreview();
    return undefined;
  });

  pi.on("tool_call", (event, ctx): ToolCallEventResult | undefined => {
    const state = runtime.getState();
    // P1-4: fall back to the committed role when no step lock is present.
    const effectiveRole = runtime.stepRole ?? state.role;

    // WP-13b: while a streaming off is pending the loop is closing — a
    // handoff would open a run the off must immediately close and an ask
    // could never reach the user, so every orchestration-owned tool is
    // refused outright.
    if (runtime.pendingOff && isOrchestratorOwnedToolName(event.toolName)) {
      return {
        block: true,
        reason: "An /orchestrator off is pending; orchestration tools are refused.",
      };
    }

    // Planner positive allowlist. Applies to nested (`parentToolCallId`) calls
    // too — `plannerDenialReason` returns `string | null`, so `!== null` blocks.
    // It also denies `orchestrator_task_update` (the Executor's reporting tool
    // is deliberately not on the Planner allowlist, sync-v2 §4.4). WP-14a:
    // configured extra tools bypass the allowlist, so they ride the context —
    // recomputed per call from the live config; empty extras keep the
    // context-less call (byte-identical denial text).
    if (effectiveRole === "planner") {
      const extraTools = effectivePlannerExtraTools(
        runtime.getEffectiveConfig(ctx.cwd).plannerExtraTools,
      );
      const denial = plannerDenialReason(
        event.toolName,
        event.input,
        extraTools.length > 0 ? { extraTools: new Set(extraTools) } : undefined,
      );
      if (denial !== null) return { block: true, reason: denial };
    }

    // A foreign extension may have overwritten one of our tool names; only
    // block tools we still own (ADR-0004 sourceInfo.path attribution).
    if (
      state.role === null &&
      isStillOwnedTool(
        event.toolName,
        pi.getAllTools() as ToolInfoLike[],
        runtime.ownedTools,
        runtime.extensionSourcePath,
      )
    ) {
      return {
        block: true,
        reason: "Orchestrator tools are only available while Orchestration is active.",
      };
    }

    if (effectiveRole === "executor" && event.toolName === "orchestrator_handoff") {
      return { block: true, reason: "orchestrator_handoff is only available to Planner." };
    }

    // WP-13b (M10a): role gate — the Executor never addresses the user
    // directly; `executorDenialReason` routes the question back to the
    // Planner. Single check, trivially revertable.
    if (effectiveRole === "executor") {
      const denial = executorDenialReason(event.toolName);
      if (denial !== null) return { block: true, reason: denial };
    }

    // C-07 (design §3.3): during the final review the chain has no
    // continuation left, so a handoff could never be answered. Hard gate on
    // both hosts (tool_call is bridged by stable and durable alike).
    if (runtime.finalReview && effectiveRole === "planner" && event.toolName === "orchestrator_handoff") {
      return { block: true, reason: FINAL_REVIEW_HANDOFF_BLOCK };
    }

    // WP-14a (behavior 5): record-only write-scope evidence. A write call
    // outside the running task's declared scope (or any write against a
    // read-only task) is appended to that task's `scopeViolations`, so the
    // planner's `<task_results>` ledger carries it. Nothing is denied.
    if (runtime.taskRun !== null && state.role !== null) {
      recordTaskScopeViolations(event.toolName, event.input, ctx.cwd);
    }

    if (state.role !== null) runtime.registerMutedToolCall(event.toolCallId, event.toolName);
    return undefined;
  });

  pi.on("tool_execution_start", (event) => {
    if (runtime.getState().role === null) return;
    runtime.registerMutedToolCall(event.toolCallId, event.toolName);
    // Nested calls stay muted but must not overwrite the main card's tool row.
    if (event.parentToolCallId === undefined) {
      runtime.recordToolStart(event.toolCallId, event.toolName, event.args);
    }
  });

  pi.on("tool_execution_end", (event) => {
    const state = runtime.getState();
    if (state.role === null) return;
    runtime.registerMutedToolCall(event.toolCallId, event.toolName);

    const result = asRecord(event.result);
    const resultLike: ToolResultLike = {
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      content: result !== null ? read(result, "content") : event.result,
      isError: event.isError,
      details: result !== null ? read(result, "details") : undefined,
      structuredContent: result !== null ? read(result, "structuredContent") : undefined,
    };
    // Failure counting follows the classifier alone: the anchored cancellation
    // exemption (priority 1) wins even when the host reports `isError: true`.
    const failed = isExecutorFailure(event.toolName, resultLike);

    const active = state.activeCard;
    if (active !== null && active.kind === "phase" && event.parentToolCallId === undefined && active.card.latestTool?.callId === event.toolCallId) {
      const card = active.card;
      const mutableCard = card as { -readonly [K in keyof PhaseCardSnapshot]: PhaseCardSnapshot[K] };
      // P1-8: the card row still shows `failed || isError` for an exempt cancel.
      mutableCard.latestTool = { ...card.latestTool!, status: failed || event.isError === true ? "error" : "done" };
      mutableCard.cardRevision += 1;
      (active as { cardRevision: number }).cardRevision += 1;
    }

    // P1-8: Planner and Executor both accumulate toolFailures; only the
    // Executor's consecutive-failure Guardrail counter is step-role scoped.
    if (failed) {
      const mutable = state as MutableOrchestratorState;
      mutable.activity = bumpActivity(state.activity, 1, 0);
      mutable.phase = bumpActivity(state.phase, 1, 0);
      mutable.sessionActivity = bumpActivity(state.sessionActivity, 1, 0);
      if (runtime.stepRole === "executor") mutable.consecutiveFailures += 1;
    } else if (runtime.stepRole === "executor") {
      const mutable = state as MutableOrchestratorState;
      if (mutable.consecutiveFailures !== 0) mutable.consecutiveFailures = 0;
    }

    // P1-7: `details.todos` is the authoritative array; fall back to a JSON
    // payload embedded in the text content for externally-supplied tools.
    if (event.toolName === "todo_write" && result !== null) {
      const details = asRecord(read(result, "details"));
      let todos: unknown = details === null ? undefined : read(details, "todos");
      if (todos === undefined) {
        const parsed = parseJsonRecord(contentText(read(result, "content")));
        if (parsed !== null) todos = read(parsed, "todos");
      }
      if (todos !== undefined) runtime.recordTodoWrite(todos);
    }

    // P0-5: backfill answers for an external `ask_user_question` that never
    // called the runtime's recordAskBatch itself.
    if (event.toolName === "ask_user_question") {
      const batch = askBatchFromResult(event.toolCallId, result);
      if (batch !== null) runtime.recordAskBatch(batch);
    }

    projectedToolResults.add(event.toolCallId);
    capProjection(projectedToolResults);
    runtime.requestRender();
  });

  // -- step / run boundaries -----------------------------------------------

  pi.on("turn_end", async (event, ctx): Promise<TurnEndEventResult | undefined> => {
    const state = runtime.getState();
    const config = runtime.getEffectiveConfig(ctx.cwd);

    // P0-4 scheme A: a streaming `/orchestrator off` lands on this boundary,
    // then the rest of the step finishes under the physical model naturally
    // (no `continue: true` is returned). C-06: durable never persists turn_end
    // drafts, so there the off entry is appended DIRECTLY and nothing is
    // returned; stable keeps the 0.2.1 draft return byte-for-byte.
    if (runtime.pendingOff) {
      runtime.pendingOff = false;
      runtime.finalReview = false;
      lateInputDuringFinalReview = false;
      // WP-13b (M8): unified off landing — clear every session-scoped field
      // on both hosts (durable direct write and stable draft return).
      runtime.resetSessionScopedState();
      // C-1: match the other three off landings — an off entry is written
      // only for an ACTIVE session. An inactive run still completes the off
      // (cleanup above, hidden-thinking sync, physical fallback) but writes
      // no `prev: null` off entry.
      const offData =
        state.role !== null
          ? roleData(null, "off", {
              plan: null,
              notes: null,
              reviewRound: state.reviewRound,
              prev: state.role,
              selection: state.selection,
              phase: state.phase,
              phaseSteps: state.turnSteps,
            })
          : null;
      if (isDurableHost(process.env)) {
        // R5: durable's appendRole is a synchronous in-memory append whose
        // persistence is fire-and-forget, so it must come first and nothing
        // that can throw may precede it.
        if (offData !== null) appendRole(ctx, offData);
        runtime.setHiddenThinkingActive(ctx.ui, false);
        await callbacks.switchToPhysicalFallback(ctx);
        return undefined;
      }
      if (offData !== null) {
        runtime.stageBoundaryTransition({ role: null, reason: "off", plan: null, notes: null });
        runtime.setHiddenThinkingActive(ctx.ui, false);
        await callbacks.switchToPhysicalFallback(ctx);
        return { entries: [{ type: "custom", customType: ENTRY_ROLE, data: offData }] };
      }
      runtime.setHiddenThinkingActive(ctx.ui, false);
      await callbacks.switchToPhysicalFallback(ctx);
      return undefined;
    }

    // C-06: durable hosts discard turn_end return values entirely, so below
    // this line nothing may stage state or return entries on durable — the
    // Guardrail decision lives at the settle boundary there. Non-durable
    // hosts keep the 0.2.1 Guardrail block byte-for-byte.
    if (!guardrailAtTurnEnd(isDurableHost(process.env))) return undefined;

    if (event.outcome !== "completed") return undefined;
    // P0-3: never judge the Guardrail by the live `state.role`.
    if (runtime.stepRole !== "executor") return undefined;

    const guardrail = executorGuardrail(state, config);
    if (guardrail === null) return undefined;

    const byFailures = guardrail === "tool-failures";
    const reason: OrchestratorReason = guardrail;
    const roleEntry: Partial<Omit<RoleEntryData, "v" | "role" | "reason">> = {
      plan: state.plan,
      notes: null,
      reviewRound: state.reviewRound,
      prev: "executor",
      selection: selectRoute(config.planner),
      phase: state.phase,
      // P2-4: this closes the Executor phase, not the whole turn.
      phaseSteps: state.executorSteps,
    };
    // A2: this handback opens the review phase WITHOUT the settle path's
    // `prefetchReviewHint` cycle (that only runs at `agent_before_settle`),
    // so the review slot must be dropped here — a hint left over from an
    // earlier plan's review would otherwise render in this handback's tail.
    runtime.decisionReviewHint = null;
    runtime.stageBoundaryTransition({
      role: "planner",
      reason,
      plan: state.plan,
      notes: null,
      reviewRound: state.reviewRound,
    });
    const details: OrchestratorNoticeDetails = byFailures
      ? { v: 1, kind: "tool-failures", failures: state.consecutiveFailures, reviewRound: state.reviewRound }
      : { v: 1, kind: "progress", steps: state.executorSteps, reviewRound: state.reviewRound };
    const content = byFailures
      ? NOTICES.toolFailures(state.consecutiveFailures)
      : NOTICES.progress(state.executorSteps);
    // WP-14a (behavior 5): the entries above are determined — close the
    // round's task ledger before the review entries are handed back. The
    // run is NOT cleared: the planner's review tail keeps the settled
    // `<task_results>` ledger until done / off.
    runtime.settleTaskRunLedger(sessionIdOf(ctx));
    return {
      entries: [
        { type: "custom", customType: ENTRY_ROLE, data: roleData("planner", reason, roleEntry) },
        hiddenNotice(content, details),
      ],
      continue: true,
    };
  });

  pi.on("agent_before_settle", (event, ctx) => {
    try {
      reconcile(ctx);
      if (event.outcome !== "completed") return undefined;
      const state = runtime.getState();
      // v4.1 (A-2 measured false): the guard stays on the host signal alone.
      // The durable host silently drops busy-time inputs, so an own signal on
      // the not-yet-in-context marker would early-exit a settle whose queue
      // is actually empty — the chain would settle with neither review nor
      // done after the executor's run (design §3.1 rule 6).
      const pending = ctx.hasPendingMessages();
      // Rule 6b (v4.1): at every settle edge where the host holds NO queued
      // input, every busy-time input of this chain was either delivered (its
      // reserve was already refunded per request) or silently dropped by the
      // host (A-2) — dropped inputs never cost the host a continuation, so
      // the whole reserve zeroes HERE, before the final-review / budget
      // decisions below read it. With `pending` true the guard below
      // early-exits and the reserve stays (the host really is holding
      // inputs, and they may still cost it one continuation each).
      if (!pending) runtime.queuedInputsInChain = 0;
      if (
        state.role === null ||
        runtime.pendingOff ||
        pending ||
        !callbacks.isVirtualModel(ctx.model)
      ) {
        return undefined;
      }
      const config = runtime.getEffectiveConfig(ctx.cwd);

      if (state.role === "executor") {
        // P0-3: `reviewRound` is incremented ONLY by `orchestrator_handoff` when
        // Planner sends the work back. A normal Executor -> Review transition
        // keeps the current round.
        const reviewRound = state.reviewRound;
        // C-06 shared Guardrail decision (design §3.2): on stable hosts
        // `turn_end` already handed back when a limit tripped (the role would
        // be planner here), so settling as executor means no limit fired and
        // this is the review path — while on durable, which drops turn_end
        // return values, this is the ONLY Guardrail path. Same entry /
        // notice / continue shape for all three reasons.
        const guardrail = executorGuardrail(state, config);
        const reason: OrchestratorReason = guardrail ?? "review";
        // Decision layer: pre-screen the executor's report fire-and-forget; the
        // hint lands in runtime.decisionReviewHint for the planner's review
        // prompt (rendered on the next step).
        prefetchReviewHint(state.lastStepText, state.plan);
        runtime.stageBoundaryTransition({
          role: "planner",
          reason,
          plan: state.plan,
          notes: null,
          reviewRound,
        });
        // C-07 (design §3.3, R2): the ONLY continue:true return point decides
        // the final review FIRST. isFinalReview reads the PRE-increment count
        // (`used + 1 >= budget`): when this upcoming continuation is the last
        // one the budget allows, the boundary still runs the review, but the
        // chain afterwards goes through the done branch with continue:false
        // and never requests a continuation the durable host would reject
        // with `continuation limit reached (5)`. The next segment is
        // compensated entry-free by design (v4): no continuation bookkeeping
        // beyond the counter below is needed here.
        const finalRound = isFinalReview({
          used: runtime.chainContinues,
          queuedInputs: runtime.queuedInputsInChain + LATE_INPUT_RESERVE,
          durable: isDurableHost(process.env),
        });
        if (finalRound) {
          runtime.finalReview = true;
          ctx.ui.notify(FINAL_REVIEW_UI_NOTICE, "warning");
        }
        runtime.chainContinues += 1;
        const noticeDetails: OrchestratorNoticeDetails =
          guardrail === "tool-failures"
            ? { v: 1, kind: "tool-failures", failures: state.consecutiveFailures, reviewRound }
            : guardrail === "progress"
              ? { v: 1, kind: "progress", steps: state.executorSteps, reviewRound }
              : { v: 1, kind: "review", reviewRound };
        const noticeContent =
          guardrail === "tool-failures"
            ? NOTICES.toolFailures(state.consecutiveFailures)
            : guardrail === "progress"
              ? NOTICES.progress(state.executorSteps)
              : finalRound
                ? NOTICES.finalReview
                : NOTICES.review;
        // WP-14a (behavior 5): the entries below are determined — close the
        // round's task ledger here too, so a durable host (which discards
        // `turn_end` drafts and relies on this settle branch as the only
        // review path) settles the same way the stable `turn_end` boundary
        // does. The run stays open for the planner's review tail.
        runtime.settleTaskRunLedger(sessionIdOf(ctx));
        return {
          entries: [
            {
              type: "custom",
              customType: ENTRY_ROLE,
              data: roleData(
                "planner",
                reason,
                {
                  plan: state.plan,
                  notes: null,
                  reviewRound,
                  prev: "executor",
                  selection: selectRoute(config.planner),
                  phase: state.phase,
                  phaseSteps: state.executorSteps,
                }
              ),
            },
            hiddenNotice(noticeContent, noticeDetails),
          ],
          continue: true,
        };
      }

      if (state.plan !== null && state.reason !== "done") {
        // Design §2: the chain reached done — a final-review flag ends here.
        // A message sent during the final review is reported once below (it
        // is only actually lost when the budget is spent and the host drops
        // the queued input at this boundary).
        const lateInputReport = lateInputDuringFinalReview;
        runtime.finalReview = false;
        lateInputDuringFinalReview = false;
        // WP-14a (behavior 5): a done closes the round's task ledger. Both
        // return shapes below (the direct `pi.appendEntry` write when the
        // continuation budget is spent, and the empty-entries budget return)
        // pass through here, so the clear does not depend on reading the
        // returned entries back.
        runtime.taskRun = null;
        const durationMs =
          state.turnStartedAt === null || state.turnStartedAt <= 0
            ? undefined
            : Math.max(0, Date.now() - state.turnStartedAt);
        const doneEntry = roleData(
          "planner",
          "done",
          {
            plan: state.plan,
            notes: state.notes,
            reviewRound: state.reviewRound,
            prev: "planner",
            selection: selectRoute(config.planner),
            phase: state.activity,
            phaseSteps: state.turnSteps,
            aborted: false,
            ...(durationMs !== undefined ? { durationMs } : {}),
            summary: capText(state.lastStepText, SUMMARY_MAX_CHARS),
          }
        );
        runtime.stageBoundaryTransition({
          role: "planner",
          reason: "done",
          plan: state.plan,
          notes: state.notes,
          reviewRound: state.reviewRound,
        });
        // C-07 (design §3.3): with the durable budget spent, the host rejects
        // this boundary's continuation accounting (pendingInputs + full
        // count) BEFORE appending boundary drafts, which would drop the done
        // role entry entirely. pi.appendEntry is a synchronous in-memory
        // append whose persistence is fire-and-forget (R5), so the entry is
        // written directly and this boundary returns no drafts — everything
        // above that could throw has already run.
        const budgetSpent =
          isDurableHost(process.env) &&
          runtime.chainContinues >=
            reviewContinuationBudget({
              used: runtime.chainContinues,
              queuedInputs: runtime.queuedInputsInChain + LATE_INPUT_RESERVE,
              durable: true,
            });
        if (budgetSpent) {
          pi.appendEntry(ENTRY_ROLE, doneEntry);
          // R-6: keep the direct-write path consistent with `appendRole` —
          // fold the appended entry into the runtime state immediately, so
          // the in-memory branch and the direct write converge here instead
          // of waiting for the next reconcile / EntryRenderer pass.
          runtime.applyCommittedEntry(ctx.sessionManager.getBranch().at(-1));
          if (lateInputReport) {
            ctx.ui.notify(LATE_INPUT_UI_NOTICE, "warning");
            // R-2 de-dup: the late-input warning just reported every input
            // that arrived during the final review — drop those records from
            // the notice queue so `agent_settled`'s rule 6a notice does not
            // report the same messages a second time. Earlier undelivered
            // inputs still go through the merged rule 6a notice.
            runtime.undeliveredRunInputs = runtime.undeliveredRunInputs.filter(
              (record) => record.duringFinalReview !== true,
            );
          }
          return { entries: [], continue: false };
        }
        return {
          entries: [{ type: "custom", customType: ENTRY_ROLE, data: doneEntry }],
          continue: false,
        };
      }

      if (state.plan === null && state.activeCard !== null && state.activeCard.kind === "phase") {
        const seal: PhaseSealEntryData = {
          v: 1,
          openEntryId: state.activeCard.entryId,
          card: buildClosedCardSnapshot(state.activeCard.card),
          phase: state.phase,
          closedAt: Date.now(),
        };
        runtime.stageBoundaryTransition({
          role: "planner",
          reason: state.reason,
          plan: null,
          notes: null,
        });
        return {
          entries: [{ type: "custom", customType: ENTRY_PHASE_SEAL, data: seal }],
          continue: false,
        };
      }

      return undefined;
    } finally {
      // Rule 5 (A-3 fallback): this segment's start processing is over, so
      // the next segment — continued by the host WITHOUT
      // `before_agent_start` — must be compensated even when no per-segment
      // `agent_end` fires (stable pi). Cleared after the outcome ran.
      runtime.runStarted = false;
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    reconcile(ctx);
    runtime.isRunning = false;
    // Design §2 / §3.1 rule 6 (v4): the chain ends here and any still
    // undelivered busy-time inputs are handled below (rule 6a) — the
    // orchestrator never carries them into a later run (review F-4). This
    // handler must not call resetRunTracking(): the `toolRendererEngaged`
    // observation survives until the session lifecycle events.
    runtime.chainActive = false;
    runtime.runStarted = false;
    runtime.userTurnInRun = false;
    runtime.finalReview = false;
    lateInputDuringFinalReview = false;
    runtime.chainContinues = 0;
    // Plain chain-end reset (rule 6b's real zeroing happens at the settle
    // edge in `agent_before_settle`): the counter must not survive into the
    // next chain, whose counter starts at 0 anyway. The notice queue below
    // deliberately survives until after the rule 6a notice fired.
    runtime.queuedInputsInChain = 0;
    // C-05d rule 6a (v4.1, A-2 measured false): busy-time inputs that never
    // entered a request context were silently dropped by the host — they are
    // neither in any request nor on disk. Tell the user once, with the
    // original texts, then drop them. No new run, no re-injection, no
    // sendMessage (the user must resend themselves; option (b)'s risks are
    // in the design §3.1 rationale). Multiple inputs merge into ONE notice,
    // each original folded and truncated.
    if (runtime.undeliveredRunInputs.length > 0) {
      const quoted = runtime.undeliveredRunInputs
        .map((record) => `- ${foldInputText(record.text)}`)
        .join("\n");
      ctx.ui.notify(
        `${NOTICES.undeliveredInputs(runtime.undeliveredRunInputs.length)}\n${quoted}`,
        "warning",
      );
    }
    runtime.undeliveredRunInputs = [];
    runtime.cleanupTimers();
    // P1-8: an aborted run must not leave a stale stream preview on the card.
    runtime.clearStreamPreview();
    runtime.requestRender();

    // P0-4 absolute fallback: abort/error may skip turn_end entirely.
    if (runtime.pendingOff) {
      runtime.pendingOff = false;
      runtime.finalReview = false;
      // WP-13b (M8): unified off landing — clear every session-scoped field.
      runtime.resetSessionScopedState();
      const state = runtime.getState();
      if (state.role !== null) {
        appendRole(
          ctx,
          roleData(null, "off", {
            plan: null,
            notes: null,
            reviewRound: state.reviewRound,
            prev: state.role,
            selection: state.selection,
            phase: state.phase,
            phaseSteps: state.turnSteps,
          }),
        );
      }
      runtime.setHiddenThinkingActive(ctx.ui, false);
      await callbacks.switchToPhysicalFallback(ctx);
    }

    const state = runtime.getState();
    // WP-14a (behavior 1): Stop recovery. An abort no longer writes a
    // `done(aborted)` entry here — it stages a resume marker that the next
    // run consumes:
    //   - planner review with a plan → `planner-review`: the entry is written
    //     by the user turn that follows (behavior 2), or the marker becomes a
    //     pending resume for a non-user-driven run (behavior 3); the review
    //     round and the task ledger stay untouched.
    //   - executor mid-run → `executor`: the aborted Executor keeps the fold
    //     in place (unchanged behavior); the marker only records the resume
    //     intent.
    // An off landing above already cleared the marker via
    // `resetSessionScopedState()`.
    if (event.aborted && !runtime.pendingOff) {
      if (state.role === "planner" && state.plan !== null && state.reason !== "done") {
        runtime.pendingAbortResume = { kind: "planner-review" };
      } else if (state.role === "executor") {
        runtime.pendingAbortResume = { kind: "executor" };
      }
    }
  });

  // P1-10: `agent_end` fires even when `_prepareRun()` throws after
  // `before_agent_start` (in which case `agent_settled` never fires). This is
  // the safety net that stops the running flag, spinner timer and preview.
  pi.on("agent_end", () => {
    runtime.isRunning = false;
    runtime.runStarted = false;
    // F-3 (v4): a segment that never reached `agent_start` means `_prepareRun`
    // threw after `before_agent_start` and no `agent_settled` will follow —
    // close the chain here so a stale input marker cannot leak into the next
    // input and the budget counters cannot carry a dead chain's charge.
    if (!runtime.segmentAnnounced) {
      runtime.chainActive = false;
      runtime.undeliveredRunInputs = [];
      runtime.chainContinues = 0;
      runtime.queuedInputsInChain = 0;
      // R-3: no `agent_settled` follows a prepare failure, so the run-level
      // flags it would clear must be reset here too — a stale `userTurnInRun`
      // or `finalReview` would leak into the next run's Stop recovery and
      // budget decisions.
      runtime.userTurnInRun = false;
      runtime.finalReview = false;
      lateInputDuringFinalReview = false;
      // S-1: no `agent_settled` follows a prepare failure, so the ledger of
      // a run whose chain just died would otherwise outlive its plan.
      runtime.taskRun = null;
    }
    runtime.segmentAnnounced = false;
    runtime.stepRole = null;
    runtime.cleanupTimers();
    runtime.clearStreamPreview();
    runtime.requestRender();
  });

  // `session_before_compact` is intentionally NOT registered: Pi 1.5.2's
  // public result type only allows { cancel?, compaction? }, never custom
  // instructions. Compaction stays on the default `direct` -> Planner route.
  // `entry_appended` is intentionally NOT subscribed (P0-2): not a public
  // ExtensionEvent.
}
