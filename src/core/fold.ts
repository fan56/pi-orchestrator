/**
 * Pure single-branch orchestrator folder (architecture §3.2, WP-03).
 *
 * Zero Pi / TUI / Node runtime dependencies: all input entry shapes are
 * structural, all guards come from `schema.ts`, and the whole branch is folded
 * in one O(N) pass. Incremental helpers are exported so `session-runtime.ts`
 * (WP-07) can reuse exactly the same state machine instead of forking one.
 *
 * No module-level mutable state, no `enum`, no parameter properties.
 */

import {
  CLOSED_CARD_REPLY_PREVIEW_CAP,
  CLOSED_CARD_REPLY_PREVIEW_MAX_CHARS,
  ENTRY_PHASE_SEAL,
  ENTRY_ROLE,
  HISTORY_CAP,
  PHASE_REPLIES_CAP,
  REPLY_MAX_CHARS,
  TOOL_CONTENT_MAX_CHARS,
} from "./types.ts";
import {
  isPhaseSealEntry,
  isRoleEntry,
  parsePhaseSealEntryData,
  parseRoleEntryData,
} from "./schema.ts";
import { assistantBodyText, decideBodyExempt, MuteExemptStore } from "./text-muting.ts";
import type {
  CustomEntryLike,
  OrchestratorBannerEntry,
  OrchestratorCardEntry,
  OrchestratorFoldOutput as OrchestratorFoldOutputBase,
  OrchestratorPhaseCardEntry,
  OrchestratorState,
  PhaseAskBatch,
  PhaseAskItem,
  PhaseCardSnapshot,
  PhaseReply,
  PhaseSealEntryData,
  PhaseTodoItem,
  PhaseToolCall,
  RoleActivity,
  RoleEntryData,
  RoleReason,
  RoleSelection,
  RoleTransition,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Public output / structural entry shapes
// ---------------------------------------------------------------------------

/** Fold output. `mutedToolNames` complements the base output for ToolRenderer gating. */
export interface OrchestratorFoldOutput extends OrchestratorFoldOutputBase {
  readonly mutedToolNames: Set<string>;
  /** Exact assistant bodies exempt from native-body muting (ADR-0005). */
  readonly muteExemptTexts: MuteExemptStore;
}

/** Structural shape of a `toolResult` message (Pi compatible, no runtime import). */
export interface ToolResultLike {
  readonly toolCallId?: unknown;
  readonly toolName?: unknown;
  readonly content?: unknown;
  readonly isError?: unknown;
  readonly details?: unknown;
  readonly structuredContent?: unknown;
}

/** Mutable counterpart used inside the fold; assignable to `OrchestratorState`. */
export type MutableOrchestratorState = { -readonly [K in keyof OrchestratorState]: OrchestratorState[K] };
type MutablePhaseCard = { -readonly [K in keyof PhaseCardSnapshot]: PhaseCardSnapshot[K] };

/** Shared mutable workspace threaded through all incremental apply helpers. */
export interface FoldWorkspace {
  state: MutableOrchestratorState;
  readonly cardsByEntryId: Map<string, OrchestratorCardEntry>;
  readonly mutedToolCallIds: Set<string>;
  readonly mutedToolNames: Set<string>;
  /** Call ids of `bash` / `powershell` calls in the current executor step. */
  readonly shellCallIds: Set<string>;
  /** Exact assistant bodies exempt from native-body muting (ADR-0005). */
  readonly muteExemptTexts: MuteExemptStore;
  openPhase: OrchestratorPhaseCardEntry | null;
  /** Timestamp of the entry currently being folded. */
  time: number;
}

// ---------------------------------------------------------------------------
// Constants (no mutable module state)
// ---------------------------------------------------------------------------

/** P0-3: these reasons force executorSteps and consecutiveFailures to zero. */
const FORCE_RESET_REASONS: readonly RoleReason[] = [
  "handoff",
  "user",
  "activate",
  "off",
  "model-changed",
];
/** Reasons that restart per-turn activity / turnSteps (architecture §3.2). */
const ACTIVITY_RESET_REASONS: readonly RoleReason[] = ["user", "activate", "off"];

/**
 * P1-6: cancellation / interruption exemption — priority 1 of
 * `isExecutorFailure`. Only a WHOLE anchored line (or a structured marker)
 * counts; a failing test log containing `abort.test.ts` must stay a failure.
 */
const CANCEL_TEXT = /^\s*(?:Command aborted|Operation aborted|ASK_CANCELLED)\s*$/im;
/** Last-match-wins exit code markers emitted by bash / powershell wrappers. */
const EXIT_CODE_TEXT =
  /(?:Command exited with code\s+(-?\d+)|\[(?:exit code|Command finished with exit code):?\s*(-?\d+)\])/g;

// ---------------------------------------------------------------------------
// Low-level safe readers (hostile JSON must never throw)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function read(obj: Record<string, unknown>, key: string): unknown {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function parseTimestampValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * P0-2: real Pi `SessionManager` entries carry ISO-string timestamps. Accept
 * numeric epoch ms and ISO strings at either the entry or the message level,
 * and return 0 for anything else so downstream duration math stays finite.
 */
export function parseEntryTimestamp(entry: unknown): number {
  if (!isRecord(entry)) return 0;
  const parsed = parseTimestampValue(read(entry, "timestamp"));
  if (parsed !== null) return parsed;
  if (read(entry, "type") === "message") {
    const message = read(entry, "message");
    if (isRecord(message)) {
      const fromMessage = parseTimestampValue(read(message, "timestamp"));
      if (fromMessage !== null) return fromMessage;
    }
  }
  return 0;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function capSingleLine(raw: unknown, limit = TOOL_CONTENT_MAX_CHARS): string {
  if (typeof raw !== "string") return "";
  const oneLine = raw.replace(/\s+/g, " ").trim();
  if (oneLine.length <= limit) return oneLine;
  return `${oneLine.slice(0, limit - 1)}…`;
}

function capReplyText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= REPLY_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, REPLY_MAX_CHARS - 1)}…`;
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (isRecord(block) && read(block, "type") === "text") {
      const value = read(block, "text");
      text += `${typeof value === "string" ? value : ""}\n`;
    }
  }
  return text;
}

/** Text used for the cancel/exit-code checks: content plus error/reason details. */
function failureText(result: ToolResultLike): string {
  const parts: string[] = [resultText(read(result as Record<string, unknown>, "content"))];
  const details = asRecord(result.details);
  if (details !== null) {
    for (const key of ["error", "reason", "message", "name"]) {
      const value = read(details, key);
      if (typeof value === "string") parts.push(value);
    }
  }
  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// P1-3: executor failure classification
// ---------------------------------------------------------------------------

/**
 * Unified failure priority (architecture §4.3 rule 2):
 *   1. cancellation / interruption exemption -> false
 *   2. `isError === true` -> true
 *   3. bash / powershell with isError !== true: nonzero `structuredContent.exit_code`,
 *      else the LAST matched exit-code marker in the text being nonzero.
 */
export function isExecutorFailure(toolName: string, result: ToolResultLike | null | undefined): boolean {
  if (result === null || result === undefined) return false;
  const details = asRecord(result.details);
  if (details !== null) {
    if (read(details, "cancelled") === true || read(details, "aborted") === true) return false;
    if (read(details, "errorCode") === "ASK_CANCELLED") return false;
  }
  if (read(result as Record<string, unknown>, "errorCode") === "ASK_CANCELLED") return false;
  const text = failureText(result);
  if (CANCEL_TEXT.test(text)) return false;
  if (result.isError === true) return true;
  if (toolName !== "bash" && toolName !== "powershell") return false;

  const structured = asRecord(result.structuredContent);
  if (structured !== null) {
    const exitCode = read(structured, "exit_code");
    if (typeof exitCode === "number" && Number.isFinite(exitCode) && exitCode !== 0) return true;
  }
  const matches = [...text.matchAll(EXIT_CODE_TEXT)];
  const last = matches.at(-1);
  if (last !== undefined) {
    const raw = last[1] ?? last[2];
    const code = Number(raw);
    if (Number.isFinite(code) && code !== 0) return true;
  }
  return false;
}

/** Fold-facing variant: derive the tool name from a Pi `toolResult` message. */
export function isToolResultMessageFailure(message: unknown): boolean {
  const record = asRecord(message);
  if (record === null) return false;
  const name = read(record, "toolName");
  return isExecutorFailure(typeof name === "string" ? name : "", record as ToolResultLike);
}

// ---------------------------------------------------------------------------
// Activity / todo / ask helpers (ported from the reference projection)
// ---------------------------------------------------------------------------

export function emptyActivity(): RoleActivity {
  return { toolCalls: 0, toolFailures: 0, reasoningBlocks: 0, byTool: {} };
}

function addToolCall(activity: RoleActivity, name: string): RoleActivity {
  const key = name === "" ? "unknown" : name;
  return {
    ...activity,
    toolCalls: activity.toolCalls + 1,
    byTool: { ...activity.byTool, [key]: (activity.byTool[key] ?? 0) + 1 },
  };
}

function bumpFailure(activity: RoleActivity): RoleActivity {
  return { ...activity, toolFailures: activity.toolFailures + 1 };
}

function bumpReasoning(activity: RoleActivity, blocks: number): RoleActivity {
  return { ...activity, reasoningBlocks: activity.reasoningBlocks + blocks };
}

function activateFirstPendingTodo(todos: readonly PhaseTodoItem[]): PhaseTodoItem[] {
  if (todos.length === 0 || !todos.every((item) => item.status === "pending")) return [...todos];
  return todos.map((item, index) => (index === 0 ? { ...item, status: "in_progress" as const } : item));
}

/** Parse numbered `## Steps` items out of a plan markdown document. */
export function planTodosOf(plan: unknown): PhaseTodoItem[] {
  if (typeof plan !== "string" || plan === "") return [];
  const out: PhaseTodoItem[] = [];
  let inSteps = false;
  let fenced = false;
  for (const line of plan.split("\n")) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (/^#{2,3}\s+(?:steps\b|.*步骤)/i.test(line)) {
      inSteps = true;
      continue;
    }
    if (inSteps && /^#{2,3}\s/.test(line)) {
      inSteps = false;
      continue;
    }
    if (!inSteps) continue;
    const match = /^(\d+)[.)]\s+(.+)$/.exec(line);
    if (match !== null) {
      out.push({ no: Number.parseInt(match[1], 10), text: match[2].trim(), status: "pending" });
    }
  }
  return out;
}

