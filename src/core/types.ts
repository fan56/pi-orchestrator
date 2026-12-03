/**
 * Domain types, constants, persistence payloads and the state snapshot.
 *
 * Pure module: zero Pi / TUI / Node runtime dependencies. All shapes are
 * self-contained structural types so `src/core/` stays offline-testable.
 * No `enum`, no constructor parameter properties (erasableSyntaxOnly).
 */

// ---------------------------------------------------------------------------
// Session persistence entry custom types (3 exact kinds, architecture §3.1)
// ---------------------------------------------------------------------------

export const ENTRY_ROLE = "orchestrator:role" as const;
export const ENTRY_PHASE_SEAL = "orchestrator:phase-seal" as const;
export const MSG_NOTICE = "orchestrator:notice" as const;

export const ENTRY_CUSTOM_TYPES = [ENTRY_ROLE, ENTRY_PHASE_SEAL, MSG_NOTICE] as const;
export type EntryCustomType = (typeof ENTRY_CUSTOM_TYPES)[number];

// ---------------------------------------------------------------------------
// Roles and reasons
// ---------------------------------------------------------------------------

export type OrchestratorRole = "planner" | "executor";

/** The 9 legal role-change reasons (architecture §3.1). */
export type RoleReason =
  | "activate"
  | "off"
  | "handoff"
  | "review"
  | "progress"
  | "tool-failures"
  | "user"
  | "model-changed"
  | "done";

/** Architecture spelling alias; both names denote the same 9-value union. */
export type OrchestratorReason = RoleReason;

export const ORCHESTRATOR_ROLES = ["planner", "executor"] as const;

export const ROLE_REASONS = [
  "activate",
  "off",
  "handoff",
  "review",
  "progress",
  "tool-failures",
  "user",
  "model-changed",
  "done",
] as const;

// ---------------------------------------------------------------------------
// Thinking levels / effort (7 levels + the empty "inherit" value)
// ---------------------------------------------------------------------------

/** The 7 configured thinking levels; `""` is the separate "inherit" value. */
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Every legal `effort` value: the inherit sentinel plus the 7 levels. */
export const EFFORT_VALUES = ["", ...THINKING_LEVELS] as const;
export type EffortValue = (typeof EFFORT_VALUES)[number];

// ---------------------------------------------------------------------------
// Constants and limits (architecture §3.1 / §3.3 / agy boundary rulings)
// ---------------------------------------------------------------------------

export const PLAN_MAX_CHARS = 8000;
export const SUMMARY_MAX_CHARS = 4000;
export const TOOL_CONTENT_MAX_CHARS = 240;
export const REPLY_MAX_CHARS = 4000;
export const PHASE_REPLIES_CAP = 12;
export const HISTORY_CAP = 20;

/** Persisted (slim) closed-card reply preview: at most 1 reply, <= 400 chars. */
export const CLOSED_CARD_REPLY_PREVIEW_MAX_CHARS = 400;
export const CLOSED_CARD_REPLY_PREVIEW_CAP = 1;

export const EXECUTOR_STEP_CAP = { min: 5, max: 500, default: 30 } as const;
export const TOOL_FAIL_THRESHOLD = { min: 1, max: 20, default: 2 } as const;
export const MAX_REVIEW_ROUNDS = { min: 1, max: 10, default: 2 } as const;

// ---------------------------------------------------------------------------
// Entry payload structures (architecture §3.1)
// ---------------------------------------------------------------------------

export interface RoleSelection {
  readonly provider: string;
  readonly model: string;
  /** Empty string omitted; equivalent to inheriting the virtual model level. */
  readonly effort?: string;
}

export interface RoleActivity {
  readonly toolCalls: number;
  readonly toolFailures: number;
  readonly reasoningBlocks: number;
  readonly byTool: Readonly<Record<string, number>>;
}

