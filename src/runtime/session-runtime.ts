/**
 * Per-session orchestration runtime (WP-07).
 *
 * All state lives on the instance returned by `createSessionRuntime()` /
 * `new SessionRuntime()`. There is deliberately no module-level mutable
 * state: the Pi host re-runs the extension factory on `/new`, `/resume` and
 * `/fork` while jiti may reuse the module cache, so closure/instance state is
 * the only safe home for hydration flags, tool probes, timers and indexes.
 *
 * The fold state machine itself is reused verbatim from `src/core/fold.ts`;
 * this module only owns lifecycle flags, entry-index bookkeeping, the TUI
 * render handle and the real-time (pre-commit) projection methods.
 */

import {
  applyAssistantMessageToFold,
  applyPhaseSealToFold,
  applyRoleEntryToFold,
  applyTodoWriteToFold,
  applyToolResultToFold,
  createFoldWorkspace,
  foldOrchestratorBranch,
  parseEntryTimestamp,
  summarizeToolCall,
} from "../core/fold.ts";
import type { FoldWorkspace, MutableOrchestratorState, ToolResultLike } from "../core/fold.ts";
import type { MuteExemptStore } from "../core/text-muting.ts";
import type { DecisionSite } from "../core/decision/caller.ts";
import { isPhaseSealEntry, isRoleEntry, parsePhaseSealEntryData, parseRoleEntryData } from "../core/schema.ts";
import { resolveEffectiveConfig } from "../core/config-model.ts";
import type { EffectiveConfig } from "../core/config-model.ts";
import { REPLY_MAX_CHARS } from "../core/types.ts";
import type {
  OrchestratorCardEntry,
  OrchestratorPhaseCardEntry,
  OrchestratorReason,
  OrchestratorRole,
  OrchestratorState,
  PhaseAskBatch,
  RouteConfig,
} from "../core/types.ts";
import type { DecisionStyle } from "../core/decision-style.ts";
import { settleTaskRun, taskResultsOf } from "../core/task-ledger.ts";
import type { TaskRunState } from "../core/task-types.ts";
import { ConfigStore } from "../infra/config-store.ts";
import { writeTaskResults } from "../infra/plan-artifacts.ts";

// ---------------------------------------------------------------------------
// Public contracts
// ---------------------------------------------------------------------------

/** Minimal view of pi-tui's `TUI` needed for safe, non-throwing repaints. */
export interface RuntimeTui {
  requestRender(): void;
}

/** Minimal view of `ExtensionContext.ui` for hidden-thinking lifecycle. */
export interface HiddenThinkingUi {
  setHiddenThinkingLabel(label: string | undefined): void;
}

export interface SessionRuntimeOptions {
  /** Injected for isolated tests / alternate agent dirs. */
  readonly configStore?: ConfigStore;
  /** This extension's own `SourceInfo.path` (P1-5 ownership check). */
  readonly extensionSourcePath?: string | null;
}

/**
 * A boundary draft's logical target state, staged in memory before the
 * `entries` are returned from `turn_end` / `agent_before_settle`.
 */
export interface BoundaryTransitionDraft {
  readonly role: OrchestratorRole | null;
  readonly reason: OrchestratorReason;
  readonly plan?: string | null;
  readonly notes?: string | null;
  readonly reviewRound?: number;
}

export interface SessionCapacity {
  readonly contextWindow: number;
  readonly maxTokens: number;
}

const FORCE_RESET_REASONS: readonly OrchestratorReason[] = [
  "handoff",
  "user",
  "activate",
  "off",
  "model-changed",
];
/** Only the tail of the branch can hold a just-committed boundary draft. */
const BOUNDARY_TAIL_SCAN = 16;

// ---------------------------------------------------------------------------
// Total readers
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

function entryIdOf(entry: unknown): string {
  const record = asRecord(entry);
  if (record === null) return "";
  const id = read(record, "id");
  return typeof id === "string" ? id : "";
}