function parseTodoItems(raw: unknown): PhaseTodoItem[] | null {
  if (!Array.isArray(raw)) return null;
  const out: PhaseTodoItem[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return null;
    const content = read(item, "content");
    const status = read(item, "status");
    // P1-7: a cancelled todo is legal input; skip only that item instead of
    // dropping the entire table.
    if (status === "cancelled") continue;
    if (typeof content !== "string") return null;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") return null;
    out.push({ no: out.length + 1, text: content, status });
  }
  return out;
}

function parseAskQuestions(args: Record<string, unknown> | null): PhaseAskItem[] | null {
  if (args === null) return null;
  const questions = read(args, "questions");
  if (!Array.isArray(questions) || questions.length === 0) return null;
  const items: PhaseAskItem[] = [];
  for (const [index, question] of questions.entries()) {
    if (!isRecord(question)) continue;
    const rawId = read(question, "id");
    // P0-5: the runtime generates 1-based ids and omits `id` from its schema;
    // fall back to the same value so answers can still be backfilled.
    const id = typeof rawId === "string" && rawId !== "" ? rawId : String(index + 1);
    const text = read(question, "question");
    if (typeof text !== "string") continue;
    items.push({ id, question: text, answer: null, status: "pending" });
  }
  return items.length > 0 ? items : null;
}