export interface PhaseToolCall {
  readonly callId: string;
  readonly name: string;
  /** Single-line summary, <= TOOL_CONTENT_MAX_CHARS. */
  readonly content: string;
  readonly status: "running" | "done" | "error";
}

export interface PhaseAskItem {
  readonly id: string;
  readonly question: string;
  readonly answer: string | null;
  readonly status: "pending" | "answered" | "cancelled" | "error";
}

export interface PhaseAskBatch {
  readonly callId: string;
  readonly items: readonly PhaseAskItem[];
}

export interface PhaseTodoItem {
  /** 1-based. */
  readonly no: number;
  readonly text: string;
  readonly status: "pending" | "in_progress" | "completed";
}

export interface PhaseReply {
  /** Matching assistant SessionMessageEntry.id. */
  readonly entryId: string;
  /** Truncated to <= REPLY_MAX_CHARS. */
  readonly text: string;
}

/**
 * Snapshot of one Planner/Executor phase card (live in projection, frozen on
 * close). `cardRevision` is the monotonic render-cache invalidation version.
 *
 * On disk inside `closedCard` / a phase-seal card the large `replies` body is
 * slimmed to `[]` or at most 1 reply of <= CLOSED_CARD_REPLY_PREVIEW_MAX_CHARS;
 * the full history is rebuilt from same-branch assistant messages by the fold.
 */
export interface PhaseCardSnapshot {
  readonly openEntryId: string;
  readonly role: OrchestratorRole;
  readonly startedAt: number;
  readonly latestTool: PhaseToolCall | null;
  readonly asks: readonly PhaseAskBatch[];
  readonly todos: readonly PhaseTodoItem[];
  readonly replies: readonly PhaseReply[];
  readonly cardRevision: number;
}

export interface RoleEntryData {
  readonly v: 1;
  /** null = inactive. */
  readonly role: OrchestratorRole | null;
  readonly reason: OrchestratorReason;
  /** <= PLAN_MAX_CHARS. */
  readonly plan: string | null;
  readonly planTruncated?: boolean;
  readonly notes: string | null;
  readonly reviewRound: number;
  readonly prev: OrchestratorRole | null;
  readonly selection: RoleSelection | null;
  /** Metrics of the phase this record closes (done = whole turn summary). */
  readonly phase?: RoleActivity;
  /** Steps of the closed phase (done = total turn executor steps). */
  readonly phaseSteps?: number;
  /** done: whether this is an Abort backfill for a review phase. */
  readonly aborted?: boolean;
  readonly durationMs?: number;
  /** <= SUMMARY_MAX_CHARS, archived for Inspector Tab 2 only. */
  readonly summary?: string;
  /** Frozen card of the phase closed by this record (slim replies on disk). */
  readonly closedCard?: PhaseCardSnapshot;
}

export interface PhaseSealEntryData {
  readonly v: 1;
  readonly openEntryId: string;
  readonly card: PhaseCardSnapshot;
  readonly phase: RoleActivity;
  readonly closedAt: number;
}

export interface OrchestratorNoticeDetails {
  readonly v: 1;
  readonly kind: "handoff" | "review" | "progress" | "tool-failures" | "model-changed";
  readonly reviewRound?: number;
  readonly steps?: number;
  readonly failures?: number;
}

// ---------------------------------------------------------------------------
// Fold projection types (architecture §3.2)
// ---------------------------------------------------------------------------

export interface OrchestratorPhaseCardEntry {
  readonly kind: "phase";
  readonly entryId: string;
  readonly time: number;
  closeTime: number | null;
  readonly role: OrchestratorRole;
  readonly prev: OrchestratorRole | "off";
  readonly reason: OrchestratorReason;
  readonly reviewRound: number;
  readonly plan: string;
  readonly modelLabel: string;
  closed: boolean;
  closedReason: OrchestratorReason | "direct" | "";
  card: PhaseCardSnapshot;
  phase: RoleActivity | null;
  phaseSteps: number | null;
  /** Monotonic version, +1 on every card content change; cache invalidation. */
  cardRevision: number;
  /** In-memory-only streaming last-line preview; never persisted. */
  streamPreview?: string;
}