function isFoldableEntry(entry: unknown): boolean {
  if (isRoleEntry(entry) || isPhaseSealEntry(entry)) return true;
  const record = asRecord(entry);
  if (record === null || read(record, "type") !== "message") return false;
  const message = asRecord(read(record, "message"));
  if (message === null) return false;
  const role = read(message, "role");
  return role === "assistant" || role === "toolResult";
}

function matchesStaged(entry: unknown, staged: BoundaryTransitionDraft): boolean {
  if (!isRoleEntry(entry)) return false;
  const data = asRecord(read(asRecord(entry) ?? {}, "data"));
  const parsed = data === null ? null : parseRoleEntryData(data);
  if (parsed === null) return false;
  return (
    parsed.role === staged.role &&
    parsed.reason === staged.reason &&
    (staged.plan === undefined || parsed.plan === staged.plan) &&
    (staged.notes === undefined || parsed.notes === staged.notes) &&
    (staged.reviewRound === undefined || parsed.reviewRound === staged.reviewRound)
  );
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

/**
 * One busy-time user input observed inside an active run chain (design §2).
 * `at` is the observation timestamp; `source` mirrors the host's `InputSource`
 * (declared locally so this module stays free of host type imports).
 */
export interface RunInputRecord {
  readonly text: string;
  readonly source: "interactive" | "rpc" | "extension";
  readonly at: number;
  /**
   * R-2 de-dup: the input arrived while the final review was running, so the
   * budget-spent done boundary already reported it via the late-input
   * warning — the record is dropped from the notice queue there and
   * `agent_settled`'s rule 6a notice must not repeat it.
   */
  readonly duringFinalReview?: boolean;
}

/** C-05d (§2): bound of the undelivered-input queue; beyond it the oldest is dropped. */
export const MAX_UNDELIVERED_RUN_INPUTS = 5;

export class SessionRuntime {
  // Lifecycle flags (P0-1 / P0-3 / P0-2 / P1-5 / P2-5).
  hydrated = false;
  stepRole: OrchestratorRole | null = null;
  pendingActivate = false;
  pendingOff = false;
  pendingBoundarySync = false;
  internalModelSwitch = false;
  previousModel: RouteConfig | null = null;
  lastVirtualCapacity: SessionCapacity | null = null;
  /** Combo virtual-model ids currently registered (`orchestrator-<name>`). */
  registeredComboIds: Set<string> = new Set<string>();
  /**
   * Decision-layer review hint fetched fire-and-forget at the executor→review
   * boundary; consumed by the planner's review prompt on the next step and
   * cleared after reading. Absent/undefined = no hint (fail-open).
   */
  decisionReviewHint: string | null = null;
  /**
   * Decision-layer classify notice for the current user turn; stored at
   * `before_agent_start` and injected into the planner's first-pass prompt
   * (step: prompts.ts) on the next render, then cleared.
   */
  decisionClassifyNotice: string | null = null;
  /** Decision-layer goal hint for the current user turn; same lifecycle. */
  decisionGoalHint: string | null = null;
  /**
   * WP-14c / R3 relevance guard: the skill name of the `/skill:<name>` gesture
   * seen in the LAST idle `input` event. The host expands the gesture only
   * AFTER that event, so the pre-expansion text is the only proof that a
   * prompt's skill block came from a real gesture rather than hand-pasted
   * text. One-shot: consumed by the slash-direct branch, overwritten by the
   * next idle input, cleared by `resetSessionScopedState()`.
   */
  pendingSlashSkillName: string | null = null;
  /** Message ids already classified, so the host re-presenting a prompt never re-bills. */
  classifiedMessageIds: Map<string, DecisionSite> = new Map<string, DecisionSite>();
  /** Message ids already goal-checked (same dedup, goal site). */
  goalAskedMessageIds: Set<string> = new Set<string>();
  toolsProbed = false;
  ownedTools: Set<string> = new Set<string>();
  extensionSourcePath: string | null;
  isRunning = false;
  // -- Run-chain tracking (dual-host, design §2) -----------------------------
  // Instance-level only: never persisted, so a restart starts with a clean
  // slate (the host's own continuation counters are process-local too).
  /** A run chain is in progress: first `before_agent_start`/`agent_start` until `agent_settled`. */
  chainActive = false;
  /** This run segment already ran its full start handling (start path or compensation). */
  runStarted = false;
  /**
   * Busy-time user inputs inside the chain that have not reached a request
   * context yet (v4.1, C-05d §2): bounded queue, oldest dropped beyond
   * `MAX_UNDELIVERED_RUN_INPUTS`. It drives NO entry write (C-05c: busy-time
   * inputs keep the current role on both hosts) and no longer participates in
   * the budget either (rule 6b: hooks refunds `queuedInputsInChain` when an
   * input is confirmed inside a context). Its only consumer is the chain-end
   * "not processed" notice (§3.1 rule 6a). Cleared entry by entry when an
   * input appears in a request context (`inputReachedContext`), wholesale at
   * the `before_agent_start` entry, at `agent_settled` (after the notice), at
   * a prepare-failed `agent_end` (F-3), at the next idle input and on the
   * session lifecycle events.
   */
  undeliveredRunInputs: RunInputRecord[] = [];
  /**
   * F-3 (v4): whether this run segment reached `agent_start`. Set by every
   * `ensureRunStarted` call (the `agent_start` listener being the ordinary
   * one). An `agent_end` without it means `_prepareRun()` threw after
   * `before_agent_start`, so no `agent_settled` follows and the chain, a
   * leftover input marker and the chain counters are closed right there.
   */
  segmentAnnounced = false;
  /** A user-turn transition ran since the last settle (read by WP-14a Stop recovery). */
  userTurnInRun = false;
  /** Continuations the orchestrator returned within this chain (F1 / F11). */
  chainContinues = 0;
  /** Busy-time user inputs observed within this chain (each may cost one host continuation). */
  queuedInputsInChain = 0;
  /** The current review is the final one; handoff is closed (F1 / F11). */
  finalReview = false;
  /** Observation: the host called the tool-renderer resolver at least once (F8). */
  toolRendererEngaged = false;
  /** Instance-level cache key for component width caches (bumped on change). */
  cardRevision = 0;
  // -- Feature-line session-scoped fields (sync-v2 §4.9) ---------------------
  /**
   * Task-run state consumed by the task tools; `null` = no active task run.
   * Cleared on the session lifecycle events via `resetFeatureFields()`.
   */
  taskRun: TaskRunState | null = null;
  /**
   * Decision style captured by the first-ask flow; `null` = the ask has not
   * happened yet. Cleared on the session lifecycle events via
   * `resetFeatureFields()`.
   */
  decisionStyle: DecisionStyle | null = null;
  /**
   * Staged abort-resume handoff (sync-v2 §4.9): the role the loop should
   * resume into after an aborted run. The required state is read from the
   * fold, never copied. Declared by WP-13a; written and consumed by WP-14a
   * (Stop recovery), cleared by WP-13b's `resetSessionScopedState()`.
   */
  pendingAbortResume: { readonly kind: "executor" | "planner-review" } | null = null;
  /**
   * A resume/continuation segment is pending (sync-v2 §4.9). Declared by
   * WP-13a; written and consumed by WP-14a, cleared by WP-13b's
   * `resetSessionScopedState()`.
   */
  resumePending = false;
  /**
   * Out-of-scope writes recorded by the task tools (sync-v2 §4.9). Declared
   * by WP-13a; produced by the task tools and surfaced to the Planner by
   * WP-14a, cleared by WP-13b's `resetSessionScopedState()`.
   */
  scopeViolations: readonly { readonly taskId: string; readonly path: string }[] = [];

  readonly configStore: ConfigStore;

  /** C-05d (§2): bounded push — more than `MAX_UNDELIVERED_RUN_INPUTS` drops the oldest. */
  recordRunInput(record: RunInputRecord): void {
    this.undeliveredRunInputs.push(record);
    while (this.undeliveredRunInputs.length > MAX_UNDELIVERED_RUN_INPUTS) {
      this.undeliveredRunInputs.shift();
    }
  }

  private readonly ws: FoldWorkspace = createFoldWorkspace();
  private readonly appliedEntryIds: Set<string> = new Set<string>();
  private tui: RuntimeTui | null = null;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private hiddenThinkingActive: boolean | null = null;
  private stagedBoundary: BoundaryTransitionDraft | null = null;
  /** Monotonic animation frame shared by the dock and the phase cards. */
  private spinnerTickCount = 0;
  /** Last config warning already shown, keyed by the file revision it came from. */
  private lastConfigWarning: { readonly revisionKey: string; readonly warning: string } | null = null;

  constructor(options: SessionRuntimeOptions = {}) {
    this.configStore = options.configStore ?? new ConfigStore();
    this.extensionSourcePath = options.extensionSourcePath ?? null;
  }

  /**
   * Unified clear for all run-chain tracking fields (design §2). Called from
   * the session lifecycle events (`session_start` / `session_tree` /
   * `session_shutdown`): a new session tree must not inherit chain state from
   * the old one. `agent_settled` deliberately does NOT go through here — the
   * `toolRendererEngaged` observation must survive until the session ends, so
   * it clears the rest field by field.
   */
  resetRunTracking(): void {
    this.chainActive = false;
    this.runStarted = false;
    this.undeliveredRunInputs = [];
    this.segmentAnnounced = false;
    this.userTurnInRun = false;
    this.chainContinues = 0;
    this.queuedInputsInChain = 0;
    this.finalReview = false;
    this.toolRendererEngaged = false;
  }

  /**
   * WP-13b (M8): unified clear of every session-scoped feature field.
   * Called by ALL FOUR off landing points (`commands.ts` immediate off and
   * the `pendingOff` branches in `turn_end` / `before_agent_start` /
   * `agent_settled`) so a streaming off clears the same fields as an
   * immediate one, and — via `resetFeatureFields()` — by the session
   * lifecycle events alongside the compat line's `resetRunTracking()`.
   * `classifiedMessageIds` / `goalAskedMessageIds` are deliberately NOT
   * cleared: the de-dup markers must survive an off so a re-presented
   * prompt is never re-billed (sync-v2 §4.9).
   */
  resetSessionScopedState(): void {
    this.taskRun = null;
    this.decisionStyle = null;
    this.pendingAbortResume = null;
    this.resumePending = false;
    this.scopeViolations = [];
    // WP-14a (B-2 follow-up): the decision hint slots must not survive an
    // off — the other work package makes them phase-persistent while a phase
    // is live, so a stale hint leaking past the off landing point would
    // surface in a later phase's tail. Same for the slash-gesture marker.
    this.decisionReviewHint = null;
    this.decisionClassifyNotice = null;
    this.decisionGoalHint = null;
    this.pendingSlashSkillName = null;
  }

  /**
   * Clear the feature-line session-scoped fields (`taskRun` /
   * `decisionStyle`). Called from the same session lifecycle events as
   * `resetRunTracking()` (`session_start` / `session_tree` /
   * `session_shutdown`); kept separate so the compatibility line's
   * run-tracking reset keeps its own semantics. WP-13b: delegates to
   * `resetSessionScopedState()` so lifecycle events clear the full set.
   */
  resetFeatureFields(): void {
    this.resetSessionScopedState();
  }

  /**
   * WP-14a: close the round's task ledger — settle the open task run and
   * persist `results-<round>.json` (best-effort; a failed write never
   * throws). Called from BOTH review entry points in hooks.ts (the stable
   * `turn_end` boundary and the `agent_before_settle` executor branch) AFTER
   * the boundary entries are determined. The run itself is NOT cleared here:
   * only `done` and `off` clear `runtime.taskRun`, so the planner's review
   * tail keeps rendering the settled `<task_results>` ledger.
   */
  settleTaskRunLedger(sessionId: string): void {
    const run = this.taskRun;
    if (run === null) return;
    this.taskRun = settleTaskRun(run, Date.now());
    writeTaskResults(sessionId, this.taskRun.round, taskResultsOf(this.taskRun));
  }

  /**
   * WP-13b (H3): true only when the user explicitly closed an ACTIVE
   * orchestration with off. The fold's INITIAL state also carries
   * `reason: "off"` (`createInitialState()`), so
   * `role === null && reason === "off"` alone would misjudge a fresh or
   * never-activated session as closed and wrongly suppress auto-activation.
   * The discriminator is `prev`: every off entry the runtime writes records
   * the role it closed (non-null — off entries are only written while a
   * role is active), while the initial state and every activate entry
   * carry `prev === null`.
   */
  userClosed(): boolean {
    const state = this.getState();
    return state.role === null && state.reason === "off" && state.prev !== null;
  }

  // -------------------------------------------------------------------------
  // Configuration
  // -------------------------------------------------------------------------

  getEffectiveConfig(cwd: string): EffectiveConfig {
    return resolveEffectiveConfig(this.configStore.load().config, cwd);
  }

  /** `ConfigStore.load()` re-stats the file on every call, so this re-reads it. */
  reloadConfig(cwd: string): EffectiveConfig {
    return this.getEffectiveConfig(cwd);
  }

  /**
   * P1-9: surface a config degradation warning once per file revision. A new
   * warning (or the same text on a changed file) is returned again so users
   * are not spammed on every hook / command invocation.
   */
  consumeConfigWarning(): string | null {
    const loaded = this.configStore.load();
    const warning = loaded.warning;
    if (typeof warning !== "string" || warning === "") return null;
    const revision = loaded.revision;
    const revisionKey = revision === null ? "none" : `${revision.mtimeMs}:${revision.size}`;
    if (
      this.lastConfigWarning !== null &&
      this.lastConfigWarning.revisionKey === revisionKey &&
      this.lastConfigWarning.warning === warning
    ) {
      return null;
    }
    this.lastConfigWarning = { revisionKey, warning };
    return warning;
  }

  // -------------------------------------------------------------------------
  // TUI lifecycle (all failures are swallowed: rendering never blocks state)
  // -------------------------------------------------------------------------

  attachTui(tui: RuntimeTui | null | undefined): void {
    this.tui = tui ?? null;
    this.hiddenThinkingActive = null;
  }

  detachTui(): void {
    this.tui = null;
    this.hiddenThinkingActive = null;
  }

  /** P1-10: true only while a TUI component has attached its render handle. */
  hasTui(): boolean {
    return this.tui !== null;
  }

  requestRender(): void {
    const tui = this.tui;
    if (tui === null) return;
    try {
      tui.requestRender();
    } catch {
      // Single point of failure R4: never let a TUI error break the state machine.
    }
  }

  setHiddenThinkingActive(ui: HiddenThinkingUi | null | undefined, active: boolean): void {
    if (ui === null || ui === undefined || this.hiddenThinkingActive === active) return;
    try {
      ui.setHiddenThinkingLabel(active ? "" : undefined);
      this.hiddenThinkingActive = active;
    } catch {
      // UI lifecycle is best-effort only.
    }
  }

  setSpinnerTimer(timer: ReturnType<typeof setInterval> | null): void {
    this.spinnerTimer = timer;
  }

  /** P1-10: shared animation frame for the dock / card spinners. */
  get spinnerTick(): number {
    return this.spinnerTickCount;
  }

  advanceSpinnerTick(): void {
    this.spinnerTickCount += 1;
  }

  cleanupTimers(): void {
    if (this.spinnerTimer !== null) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    // P1-10: clearing a spinner must not reset the hidden-thinking label state.
  }

  // -------------------------------------------------------------------------
  // Fold state access
  // -------------------------------------------------------------------------

  getState(): OrchestratorState {
    return this.ws.state as OrchestratorState;
  }

  getCard(entryId: string): OrchestratorCardEntry | undefined {
    return this.ws.cardsByEntryId.get(entryId);
  }

  get cardsByEntryId(): ReadonlyMap<string, OrchestratorCardEntry> {
    return this.ws.cardsByEntryId;
  }

  getCardsInOrder(): OrchestratorCardEntry[] {
    return [...this.ws.cardsByEntryId.values()].sort((left, right) => left.time - right.time);
  }

  get mutedToolCallIds(): ReadonlySet<string> {
    return this.ws.mutedToolCallIds;
  }

  get mutedToolNames(): ReadonlySet<string> {
    return this.ws.mutedToolNames;
  }

  /** ADR-0005: exact assistant bodies exempt from native-body muting. */
  get muteExemptTexts(): MuteExemptStore {
    return this.ws.muteExemptTexts;
  }

  isToolCallMuted(toolCallId: string): boolean {
    return this.ws.mutedToolCallIds.has(toolCallId);
  }

  isToolNameMutedInSession(toolName: string): boolean {
    return this.ws.mutedToolNames.has(toolName);
  }

  private bumpCard(card: OrchestratorPhaseCardEntry): void {
    card.card = { ...card.card, cardRevision: card.card.cardRevision + 1 };
    card.cardRevision += 1;
  }

  private activePhaseCard(): OrchestratorPhaseCardEntry | null {
    const open = this.ws.openPhase;
    if (open !== null && !open.closed) return open;
    const active = this.ws.state.activeCard;
    if (active !== null && active.kind === "phase" && !active.closed) return active;
    return null;
  }

  private touch(): void {
    this.cardRevision += 1;
    this.requestRender();
  }

  private currentPhaseStepCount(): number {
    const state = this.ws.state;
    return state.role === "executor" ? state.executorSteps : state.turnSteps;
  }

  /** P1-10: real step count of the running phase, for the live cards. */
  getPhaseSteps(): number {
    const open = this.activePhaseCard();
    if (open !== null && open.phaseSteps !== null) return open.phaseSteps;
    return this.currentPhaseStepCount();
  }

  /** Mirror the folded step counter onto the open card so it shows real steps. */
  syncPhaseSteps(): void {
    const open = this.activePhaseCard();
    if (open === null) return;
    const steps = this.currentPhaseStepCount();
    if (open.phaseSteps === steps) return;
    (open as { phaseSteps: number | null }).phaseSteps = steps;
    this.bumpCard(open);
  }

  // -------------------------------------------------------------------------
  // Full rebuild / entry indexing (P0-1 / P0-2)
  // -------------------------------------------------------------------------

  /** O(N) deterministic rebuild; keeps the live Map/Set identities stable. */
  rehydrateFromBranch(entries: readonly unknown[]): void {
    const folded = foldOrchestratorBranch(entries);

    const cards = this.ws.cardsByEntryId;
    cards.clear();
    for (const [id, card] of folded.cardsByEntryId) cards.set(id, card);

    const mutedIds = this.ws.mutedToolCallIds;
    mutedIds.clear();
    for (const id of folded.mutedToolCallIds) mutedIds.add(id);

    const mutedNames = this.ws.mutedToolNames;
    mutedNames.clear();
    for (const name of folded.mutedToolNames) mutedNames.add(name);

    // ADR-0005: the exact-text mute exemption store is rebuilt from the same
    // full-branch fold, so the rendering transformer sees it BEFORE the first
    // replay frame (session_start is awaited before the host renders).
    this.ws.muteExemptTexts.resetFrom(folded.muteExemptTexts);

    this.ws.shellCallIds.clear();
    this.ws.state = folded.state as MutableOrchestratorState;
    this.ws.time = 0;
    const active = folded.state.activeCard;
    this.ws.openPhase =
      active !== null && active.kind === "phase" && !active.closed ? active : null;

    this.appliedEntryIds.clear();
    for (const entry of entries) {
      const id = entryIdOf(entry);
      if (id !== "") this.appliedEntryIds.add(id);
    }

    this.hydrated = true;
    this.pendingBoundarySync = false;
    this.stagedBoundary = null;
    this.touch();
  }

  /**
   * Synchronous, idempotent materialisation called from `EntryRenderer` while
   * `pi.appendEntry()` / `_commitBoundaryDrafts()` is still on the stack.
   * Non-visual entries return `undefined`.
   */
  ensureCardForEntry(entry: unknown): OrchestratorCardEntry | undefined {
    const id = entryIdOf(entry);
    if (id === "") return undefined;
    if (this.appliedEntryIds.has(id)) return this.ws.cardsByEntryId.get(id);
    if (!isRoleEntry(entry)) return undefined;

    const data = asRecord(read(asRecord(entry) ?? {}, "data"));
    const parsed = data === null ? null : parseRoleEntryData(data);
    if (parsed === null || parsed.role === null) return undefined;

    applyRoleEntryToFold(this.ws, id, parsed, parseEntryTimestamp(entry));
    this.appliedEntryIds.add(id);
    this.cardRevision += 1;
    return this.ws.cardsByEntryId.get(id);
  }

  /** Apply a really committed entry (by its real `id`) at most once. */
  applyCommittedEntry(entry: unknown): void {
    const record = asRecord(entry);
    if (record === null) return;
    const id = entryIdOf(entry);
    if (id !== "" && this.appliedEntryIds.has(id)) return;

    const time = parseEntryTimestamp(entry);
    let applied = false;
    if (isRoleEntry(entry)) {
      // WP-14a: a landing role entry ends the resume display — the tail's
      // `resume` flag is cleared exactly once per resume segment, at the next
      // role entry write (user turn, handoff, review transition, done, off).
      this.resumePending = false;
      const data = asRecord(read(record, "data"));
      const parsed = data === null ? null : parseRoleEntryData(data);
      if (parsed !== null) {
        applyRoleEntryToFold(this.ws, id, parsed, time);
        applied = true;
      }
    } else if (isPhaseSealEntry(entry)) {
      const data = asRecord(read(record, "data"));
      const parsed = data === null ? null : parsePhaseSealEntryData(data);
      if (parsed !== null) {
        applyPhaseSealToFold(this.ws, parsed, time);
        applied = true;
      }
    } else if (read(record, "type") === "message") {
      const message = asRecord(read(record, "message"));
      if (message !== null) {
        const role = read(message, "role");
        if (role === "assistant") {
          applyAssistantMessageToFold(this.ws, id, message, time);
          applied = true;
        } else if (role === "toolResult") {
          applyToolResultToFold(this.ws, message as ToolResultLike);
          applied = true;
        }
      }
    }

    if (applied) {
      if (id !== "") this.appliedEntryIds.add(id);
      this.syncPhaseSteps();
      this.touch();
    }
  }

  // -------------------------------------------------------------------------
  // Boundary draft staging / reconciliation (P0-2, non-TUI + discarded draft)
  // -------------------------------------------------------------------------

  /** Pre-apply the draft's logical target state before returning `entries`. */
  stageBoundaryTransition(draft: BoundaryTransitionDraft): void {
    const forceReset = FORCE_RESET_REASONS.includes(draft.reason);
    this.ws.state = {
      ...this.ws.state,
      role: draft.role,
      reason: draft.reason,
      ...(draft.plan !== undefined ? { plan: draft.plan } : {}),
      ...(draft.notes !== undefined ? { notes: draft.notes } : {}),
      ...(draft.reviewRound !== undefined ? { reviewRound: draft.reviewRound } : {}),
      ...(forceReset ? { executorSteps: 0, consecutiveFailures: 0 } : {}),
    };
    this.stagedBoundary = draft;
    this.pendingBoundarySync = true;
    this.touch();
  }

  /**
   * Called at the next `turn_start` / `context_with_system` / `agent_settled`.
   * Commits any unapplied tail entry; if the staged draft never landed in the
   * branch (non-TUI mode or a runner-rejected draft), refolds the truth.
   */
  reconcilePendingBoundary(
    entries: readonly unknown[],
    shouldSkipTailEntry?: (entry: unknown) => boolean,
  ): boolean {
    if (!this.pendingBoundarySync) return false;
    this.pendingBoundarySync = false;
    const staged = this.stagedBoundary;
    this.stagedBoundary = null;

    // P1-3: `entries` is the FULL, unfiltered branch. Only the incremental
    // tail scan skips entries already projected live by the hooks; any full
    // refold below must see the complete truth.
    const recent = entries.length > BOUNDARY_TAIL_SCAN ? entries.slice(-BOUNDARY_TAIL_SCAN) : entries;
    let committed = false;
    for (const entry of recent) {
      if (shouldSkipTailEntry?.(entry) === true) continue;
      if (!isFoldableEntry(entry)) continue;
      const id = entryIdOf(entry);
      if (id !== "" && this.appliedEntryIds.has(id)) continue;
      this.applyCommittedEntry(entry);
      committed = true;
    }

    if (
      !committed &&
      staged !== null &&
      !entries.some(
        (entry) => shouldSkipTailEntry?.(entry) !== true && matchesStaged(entry, staged),
      )
    ) {
      this.rehydrateFromBranch(entries);
      return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Real-time (pre-commit) projection
  // -------------------------------------------------------------------------

  /** First-frame `message_update` pre-registration: zero-flicker tool folding. */
  registerMutedToolCall(toolCallId: string, toolName: string): void {
    const addedId = toolCallId !== "" && !this.ws.mutedToolCallIds.has(toolCallId);
    const addedName = toolName !== "" && !this.ws.mutedToolNames.has(toolName);
    if (addedId) this.ws.mutedToolCallIds.add(toolCallId);
    if (addedName) this.ws.mutedToolNames.add(toolName);
    if (addedId || addedName) this.touch();
  }

  recordStreamDelta(text: string): void {
    if (this.ws.state.role === null || text === "") return;
    const card = this.activePhaseCard();
    if (card === null) return;
    const lines = `${card.streamPreview ?? ""}${text}`.split("\n");
    const tail = lines[lines.length - 1] ?? "";
    const preview = tail.length > REPLY_MAX_CHARS ? tail.slice(-REPLY_MAX_CHARS) : tail;
    if (preview === card.streamPreview) return;
    card.streamPreview = preview;
    this.bumpCard(card);
    this.touch();
  }

  recordToolStart(id: string, name: string, args: unknown): void {
    if (this.ws.state.role === null) return;
    this.registerMutedToolCall(id, name);
    const card = this.activePhaseCard();
    if (card === null) return;
    card.card = {
      ...card.card,
      latestTool: { callId: id, name, content: summarizeToolCall(name, args), status: "running" },
    };
    this.bumpCard(card);
    this.touch();
  }

  recordToolEnd(id: string, name: string, result: unknown, isError: boolean): void {
    if (this.ws.state.role === null) return;
    applyToolResultToFold(this.ws, { toolCallId: id, toolName: name, content: result, isError });
    this.touch();
  }

  recordTodoWrite(todos: unknown): void {
    if (this.ws.state.role === null) return;
    applyTodoWriteToFold(this.ws, todos);
    this.touch();
  }

  recordAskBatch(batch: PhaseAskBatch): void {
    if (this.ws.state.role === null) return;
    const card = this.activePhaseCard();
    if (card === null) return;
    const index = card.card.asks.findIndex((existing) => existing.callId === batch.callId);
    if (index !== -1) {
      // P0-5: the real-time path first records a pending batch; the tool's
      // result must replace it in place instead of being dropped.
      const asks = [...card.card.asks];
      asks[index] = batch;
      card.card = { ...card.card, asks };
    } else {
      card.card = { ...card.card, asks: [...card.card.asks, batch] };
    }
    this.bumpCard(card);
    this.touch();
  }

  /** P1-8: clear the live streaming preview and invalidate cached card widths. */
  clearStreamPreview(): void {
    const card = this.activePhaseCard();
    if (card === null || card.streamPreview === undefined) return;
    card.streamPreview = undefined;
    this.bumpCard(card);
    this.touch();
  }
}

export function createSessionRuntime(options: SessionRuntimeOptions = {}): SessionRuntime {
  return new SessionRuntime(options);
}