function answerMapOf(raw: unknown): Map<string, string> | null {
  if (!Array.isArray(raw)) return null;
  const map = new Map<string, string>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = read(entry, "id");
    if (typeof id !== "string") continue;
    const custom = read(entry, "custom");
    const customText = typeof custom === "string" && custom.trim() !== "" ? custom.trim() : "";
    const selected = read(entry, "selected");
    const selectedList = Array.isArray(selected)
      ? selected.filter((value): value is string => typeof value === "string" && value.trim() !== "")
      : [];
    map.set(id, customText !== "" ? customText : selectedList.join(", "));
  }
  return map;
}

function applyAnswersToBatch(batch: PhaseAskBatch, answers: Map<string, string>): PhaseAskBatch {
  return {
    ...batch,
    items: batch.items.map((item) => {
      const value = answers.get(item.id);
      if (value === undefined) return item;
      return {
        ...item,
        answer: value === "" ? null : value,
        status: value === "" ? ("cancelled" as const) : ("answered" as const),
      };
    }),
  };
}

/** Compact single-line summary of one tool call's arguments. */
export function summarizeToolCall(name: string, argsRaw: unknown): string {
  const args = parseJsonObject(argsRaw);
  if (args === null) return capSingleLine(argsRaw);
  const str = (key: string): string | undefined => {
    const value = read(args, key);
    return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  };
  if (name === "ask_user_question") {
    const questions = read(args, "questions");
    if (Array.isArray(questions)) {
      const first = questions[0];
      const question = isRecord(first) ? read(first, "question") : undefined;
      const label = typeof question === "string" ? question : "";
      return capSingleLine(
        `${questions.length} ${questions.length === 1 ? "question" : "questions"}${label === "" ? "" : `: ${label}`}`,
      );
    }
  }
  if (name === "todo_write") {
    const todos = read(args, "todos");
    if (Array.isArray(todos)) {
      const active = todos.find(
        (todo) => isRecord(todo) && read(todo, "status") === "in_progress",
      );
      const content = isRecord(active) ? read(active, "content") : undefined;
      const label = typeof content === "string" ? content : "";
      return capSingleLine(`${todos.length} todos${label === "" ? "" : ` · ${label}`}`);
    }
  }
  if (name === "orchestrator_handoff") {
    const plan = str("plan") ?? "";
    const heading = plan.split("\n").find((line) => /^#\s+\S/.test(line)) ?? plan;
    const notes = str("notes");
    return capSingleLine(notes === undefined ? heading : `${heading} (${notes})`);
  }
  for (const key of ["command", "CommandLine", "file_path", "Path", "path", "pattern", "query", "url", "subcommands", "name"]) {
    const value = str(key);
    if (value !== undefined) return capSingleLine(value);
  }
  // P2-4: `git_inspect` uses `args`, other tools use `argv`; both are previews
  // of the raw command and must render identically.
  for (const key of ["argv", "args"]) {
    const values = read(args, key);
    if (Array.isArray(values) && values.every((value) => typeof value === "string")) {
      return capSingleLine(values.join(" "));
    }
  }
  for (const value of Object.values(args)) {
    if (typeof value === "string" && value.trim() !== "") return capSingleLine(value);
  }
  return capSingleLine(argsRaw);
}

function modelLabelOf(selection: RoleSelection | null): string {
  if (selection === null) return "";
  const effort = selection.effort ?? "";
  return effort === "" ? selection.model : `${selection.model} · ${effort}`;
}

// ---------------------------------------------------------------------------
// Card snapshot helpers (P2-3: slim on disk, rebuilt in memory)
// ---------------------------------------------------------------------------

function mutableCard(card: PhaseCardSnapshot): MutablePhaseCard {
  return card as MutablePhaseCard;
}

function bumpCardRevision(entry: OrchestratorPhaseCardEntry): void {
  const next = entry.card.cardRevision + 1;
  entry.card = { ...entry.card, cardRevision: next };
  entry.cardRevision = entry.cardRevision + 1;
}

/** Persistable snapshot: at most one short reply preview, no large body. */
export function buildClosedCardSnapshot(
  card: PhaseCardSnapshot | OrchestratorPhaseCardEntry,
): PhaseCardSnapshot {
  const snapshot = "kind" in card ? card.card : card;
  const replies: PhaseReply[] = snapshot.replies
    .slice(0, CLOSED_CARD_REPLY_PREVIEW_CAP)
    .map((reply) => ({
      entryId: reply.entryId,
      text:
        reply.text.length > CLOSED_CARD_REPLY_PREVIEW_MAX_CHARS
          ? `${reply.text.slice(0, CLOSED_CARD_REPLY_PREVIEW_MAX_CHARS - 1)}…`
          : reply.text,
    }));
  return { ...snapshot, replies };
}

/**
 * Merge a persisted (slim) `closedCard` into a live card while keeping the
 * replies rebuilt from same-branch `assistant` messages (P2-3 single source).
 */
function mergeClosedCard(
  live: PhaseCardSnapshot,
  persisted: PhaseCardSnapshot | undefined,
): PhaseCardSnapshot {
  if (persisted === undefined) return live;
  const replies = live.replies.length > 0 ? live.replies : persisted.replies;
  return {
    ...persisted,
    openEntryId: persisted.openEntryId === "" ? live.openEntryId : persisted.openEntryId,
    replies,
    cardRevision: live.cardRevision,
  };
}

function findPhaseCard(ws: FoldWorkspace, openEntryId: string): OrchestratorPhaseCardEntry | null {
  for (const card of ws.cardsByEntryId.values()) {
    if (card.kind === "phase" && card.card.openEntryId === openEntryId) return card;
  }
  return null;
}

function closePhaseCard(
  ws: FoldWorkspace,
  target: OrchestratorPhaseCardEntry,
  info: {
    readonly reason: OrchestratorReasonValue;
    readonly closeTime: number;
    readonly closedCard?: PhaseCardSnapshot;
    readonly phase?: RoleActivity;
    readonly phaseSteps?: number;
  },
): void {
  target.card = mergeClosedCard(target.card, info.closedCard);
  target.closed = true;
  target.closeTime = info.closeTime;
  target.closedReason = info.reason;
  if (info.phase !== undefined) target.phase = info.phase;
  if (info.phaseSteps !== undefined) target.phaseSteps = info.phaseSteps;
  target.streamPreview = undefined;
  bumpCardRevision(target);
  if (ws.openPhase === target) ws.openPhase = null;
  if (ws.state.activeCard === target) ws.state.activeCard = null;
}

type OrchestratorReasonValue = RoleEntryData["reason"];

// ---------------------------------------------------------------------------
// Incremental apply helpers (reused by WP-07 session-runtime.ts)
// ---------------------------------------------------------------------------

export function createInitialState(): MutableOrchestratorState {
  return {
    role: null,
    reason: "off",
    plan: null,
    planTruncated: false,
    notes: null,
    reviewRound: 0,
    prev: null,
    selection: null,
    phase: emptyActivity(),
    activity: emptyActivity(),
    sessionActivity: emptyActivity(),
    consecutiveFailures: 0,
    executorSteps: 0,
    turnSteps: 0,
    sessionSteps: 0,
    phaseTransitions: 0,
    history: [],
    turnStartedAt: null,
    shellCallIds: [],
    lastStepText: "",
    activeCard: null,
    sessionTodos: [],
    running: false,
  };
}

export function createFoldWorkspace(): FoldWorkspace {
  return {
    state: createInitialState(),
    cardsByEntryId: new Map<string, OrchestratorCardEntry>(),
    mutedToolCallIds: new Set<string>(),
    mutedToolNames: new Set<string>(),
    shellCallIds: new Set<string>(),
    muteExemptTexts: new MuteExemptStore(),
    openPhase: null,
    time: 0,
  };
}

/**
 * Apply one validated `orchestrator:role` entry (whole-value replace).
 * Invalid payloads are rejected by `parseRoleEntryData` before reaching here.
 */
export function applyRoleEntryToFold(
  ws: FoldWorkspace,
  entryId: string,
  record: RoleEntryData,
  time?: number,
): void {
  const at = time ?? ws.time;
  ws.time = at;

  // 1. Close the phase frozen by this record. `replies` rebuilt from assistant
  //    messages survive the merge even when the persisted card omits them.
  const targetId = record.closedCard?.openEntryId;
  const target =
    (targetId !== undefined ? findPhaseCard(ws, targetId) : null) ?? ws.openPhase;
  if (target !== null) {
    closePhaseCard(ws, target, {
      reason: record.reason,
      closeTime: at,
      ...(record.closedCard !== undefined ? { closedCard: record.closedCard } : {}),
      ...(record.phase !== undefined ? { phase: record.phase } : {}),
      ...(record.phaseSteps !== undefined ? { phaseSteps: record.phaseSteps } : {}),
    });
  }

  // 2. Counters / timeline. `phaseTransitions` is the CONTEXT.md spelling of
  //    the old `switches` field (P2-4).
  const activating = record.role !== null && (record.reason === "activate" || record.prev === null);
  const switched = record.prev !== null && record.role !== null && record.prev !== record.role;
  const phaseTransitions = activating
    ? 0
    : ws.state.phaseTransitions + (switched ? 1 : 0);
  const history: RoleTransition[] = [
    ...(activating ? [] : ws.state.history),
    { role: record.role, reason: record.reason, at, entryId },
  ].slice(-HISTORY_CAP);
  const resetActivity = ACTIVITY_RESET_REASONS.includes(record.reason);
  const forceReset = FORCE_RESET_REASONS.includes(record.reason);
  const sessionTodos =
    record.plan === null
      ? []
      : record.role === "executor" &&
          (ws.state.sessionTodos.length === 0 || record.plan !== ws.state.plan)
        ? planTodosOf(record.plan)
        : ws.state.sessionTodos;
  const running = record.reason === "done" || record.reason === "off" ? false : ws.state.running;
  const turnStartedAt = resetActivity ? at : ws.state.turnStartedAt;

  // 3. Open a new phase card / completion banner.
  let activeCard: OrchestratorPhaseCardEntry | null = null;
  if (record.role !== null && record.reason !== "done") {
    const card: PhaseCardSnapshot = {
      openEntryId: entryId,
      role: record.role,
      startedAt: at,
      latestTool: null,
      asks: [],
      todos: record.role === "executor" ? planTodosOf(record.plan) : [],
      replies: [],
      cardRevision: 0,
    };
    activeCard = {
      kind: "phase",
      entryId,
      time: at,
      closeTime: null,
      role: record.role,
      prev: record.prev ?? "off",
      reason: record.reason,
      reviewRound: record.reviewRound,
      plan: record.plan ?? "",
      modelLabel: modelLabelOf(record.selection),
      closed: false,
      closedReason: "",
      card,
      phase: null,
      phaseSteps: null,
      cardRevision: 0,
    };
    ws.cardsByEntryId.set(entryId, activeCard);
    ws.openPhase = activeCard;
  } else {
    ws.openPhase = null;
  }

  if (record.reason === "done") {
    const banner: OrchestratorBannerEntry = {
      kind: "banner",
      entryId,
      time: at,
      reason: "done",
      aborted: record.aborted === true,
      reviewRound: record.reviewRound,
      modelLabel: modelLabelOf(record.selection),
      durationMs: record.durationMs ?? null,
      summary: record.summary ?? "",
      phase: record.phase ?? null,
      phaseSteps: record.phaseSteps ?? null,
    };
    ws.cardsByEntryId.set(entryId, banner);
  }

  // 4. Whole-value replace of the orchestration state.
  ws.shellCallIds.clear();
  ws.state = {
    ...ws.state,
    role: record.role,
    reason: record.reason,
    plan: record.plan,
    planTruncated: record.planTruncated === true,
    notes: record.notes,
    reviewRound: record.reviewRound,
    prev: record.prev,
    selection: record.selection,
    phase: emptyActivity(),
    activity: resetActivity ? emptyActivity() : ws.state.activity,
    consecutiveFailures: forceReset ? 0 : ws.state.consecutiveFailures,
    executorSteps: forceReset ? 0 : ws.state.executorSteps,
    turnSteps: resetActivity ? 0 : ws.state.turnSteps,
    sessionSteps: ws.state.sessionSteps,
    phaseTransitions,
    history,
    turnStartedAt,
    lastStepText: "",
    activeCard,
    sessionTodos,
    running,
  };
}

/** Apply a validated `orchestrator:phase-seal` entry (direct-answer close). */
export function applyPhaseSealToFold(
  ws: FoldWorkspace,
  seal: PhaseSealEntryData,
  time?: number,
): void {
  const at = time ?? ws.time;
  ws.time = at;
  const target =
    ws.openPhase !== null && ws.openPhase.card.openEntryId === seal.openEntryId
      ? ws.openPhase
      : findPhaseCard(ws, seal.openEntryId);
  if (target === null) {
    if (ws.state.activeCard !== null && ws.state.activeCard.card.openEntryId === seal.openEntryId) {
      ws.state = { ...ws.state, activeCard: null };
    }
    return;
  }
  const replies = target.card.replies.length > 0 ? target.card.replies : seal.card.replies;
  target.card = { ...seal.card, replies, cardRevision: target.card.cardRevision };
  target.closed = true;
  target.closeTime = at;
  target.closedReason = "direct";
  target.phase = seal.phase;
  target.streamPreview = undefined;
  bumpCardRevision(target);
  if (ws.openPhase === target) ws.openPhase = null;
  if (ws.state.activeCard === target) ws.state = { ...ws.state, activeCard: null };
}

/**
 * Apply one assistant message entry. Collects every `toolCall` id/name while
 * active (P2 muted ids), folds replies into the open phase (P2-3) and counts
 * only valid executor steps (weak point 2).
 */
export function applyAssistantMessageToFold(
  ws: FoldWorkspace,
  entryId: string,
  message: Record<string, unknown>,
  time?: number,
): void {
  if (time !== undefined) ws.time = time;
  if (ws.state.role === null) return;

  const content = read(message, "content");
  const blocks: readonly unknown[] = Array.isArray(content) ? content : [];
  const stopReason = read(message, "stopReason");
  const validStep = stopReason !== "error" && stopReason !== "aborted";

  // One executor LLM response == one step; shell ids are step-scoped.
  if (ws.state.role === "executor" && validStep) ws.shellCallIds.clear();

  const texts: string[] = [];
  let reasoning = 0;
  let cardChanged = false;
  const original = ws.openPhase?.card;
  const card: MutablePhaseCard | null = original === undefined ? null : { ...original };

  // ADR-0005: dispatch the native-body mute verdict for this finalized
  // assistant message and keep the exact-text exemption store authoritative.
  // Runs on BOTH paths that fold an assistant message — the live
  // `applyCommittedEntry` (message_end, before the host re-renders the final
  // component) and the full `foldOrchestratorBranch` rebuild (session_start /
  // resume / compact / tree) — so the store is identical everywhere.
  const body = assistantBodyText(message);
  if (body !== "") {
    if (decideBodyExempt(stopReason, ws.state.role, ws.state.plan)) {
      ws.muteExemptTexts.exempt(body);
    } else {
      ws.muteExemptTexts.mute(body);
    }
  }

  for (const block of blocks) {
    if (!isRecord(block)) continue;
    const type = read(block, "type");
    if (type === "thinking" || type === "reasoning") {
      reasoning += 1;
      continue;
    }
    if (type === "text") {
      const value = read(block, "text");
      if (typeof value === "string" && value.trim() !== "") texts.push(value.trim());
      continue;
    }
    if (type !== "toolCall") continue;

    const idValue = read(block, "id") ?? read(block, "callId");
    const callId = typeof idValue === "string" ? idValue : String(idValue ?? "");
    const nameValue = read(block, "name");
    const name = typeof nameValue === "string" ? nameValue : "";
    const argsRaw = read(block, "arguments");
    const args = parseJsonObject(argsRaw);

    // Mute EVERY assistant tool call made while orchestration is active.
    if (callId !== "") ws.mutedToolCallIds.add(callId);
    if (name !== "") ws.mutedToolNames.add(name);
    ws.state = {
      ...ws.state,
      activity: addToolCall(ws.state.activity, name),
      sessionActivity: addToolCall(ws.state.sessionActivity, name),
      phase: addToolCall(ws.state.phase, name),
    };
    if (name === "bash" || name === "powershell") ws.shellCallIds.add(callId);

    if (card !== null && ws.openPhase !== null) {
      card.latestTool = {
        callId,
        name,
        content: summarizeToolCall(name, argsRaw),
        status: "running",
      } satisfies PhaseToolCall;
      cardChanged = true;
      if (name === "todo_write") {
        const todos = args === null ? null : parseTodoItems(read(args, "todos"));
        if (todos !== null) {
          ws.state = { ...ws.state, sessionTodos: todos };
          if (ws.state.role === "executor") card.todos = todos;
          cardChanged = true;
        }
      }
      if (name === "ask_user_question" && !card.asks.some((batch) => batch.callId === callId)) {
        const items = parseAskQuestions(args);
        if (items !== null) {
          card.asks = [...card.asks, { callId, items }];
          cardChanged = true;
        }
      }
    }
  }

  const joined = texts.join("\n\n");
  if (joined !== "" && card !== null && !card.replies.some((reply) => reply.entryId === entryId)) {
    card.replies = [...card.replies, { entryId, text: capReplyText(joined) }].slice(-PHASE_REPLIES_CAP);
    cardChanged = true;
  }
  if (joined !== "" && ws.state.role === "planner") {
    ws.state = { ...ws.state, lastStepText: joined };
  }
  if (reasoning > 0) {
    ws.state = {
      ...ws.state,
      activity: bumpReasoning(ws.state.activity, reasoning),
      sessionActivity: bumpReasoning(ws.state.sessionActivity, reasoning),
      phase: bumpReasoning(ws.state.phase, reasoning),
    };
  }

  // Weak point 2: never count `error` / `aborted` assistant responses.
  if (validStep) {
    ws.state = {
      ...ws.state,
      sessionSteps: ws.state.sessionSteps + 1,
      ...(ws.state.role === "executor"
        ? { executorSteps: ws.state.executorSteps + 1, turnSteps: ws.state.turnSteps + 1 }
        : {}),
    };
    const nextSessionTodos = activateFirstPendingTodo(ws.state.sessionTodos);
    if (card !== null) {
      const nextCardTodos = activateFirstPendingTodo(card.todos);
      if (nextCardTodos !== card.todos) {
        card.todos = nextCardTodos;
        cardChanged = true;
      }
    }
    if (nextSessionTodos !== ws.state.sessionTodos) {
      ws.state = { ...ws.state, sessionTodos: nextSessionTodos };
    }
  }

  if (card !== null && ws.openPhase !== null) {
    if (cardChanged) {
      ws.openPhase.card = card;
      bumpCardRevision(ws.openPhase);
    }
  }
}

/** Apply one `toolResult` message entry. */
export function applyToolResultToFold(ws: FoldWorkspace, message: ToolResultLike): void {
  const idValue = read(message as Record<string, unknown>, "toolCallId") ??
    read(message as Record<string, unknown>, "callId");
  const callId = typeof idValue === "string" ? idValue : String(idValue ?? "");
  const nameValue = read(message as Record<string, unknown>, "toolName");
  const name = typeof nameValue === "string" ? nameValue : "";
  const active = ws.state.role !== null || (callId !== "" && ws.mutedToolCallIds.has(callId));
  if (!active) return;

  if (callId !== "") ws.mutedToolCallIds.add(callId);
  if (name !== "") ws.mutedToolNames.add(name);

  // `todo_write` results can carry the authoritative todo list even when the
  // tool-call arguments were slim; fold them into session + executor card.
  if (name === "todo_write") {
    const details = asRecord(message.details);
    let todosRaw: unknown = details === null ? undefined : read(details, "todos");
    if (todosRaw === undefined) {
      const parsed = parseJsonObject(resultText(read(message as Record<string, unknown>, "content")));
      if (parsed !== null) todosRaw = read(parsed, "todos");
    }
    if (todosRaw !== undefined) applyTodoWriteToFold(ws, todosRaw);
  }

  const failed = isToolResultMessageFailure(message);
  const isErr = failed || message.isError === true;

  let cardChanged = false;
  if (ws.openPhase !== null) {
    const original = ws.openPhase.card;
    const card: MutablePhaseCard = { ...original };
    if (card.latestTool !== null && card.latestTool.callId === callId) {
      card.latestTool = { ...card.latestTool, status: isErr ? "error" : "done" };
      cardChanged = true;
    }
    const batchIndex = card.asks.findIndex((batch) => batch.callId === callId);
    if (batchIndex !== -1) {
      const batch = card.asks[batchIndex];
      const details = asRecord(message.details);
      const errorRecord = details === null ? null : asRecord(read(details, "error"));
      const errorCode = errorRecord === null ? undefined : read(errorRecord, "code");
      let nextBatch: PhaseAskBatch | null = null;
      if (
        CANCEL_TEXT.test(resultText(read(message as Record<string, unknown>, "content"))) ||
        (details !== null && read(details, "cancelled") === true) ||
        errorCode === "ASK_CANCELLED"
      ) {
        nextBatch = { ...batch, items: batch.items.map((item) => ({ ...item, status: "cancelled" as const })) };
      } else if (isErr) {
        nextBatch = { ...batch, items: batch.items.map((item) => ({ ...item, status: "error" as const })) };
      } else {
        const text = resultText(read(message as Record<string, unknown>, "content"));
        const parsed = parseJsonObject(text) ?? details;
        if (parsed !== null && read(parsed, "pending") !== true) {
          const answers = answerMapOf(read(parsed, "answers"));
          if (answers !== null) nextBatch = applyAnswersToBatch(batch, answers);
        }
      }
      if (nextBatch !== null) {
        card.asks = card.asks.map((batchItem, index) => (index === batchIndex ? nextBatch : batchItem));
        cardChanged = true;
      }
    }
    if (cardChanged) {
      ws.openPhase.card = card;
      bumpCardRevision(ws.openPhase);
    }
  }

  if (failed) {
    ws.state = {
      ...ws.state,
      activity: bumpFailure(ws.state.activity),
      sessionActivity: bumpFailure(ws.state.sessionActivity),
      phase: bumpFailure(ws.state.phase),
      consecutiveFailures:
        ws.state.role === "executor" ? ws.state.consecutiveFailures + 1 : ws.state.consecutiveFailures,
    };
  } else if (ws.state.role === "executor" && ws.state.consecutiveFailures !== 0) {
    ws.state = { ...ws.state, consecutiveFailures: 0 };
  }
}

/** Apply a `todo_write` tool result argument payload to session/card todos. */
export function applyTodoWriteToFold(ws: FoldWorkspace, todosRaw: unknown): void {
  if (ws.state.role === null) return;
  const todos = parseTodoItems(todosRaw);
  if (todos === null) return;
  ws.state = { ...ws.state, sessionTodos: todos };
  if (ws.state.role === "executor" && ws.openPhase !== null) {
    const card: MutablePhaseCard = { ...ws.openPhase.card, todos };
    ws.openPhase.card = card;
    bumpCardRevision(ws.openPhase);
  }
}

// ---------------------------------------------------------------------------
// Full-branch fold (single O(N) pass)
// ---------------------------------------------------------------------------

/**
 * Fold `ctx.sessionManager.getBranch()` into a deterministic snapshot.
 * Unknown entry kinds (compaction, branch_summary, model_change, notices,
 * user messages, ...) are deliberately ignored: compaction must NOT reset
 * orchestration state, and the full branch keeps the whole history.
 */
export function foldOrchestratorBranch(entries: readonly unknown[]): OrchestratorFoldOutput {
  const ws = createFoldWorkspace();
  for (const entry of entries) {
    if (isRoleEntry(entry)) {
      const data = asRecord(entry.data);
      const record = data === null ? null : parseRoleEntryData(data);
      if (record !== null) applyRoleEntryToFold(ws, entry.id, record, parseEntryTimestamp(entry));
      continue;
    }
    if (isPhaseSealEntry(entry)) {
      const data = asRecord(entry.data);
      const seal = data === null ? null : parsePhaseSealEntryData(data);
      if (seal !== null) applyPhaseSealToFold(ws, seal, parseEntryTimestamp(entry));
      continue;
    }
    if (!isRecord(entry)) continue;
    const message = read(entry, "message");
    if (!isRecord(message)) continue;
    const time = parseEntryTimestamp(entry);
    ws.time = time;
    const role = read(message, "role");
    if (role === "assistant") {
      const idValue = read(entry, "id");
      applyAssistantMessageToFold(
        ws,
        typeof idValue === "string" ? idValue : String(idValue ?? ""),
        message,
        time,
      );
    } else if (role === "toolResult") {
      applyToolResultToFold(ws, message as ToolResultLike);
    }
  }
  return {
    state: ws.state as OrchestratorState,
    cardsByEntryId: ws.cardsByEntryId,
    mutedToolCallIds: ws.mutedToolCallIds,
    mutedToolNames: ws.mutedToolNames,
    muteExemptTexts: ws.muteExemptTexts,
  };
}

/** Re-exported constants used by callers that only need the fold module. */
export { ENTRY_PHASE_SEAL, ENTRY_ROLE };