export interface OrchestratorBannerEntry {
  readonly kind: "banner";
  readonly entryId: string;
  readonly time: number;
  readonly reason: "done";
  readonly aborted: boolean;
  readonly reviewRound: number;
  readonly modelLabel: string;
  readonly durationMs: number | null;
  readonly summary: string;
  readonly phase: RoleActivity | null;
  readonly phaseSteps: number | null;
}

export type OrchestratorCardEntry = OrchestratorPhaseCardEntry | OrchestratorBannerEntry;

export interface OrchestratorFoldOutput {
  readonly state: OrchestratorState;
  readonly cardsByEntryId: Map<string, OrchestratorCardEntry>;
  readonly mutedToolCallIds: Set<string>;
}

export interface RoleTransition {
  readonly role: OrchestratorRole | null;
  readonly reason: OrchestratorReason;
  readonly at: number;
  /** Id of the role entry that caused this transition (timeline de-duplication). */
  readonly entryId?: string;
}

/** Mutable orchestration state snapshot (single source of truth = role entries). */
export interface OrchestratorState {
  readonly role: OrchestratorRole | null;
  readonly reason: OrchestratorReason;
  readonly plan: string | null;
  readonly planTruncated: boolean;
  readonly notes: string | null;
  readonly reviewRound: number;
  readonly prev: OrchestratorRole | null;
  readonly selection: RoleSelection | null;
  readonly phase: RoleActivity;
  readonly activity: RoleActivity;
  readonly sessionActivity: RoleActivity;
  readonly consecutiveFailures: number;
  readonly executorSteps: number;
  readonly turnSteps: number;
  readonly sessionSteps: number;
  /** Role changes since activation (was `switches`; CONTEXT.md terminology). */
  readonly phaseTransitions: number;
  readonly history: readonly RoleTransition[];
  readonly turnStartedAt: number | null;
  readonly shellCallIds: readonly string[];
  readonly lastStepText: string;
  readonly activeCard: OrchestratorPhaseCardEntry | null;
  readonly sessionTodos: readonly PhaseTodoItem[];
  readonly running: boolean;
  readonly phaseSteps?: number;
  readonly aborted?: boolean;
  readonly durationMs?: number;
  readonly summary?: string;
  readonly closedCard?: PhaseCardSnapshot;
}

// ---------------------------------------------------------------------------
// Minimal self-contained entry shapes used by the runtime guards
// ---------------------------------------------------------------------------

export interface CustomEntryLike {
  readonly type: "custom";
  readonly customType: string;
  readonly id: string;
  readonly data: unknown;
}

export interface CustomMessageEntryLike {
  readonly type: "custom_message";
  readonly customType: string;
  readonly content: string;
  readonly display: boolean;
  readonly details: unknown;
}

// ---------------------------------------------------------------------------
// Configuration file contracts (architecture §3.3)
// ---------------------------------------------------------------------------

export interface RouteConfig {
  readonly provider: string;
  readonly model: string;
  readonly effort: string;
}

export interface WorkspaceOverride {
  readonly enabled?: boolean;
  readonly planner?: Partial<RouteConfig>;
  readonly executor?: Partial<RouteConfig>;
  readonly executorStepCap?: number;
  readonly toolFailThreshold?: number;
  readonly maxReviewRounds?: number;
}

export interface OrchestratorConfigFile {
  readonly version: 1;
  readonly enabled: boolean;
  readonly workspaceScoped: boolean;
  readonly planner: RouteConfig;
  readonly executor: RouteConfig;
  readonly executorStepCap: number;
  readonly toolFailThreshold: number;
  readonly maxReviewRounds: number;
  readonly workspaces: Readonly<Record<string, WorkspaceOverride>>;
}
