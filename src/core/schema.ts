/**
 * Pure TypeScript runtime validation guards for persisted entries and config.
 *
 * Every `parse*` function returns `null` on an illegal payload and never throws:
 * session restore must skip an invalid record silently (architecture §3.2).
 * `src/core/` has zero Pi / TUI / Node runtime dependencies; only type imports
 * and local helpers are used here.
 */

import {
  CLOSED_CARD_REPLY_PREVIEW_CAP,
  CLOSED_CARD_REPLY_PREVIEW_MAX_CHARS,
  DECISION_BACKEND_IDS,
  DECISION_LOG_RETENTION_DAYS,
  DECISION_MODEL_IDS,
  DECISION_REVIEW_THRESHOLD,
  DECISION_TIMEOUT_MS,
  EFFORT_VALUES,
  ENTRY_PHASE_SEAL,
  ENTRY_ROLE,
  EXECUTOR_STEP_CAP,
  MAX_REVIEW_ROUNDS,
  MSG_NOTICE,
  ORCHESTRATOR_ROLES,
  PHASE_REPLIES_CAP,
  PLAN_MAX_CHARS,
  REPLY_MAX_CHARS,
  ROLE_REASONS,
  SUMMARY_MAX_CHARS,
  THINKING_LEVELS,
  TOOL_CONTENT_MAX_CHARS,
  TOOL_FAIL_THRESHOLD,
} from "./types.ts";
import type {
  ComboConfig,
  CustomEntryLike,
  CustomMessageEntryLike,
  DecisionModelId,
  DecisionReviewMode,
  EffortValue,
  OrchestratorConfigFile,
  OrchestratorNoticeDetails,
  OrchestratorRole,
  OrchestratorReason,
  PhaseAskBatch,
  PhaseAskItem,
  PhaseCardSnapshot,
  PhaseReply,
  PhaseSealEntryData,
  PhaseTodoItem,
  PhaseToolCall,
  RoleActivity,
  RoleEntryData,
  RoleSelection,
  RouteConfig,
  ThinkingLevel,
  WorkspaceOverride,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Low-level helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Property read that cannot throw on a hostile getter. */
function read(obj: Record<string, unknown>, key: string): unknown {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Strict string-list guard: every element must be a string. */
function asStringList(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Enum membership guards
// ---------------------------------------------------------------------------

export function isOrchestratorRole(value: unknown): value is OrchestratorRole {
  return typeof value === "string" && (ORCHESTRATOR_ROLES as readonly string[]).includes(value);
}

export function isRoleReason(value: unknown): value is OrchestratorReason {
  return typeof value === "string" && (ROLE_REASONS as readonly string[]).includes(value);
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export function isEffortValue(value: unknown): value is EffortValue {
  return typeof value === "string" && (EFFORT_VALUES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Entry payload sub-structure parsers (typed value | null, never throws)
// ---------------------------------------------------------------------------

export function asRoleSelection(value: unknown): RoleSelection | null {
  if (!isRecord(value)) return null;
  const provider = read(value, "provider");
  const model = read(value, "model");
  if (typeof provider !== "string" || typeof model !== "string") return null;
  const effort = read(value, "effort");
  if (effort === undefined) return { provider, model };
  if (!isEffortValue(effort)) return null;
  return { provider, model, effort };
}

export function asRoleActivity(value: unknown): RoleActivity | null {
  if (!isRecord(value)) return null;
  const toolCalls = read(value, "toolCalls");
  const toolFailures = read(value, "toolFailures");
  const reasoningBlocks = read(value, "reasoningBlocks");
  if (!isCount(toolCalls) || !isCount(toolFailures) || !isCount(reasoningBlocks)) return null;
  const byTool = read(value, "byTool");
  if (!isRecord(byTool)) return null;
  const normalized: Record<string, number> = {};
  for (const key of Object.keys(byTool)) {
    const count = read(byTool, key);
    if (!isCount(count)) return null;
    normalized[key] = count;
  }
  return { toolCalls, toolFailures, reasoningBlocks, byTool: normalized };
}

export function asPhaseToolCall(value: unknown): PhaseToolCall | null {
  if (!isRecord(value)) return null;
  const callId = read(value, "callId");
  const name = read(value, "name");
  const content = read(value, "content");
  const status = read(value, "status");
  if (typeof callId !== "string" || callId.length === 0) return null;
  if (typeof name !== "string" || name.length === 0) return null;
  if (typeof content !== "string" || content.length > TOOL_CONTENT_MAX_CHARS) return null;
  if (status !== "running" && status !== "done" && status !== "error") return null;
  return { callId, name, content, status };
}

export function asPhaseAskItem(value: unknown): PhaseAskItem | null {
  if (!isRecord(value)) return null;
  const id = read(value, "id");
  const question = read(value, "question");
  const answer = read(value, "answer");
  const status = read(value, "status");
  if (typeof id !== "string" || typeof question !== "string") return null;
  if (answer !== null && typeof answer !== "string") return null;
  if (
    status !== "pending" &&
    status !== "answered" &&
    status !== "cancelled" &&
    status !== "error"
  ) {
    return null;
  }
  return { id, question, answer, status };
}

export function asPhaseAskBatch(value: unknown): PhaseAskBatch | null {
  if (!isRecord(value)) return null;
  const callId = read(value, "callId");
  const items = read(value, "items");
  if (typeof callId !== "string" || !Array.isArray(items)) return null;
  const parsed: PhaseAskItem[] = [];
  for (const raw of items) {
    const item = asPhaseAskItem(raw);
    if (item === null) return null;
    parsed.push(item);
  }
  return { callId, items: parsed };
}

export function asPhaseTodoItem(value: unknown): PhaseTodoItem | null {
  if (!isRecord(value)) return null;
  const no = read(value, "no");
  const text = read(value, "text");
  const status = read(value, "status");
  if (!isCount(no) || no < 1) return null;
  if (typeof text !== "string") return null;
  if (status !== "pending" && status !== "in_progress" && status !== "completed") return null;
  return { no, text, status };
}

export function asPhaseReply(value: unknown, maxChars = REPLY_MAX_CHARS): PhaseReply | null {
  if (!isRecord(value)) return null;
  const entryId = read(value, "entryId");
  const text = read(value, "text");
  if (typeof entryId !== "string" || entryId.length === 0) return null;
  if (typeof text !== "string" || text.length > maxChars) return null;
  return { entryId, text };
}

/** Optional limits for a snapshot; persisted snapshots use the slim preview caps. */
export interface SnapshotLimits {
  readonly replyChars?: number;
  readonly replyCount?: number;
}

const PERSISTED_SNAPSHOT_LIMITS: SnapshotLimits = {
  replyChars: CLOSED_CARD_REPLY_PREVIEW_MAX_CHARS,
  replyCount: CLOSED_CARD_REPLY_PREVIEW_CAP,
};

export function asPhaseCardSnapshot(
  value: unknown,
  limits?: SnapshotLimits,
): PhaseCardSnapshot | null {
  try {
    if (!isRecord(value)) return null;
    const openEntryId = read(value, "openEntryId");
    const role = read(value, "role");
    const startedAt = read(value, "startedAt");
    const latestTool = read(value, "latestTool");
    const asks = read(value, "asks");
    const todos = read(value, "todos");
    const replies = read(value, "replies");
    const cardRevision = read(value, "cardRevision");

    if (typeof openEntryId !== "string" || openEntryId.length === 0) return null;
    if (!isOrchestratorRole(role)) return null;
    if (!isFiniteNumber(startedAt)) return null;
    if (!isCount(cardRevision)) return null;
    if (!Array.isArray(asks) || !Array.isArray(todos) || !Array.isArray(replies)) return null;

    const parsedAsks: PhaseAskBatch[] = [];
    for (const raw of asks) {
      const batch = asPhaseAskBatch(raw);
      if (batch === null) return null;
      parsedAsks.push(batch);
    }
    const parsedTodos: PhaseTodoItem[] = [];
    for (const raw of todos) {
      const todo = asPhaseTodoItem(raw);
      if (todo === null) return null;
      parsedTodos.push(todo);
    }

    const maxCount = limits?.replyCount ?? PHASE_REPLIES_CAP;
    if (replies.length > maxCount) return null;
    const parsedReplies: PhaseReply[] = [];
    for (const raw of replies) {
      const reply = asPhaseReply(raw, limits?.replyChars ?? REPLY_MAX_CHARS);
      if (reply === null) return null;
      parsedReplies.push(reply);
    }

    let tool: PhaseToolCall | null = null;
    if (latestTool !== null && latestTool !== undefined) {
      tool = asPhaseToolCall(latestTool);
      if (tool === null) return null;
    }

    return {
      openEntryId,
      role,
      startedAt,
      latestTool: tool,
      asks: parsedAsks,
      todos: parsedTodos,
      replies: parsedReplies,
      cardRevision,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The 3 persisted entry payload parsers
// ---------------------------------------------------------------------------

/** `orchestrator:role` — silent-skip on any illegal field (architecture §3.2). */
export function parseRoleEntryData(value: unknown): RoleEntryData | null {
  try {
    if (!isRecord(value)) return null;
    if (read(value, "v") !== 1) return null;

    const roleRaw = read(value, "role");
    if (roleRaw !== null && !isOrchestratorRole(roleRaw)) return null;
    const role = roleRaw as OrchestratorRole | null;

    const reasonRaw = read(value, "reason");
    if (!isRoleReason(reasonRaw)) return null;

    const planRaw = read(value, "plan");
    if (planRaw !== null && !(typeof planRaw === "string" && planRaw.length <= PLAN_MAX_CHARS)) {
      return null;
    }
    const notesRaw = read(value, "notes");
    if (notesRaw !== null && typeof notesRaw !== "string") return null;

    const reviewRound = read(value, "reviewRound");
    if (!isCount(reviewRound)) return null;

    const prevRaw = read(value, "prev");
    if (prevRaw !== null && !isOrchestratorRole(prevRaw)) return null;
    const prev = prevRaw as OrchestratorRole | null;

    const selectionRaw = read(value, "selection");
    const selection = selectionRaw === null ? null : asRoleSelection(selectionRaw);
    if (selectionRaw !== null && selection === null) return null;

    const planTruncatedRaw = read(value, "planTruncated");
    if (planTruncatedRaw !== undefined && typeof planTruncatedRaw !== "boolean") return null;

    const phaseRaw = read(value, "phase");
    let phase: RoleActivity | undefined;
    if (phaseRaw !== undefined) {
      const parsedPhase = asRoleActivity(phaseRaw);
      if (parsedPhase === null) return null;
      phase = parsedPhase;
    }

    const phaseStepsRaw = read(value, "phaseSteps");
    if (phaseStepsRaw !== undefined && !isCount(phaseStepsRaw)) return null;

    const abortedRaw = read(value, "aborted");
    if (abortedRaw !== undefined && typeof abortedRaw !== "boolean") return null;

    const durationMsRaw = read(value, "durationMs");
    if (durationMsRaw !== undefined && !(isFiniteNumber(durationMsRaw) && durationMsRaw >= 0)) {
      return null;
    }

    const summaryRaw = read(value, "summary");
    if (
      summaryRaw !== undefined &&
      !(typeof summaryRaw === "string" && summaryRaw.length <= SUMMARY_MAX_CHARS)
    ) {
      return null;
    }

    const closedCardRaw = read(value, "closedCard");
    let closedCard: PhaseCardSnapshot | undefined;
    if (closedCardRaw !== undefined) {
      const parsedCard = asPhaseCardSnapshot(closedCardRaw, PERSISTED_SNAPSHOT_LIMITS);
      if (parsedCard === null) return null;
      closedCard = parsedCard;
    }

    return {
      v: 1,
      role,
      reason: reasonRaw,
      plan: planRaw as string | null,
      notes: notesRaw as string | null,
      reviewRound,
      prev,
      selection,
      ...(planTruncatedRaw !== undefined ? { planTruncated: planTruncatedRaw } : {}),
      ...(phase !== undefined ? { phase } : {}),
      ...(phaseStepsRaw !== undefined ? { phaseSteps: phaseStepsRaw } : {}),
      ...(abortedRaw !== undefined ? { aborted: abortedRaw } : {}),
      ...(durationMsRaw !== undefined ? { durationMs: durationMsRaw } : {}),
      ...(summaryRaw !== undefined ? { summary: summaryRaw } : {}),
      ...(closedCard !== undefined ? { closedCard } : {}),
    };
  } catch {
    return null;
  }
}

/** `orchestrator:phase-seal` — frozen card uses the slim persisted reply caps. */
export function parsePhaseSealEntryData(value: unknown): PhaseSealEntryData | null {
  try {
    if (!isRecord(value)) return null;
    if (read(value, "v") !== 1) return null;
    const openEntryId = read(value, "openEntryId");
    if (typeof openEntryId !== "string" || openEntryId.length === 0) return null;
    const card = asPhaseCardSnapshot(read(value, "card"), PERSISTED_SNAPSHOT_LIMITS);
    if (card === null) return null;
    const phase = asRoleActivity(read(value, "phase"));
    if (phase === null) return null;
    const closedAt = read(value, "closedAt");
    if (!isFiniteNumber(closedAt)) return null;
    return { v: 1, openEntryId, card, phase, closedAt };
  } catch {
    return null;
  }
}

/** `orchestrator:notice` details (the implicit, non-displayed message). */
export function parseNoticeDetails(value: unknown): OrchestratorNoticeDetails | null {
  try {
    if (!isRecord(value)) return null;
    if (read(value, "v") !== 1) return null;
    const kind = read(value, "kind");
    if (
      kind !== "handoff" &&
      kind !== "review" &&
      kind !== "progress" &&
      kind !== "tool-failures" &&
      kind !== "model-changed"
    ) {
      return null;
    }
    const reviewRoundRaw = read(value, "reviewRound");
    const stepsRaw = read(value, "steps");
    const failuresRaw = read(value, "failures");
    if (reviewRoundRaw !== undefined && !isCount(reviewRoundRaw)) return null;
    if (stepsRaw !== undefined && !isCount(stepsRaw)) return null;
    if (failuresRaw !== undefined && !isCount(failuresRaw)) return null;
    return {
      v: 1,
      kind,
      ...(reviewRoundRaw !== undefined ? { reviewRound: reviewRoundRaw } : {}),
      ...(stepsRaw !== undefined ? { steps: stepsRaw } : {}),
      ...(failuresRaw !== undefined ? { failures: failuresRaw } : {}),
    };
  } catch {
    return null;
  }
}

// Boolean aliases for callers that only need a type guard.
export function isRoleEntryData(value: unknown): value is RoleEntryData {
  return parseRoleEntryData(value) !== null;
}

export function isPhaseSealEntryData(value: unknown): value is PhaseSealEntryData {
  return parsePhaseSealEntryData(value) !== null;
}

export function isNoticeDetails(value: unknown): value is OrchestratorNoticeDetails {
  return parseNoticeDetails(value) !== null;
}

export function isPhaseCardSnapshot(value: unknown): value is PhaseCardSnapshot {
  return asPhaseCardSnapshot(value) !== null;
}

// ---------------------------------------------------------------------------
// Entry-level guards (routing by `type` + `customType`)
// ---------------------------------------------------------------------------

export function isRoleEntry(
  value: unknown,
): value is CustomEntryLike & { customType: typeof ENTRY_ROLE } {
  if (!isRecord(value)) return false;
  return (
    read(value, "type") === "custom" &&
    read(value, "customType") === ENTRY_ROLE &&
    typeof read(value, "id") === "string" &&
    read(value, "data") !== undefined
  );
}

export function isPhaseSealEntry(
  value: unknown,
): value is CustomEntryLike & { customType: typeof ENTRY_PHASE_SEAL } {
  if (!isRecord(value)) return false;
  return (
    read(value, "type") === "custom" &&
    read(value, "customType") === ENTRY_PHASE_SEAL &&
    typeof read(value, "id") === "string" &&
    read(value, "data") !== undefined
  );
}

export function isNoticeEntry(
  value: unknown,
): value is CustomMessageEntryLike & { customType: typeof MSG_NOTICE } {
  if (!isRecord(value)) return false;
  if (
    read(value, "type") !== "custom_message" ||
    read(value, "customType") !== MSG_NOTICE ||
    typeof read(value, "content") !== "string" ||
    read(value, "display") !== false
  ) {
    return false;
  }
  return parseNoticeDetails(read(value, "details")) !== null;
}

// ---------------------------------------------------------------------------
// Configuration guards (architecture §3.3)
// ---------------------------------------------------------------------------

export const DEFAULT_ROUTE_CONFIG: RouteConfig = { provider: "", model: "", effort: "" };

/** Combo names are bare identifiers: letters, digits, hyphen; 1–32 chars. */
const COMBO_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;

/** Legal `decisionReviewMode` values (dsh parity). */
const DECISION_REVIEW_MODES = ["hint", "gate"] as const;

/** The decision boolean switches, defaulted false when absent/illegal. */
const DECISION_SWITCH_KEYS = [
  "decisionEnabled",
  "decisionClassify",
  "decisionReview",
  "decisionGoal",
] as const;

export function asComboConfig(value: unknown): ComboConfig | null {
  if (!isRecord(value)) return null;
  const planner = asRouteConfig(read(value, "planner"));
  const executor = asRouteConfig(read(value, "executor"));
  if (planner === null || executor === null) return null;
  return { planner, executor };
}

/**
 * Parse the whole `combos` dict. The reserved name `orchestrator` is rejected
 * wholesale (the whole dict becomes an error) so a typo can never shadow the
 * default virtual model.
 */
export function asCombosDict(value: unknown): Record<string, ComboConfig> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, ComboConfig> = {};
  for (const name of Object.keys(value)) {
    // `orchestrator` is the default virtual model id and always reserved
    // (mirrors `VIRTUAL_MODEL_ID` in config-model.ts without importing it).
    if (name === "orchestrator") return null;
    if (!COMBO_NAME_PATTERN.test(name)) return null;
    const combo = asComboConfig(read(value, name));
    if (combo === null) return null;
    out[name] = combo;
  }
  return out;
}

function decisionSwitchesOf(
  value: Record<string, unknown>,
): Pick<OrchestratorConfigFile, "decisionEnabled" | "decisionClassify" | "decisionReview" | "decisionGoal"> {
  const switches = {} as Pick<
    OrchestratorConfigFile,
    "decisionEnabled" | "decisionClassify" | "decisionReview" | "decisionGoal"
  >;
  for (const key of DECISION_SWITCH_KEYS) {
    const raw = read(value, key);
    (switches as Record<string, boolean | undefined>)[key] = raw === undefined ? false : raw === true;
  }
  return switches;
}

function decisionModelOf(value: Record<string, unknown>): DecisionModelId {
  const raw = read(value, "decisionModel");
  if (typeof raw !== "string") return "";
  return (DECISION_MODEL_IDS as readonly string[]).includes(raw) ? (raw as DecisionModelId) : "";
}

function isDecisionBackendId(value: unknown): boolean {
  return typeof value === "string" && (DECISION_BACKEND_IDS as readonly string[]).includes(value);
}

function isDecisionReviewMode(value: unknown): value is DecisionReviewMode {
  return typeof value === "string" && (DECISION_REVIEW_MODES as readonly string[]).includes(value);
}

/** Numeric boundary check used by the strict parsers above. */
export function isWithinNumberBoundary(
  value: unknown,
  boundary: { readonly min: number; readonly max: number },
): boolean {
  return isInRange(value, boundary.min, boundary.max);
}

export const DEFAULT_ORCHESTRATOR_CONFIG: OrchestratorConfigFile = {
  version: 1,
  enabled: true,
  workspaceScoped: true,
  planner: DEFAULT_ROUTE_CONFIG,
  executor: DEFAULT_ROUTE_CONFIG,
  executorStepCap: EXECUTOR_STEP_CAP.default,
  toolFailThreshold: TOOL_FAIL_THRESHOLD.default,
  maxReviewRounds: MAX_REVIEW_ROUNDS.default,
  askStyle: "",
  plannerExtraTools: [],
  workspaces: {},
  combos: {},
  quotaEnabled: false,
  muteIntermediateText: true,
  decisionEnabled: false,
  decisionClassify: false,
  decisionReview: false,
  decisionGoal: false,
  decisionBackend: "",
  decisionModel: "",
  decisionTimeoutMs: DECISION_TIMEOUT_MS.default,
  decisionReviewMode: "hint",
  decisionReviewThreshold: DECISION_REVIEW_THRESHOLD.default,
  decisionLogRetentionDays: DECISION_LOG_RETENTION_DAYS.default,
};

/** Mutable counterpart of `Partial<RouteConfig>` (its fields are readonly). */
interface MutableRouteFields {
  provider?: string;
  model?: string;
  effort?: string;
}

function asRouteConfigFields(value: unknown): MutableRouteFields | null {
  if (!isRecord(value)) return null;
  const out: MutableRouteFields = {};
  const provider = read(value, "provider");
  if (provider !== undefined) {
    if (typeof provider !== "string") return null;
    out.provider = provider;
  }
  const model = read(value, "model");
  if (model !== undefined) {
    if (typeof model !== "string") return null;
    out.model = model;
  }
  const effort = read(value, "effort");
  if (effort !== undefined) {
    if (!isEffortValue(effort)) return null;
    out.effort = effort;
  }
  return out;
}

export function asRouteConfig(value: unknown): RouteConfig | null {
  const fields = asRouteConfigFields(value);
  if (
    fields === null ||
    fields.provider === undefined ||
    fields.model === undefined ||
    fields.effort === undefined
  ) {
    return null;
  }
  return { provider: fields.provider, model: fields.model, effort: fields.effort };
}

export function asWorkspaceOverride(value: unknown): WorkspaceOverride | null {
  if (!isRecord(value)) return null;
  let out: WorkspaceOverride = {};
  const enabled = read(value, "enabled");
  if (enabled !== undefined) {
    if (typeof enabled !== "boolean") return null;
    out = { ...out, enabled };
  }
  const plannerRaw = read(value, "planner");
  const planner = plannerRaw === undefined ? {} : asRouteConfigFields(plannerRaw);
  if (planner === null) return null;
  if (Object.keys(planner).length > 0) out = { ...out, planner };
  const executorRaw = read(value, "executor");
  const executor = executorRaw === undefined ? {} : asRouteConfigFields(executorRaw);
  if (executor === null) return null;
  if (Object.keys(executor).length > 0) out = { ...out, executor };
  const executorStepCap = read(value, "executorStepCap");
  if (executorStepCap !== undefined) {
    if (!isInRange(executorStepCap, EXECUTOR_STEP_CAP.min, EXECUTOR_STEP_CAP.max)) return null;
    out = { ...out, executorStepCap };
  }
  const toolFailThreshold = read(value, "toolFailThreshold");
  if (toolFailThreshold !== undefined) {
    if (!isInRange(toolFailThreshold, TOOL_FAIL_THRESHOLD.min, TOOL_FAIL_THRESHOLD.max)) {
      return null;
    }
    out = { ...out, toolFailThreshold };
  }
  const maxReviewRounds = read(value, "maxReviewRounds");
  if (maxReviewRounds !== undefined) {
    if (!isInRange(maxReviewRounds, MAX_REVIEW_ROUNDS.min, MAX_REVIEW_ROUNDS.max)) return null;
    out = { ...out, maxReviewRounds };
  }
  const askStyle = read(value, "askStyle");
  if (askStyle !== undefined) {
    if (typeof askStyle !== "string") return null;
    out = { ...out, askStyle };
  }
  const plannerExtraToolsRaw = read(value, "plannerExtraTools");
  if (plannerExtraToolsRaw !== undefined) {
    const plannerExtraTools = asStringList(plannerExtraToolsRaw);
    if (plannerExtraTools === null) return null;
    out = { ...out, plannerExtraTools };
  }
  return out;
}

/** Strict whole-file guard: any illegal field rejects the file. */
export function parseOrchestratorConfigFile(value: unknown): OrchestratorConfigFile | null {
  try {
    if (!isRecord(value)) return null;
    if (read(value, "version") !== 1) return null;
    const enabled = read(value, "enabled");
    if (typeof enabled !== "boolean") return null;
    const workspaceScoped = read(value, "workspaceScoped");
    if (typeof workspaceScoped !== "boolean") return null;
    const planner = asRouteConfig(read(value, "planner"));
    const executor = asRouteConfig(read(value, "executor"));
    if (planner === null || executor === null) return null;
    const executorStepCap = read(value, "executorStepCap");
    if (!isInRange(executorStepCap, EXECUTOR_STEP_CAP.min, EXECUTOR_STEP_CAP.max)) return null;
    const toolFailThreshold = read(value, "toolFailThreshold");
    if (!isInRange(toolFailThreshold, TOOL_FAIL_THRESHOLD.min, TOOL_FAIL_THRESHOLD.max)) {
      return null;
    }
    const maxReviewRounds = read(value, "maxReviewRounds");
    if (!isInRange(maxReviewRounds, MAX_REVIEW_ROUNDS.min, MAX_REVIEW_ROUNDS.max)) return null;
    // WP-06 leaves: absent on pre-WP-06 files (defaults apply), present-but-
    // illegal rejects the whole file (strict guard contract).
    const askStyleRaw = read(value, "askStyle");
    if (askStyleRaw !== undefined && typeof askStyleRaw !== "string") return null;
    const plannerExtraToolsRaw = read(value, "plannerExtraTools");
    let plannerExtraTools: readonly string[] = [];
    if (plannerExtraToolsRaw !== undefined) {
      const parsed = asStringList(plannerExtraToolsRaw);
      if (parsed === null) return null;
      plannerExtraTools = parsed;
    }
    const workspacesRaw = read(value, "workspaces");
    if (!isRecord(workspacesRaw)) return null;
    const workspaces: Record<string, WorkspaceOverride> = {};
    for (const key of Object.keys(workspacesRaw)) {
      const override = asWorkspaceOverride(read(workspacesRaw, key));
      if (override === null) return null;
      workspaces[key] = override;
    }
    // New 0.2.0 fields: absent on 0.1.x files (defaults apply), present-but-
    // illegal rejects the whole file (strict guard contract).
    let combos: Record<string, ComboConfig> = {};
    const combosRaw = read(value, "combos");
    if (combosRaw !== undefined) {
      const parsed = asCombosDict(combosRaw);
      if (parsed === null) return null;
      combos = parsed;
    }
    let quotaEnabled = false;
    const quotaRaw = read(value, "quotaEnabled");
    if (quotaRaw !== undefined) {
      if (typeof quotaRaw !== "boolean") return null;
      quotaEnabled = quotaRaw;
    }
    let muteIntermediateText = true;
    const muteRaw = read(value, "muteIntermediateText");
    if (muteRaw !== undefined) {
      if (typeof muteRaw !== "boolean") return null;
      muteIntermediateText = muteRaw;
    }
    for (const key of DECISION_SWITCH_KEYS) {
      const raw = read(value, key);
      if (raw !== undefined && typeof raw !== "boolean") return null;
    }
    const decisionBackendRaw = read(value, "decisionBackend");
    if (decisionBackendRaw !== undefined && !isDecisionBackendId(decisionBackendRaw)) return null;
    const decisionModelRaw = read(value, "decisionModel");
    if (
      decisionModelRaw !== undefined &&
      !(typeof decisionModelRaw === "string" && (DECISION_MODEL_IDS as readonly string[]).includes(decisionModelRaw))
    ) {
      return null;
    }
    const decisionTimeoutMs = read(value, "decisionTimeoutMs");
    if (
      decisionTimeoutMs !== undefined &&
      !isInRange(decisionTimeoutMs, DECISION_TIMEOUT_MS.min, DECISION_TIMEOUT_MS.max)
    ) {
      return null;
    }
    const decisionReviewModeRaw = read(value, "decisionReviewMode");
    if (decisionReviewModeRaw !== undefined && !isDecisionReviewMode(decisionReviewModeRaw)) return null;
    const decisionReviewThreshold = read(value, "decisionReviewThreshold");
    if (
      decisionReviewThreshold !== undefined &&
      !(
        typeof decisionReviewThreshold === "number" &&
        Number.isFinite(decisionReviewThreshold) &&
        decisionReviewThreshold >= DECISION_REVIEW_THRESHOLD.min &&
        decisionReviewThreshold <= DECISION_REVIEW_THRESHOLD.max
      )
    ) {
      return null;
    }
    const decisionLogRetentionDays = read(value, "decisionLogRetentionDays");
    if (
      decisionLogRetentionDays !== undefined &&
      !isInRange(decisionLogRetentionDays, DECISION_LOG_RETENTION_DAYS.min, DECISION_LOG_RETENTION_DAYS.max)
    ) {
      return null;
    }
    const switches = decisionSwitchesOf(value);
    return {
      version: 1,
      enabled,
      workspaceScoped,
      planner,
      executor,
      executorStepCap,
      toolFailThreshold,
      maxReviewRounds,
      askStyle: askStyleRaw === undefined ? "" : askStyleRaw,
      plannerExtraTools,
      workspaces,
      combos,
      quotaEnabled,
      muteIntermediateText,
      ...switches,
      decisionBackend: decisionBackendRaw === undefined ? "" : (decisionBackendRaw as OrchestratorConfigFile["decisionBackend"]),
      decisionModel: decisionModelOf(value),
      decisionTimeoutMs:
        decisionTimeoutMs === undefined ? DECISION_TIMEOUT_MS.default : (decisionTimeoutMs as number),
      decisionReviewMode:
        decisionReviewModeRaw === undefined ? "hint" : (decisionReviewModeRaw as DecisionReviewMode),
      decisionReviewThreshold:
        decisionReviewThreshold === undefined
          ? DECISION_REVIEW_THRESHOLD.default
          : (decisionReviewThreshold as number),
      decisionLogRetentionDays:
        decisionLogRetentionDays === undefined
          ? DECISION_LOG_RETENTION_DAYS.default
          : (decisionLogRetentionDays as number),
    };
  } catch {
    return null;
  }
}

export function isOrchestratorConfigFile(value: unknown): value is OrchestratorConfigFile {
  return parseOrchestratorConfigFile(value) !== null;
}

/** Fault-tolerant read: each illegal field falls back to its safe default. */
export function normalizeOrchestratorConfigFile(value: unknown): OrchestratorConfigFile {
  if (!isRecord(value)) return { ...DEFAULT_ORCHESTRATOR_CONFIG, workspaces: {} };
  const enabledRaw = read(value, "enabled");
  const workspaceScopedRaw = read(value, "workspaceScoped");
  const planner = asRouteConfig(read(value, "planner")) ?? DEFAULT_ROUTE_CONFIG;
  const executor = asRouteConfig(read(value, "executor")) ?? DEFAULT_ROUTE_CONFIG;
  const executorStepCapRaw = read(value, "executorStepCap");
  const toolFailThresholdRaw = read(value, "toolFailThreshold");
  const maxReviewRoundsRaw = read(value, "maxReviewRounds");
  const askStyleRaw = read(value, "askStyle");
  const plannerExtraTools = asStringList(read(value, "plannerExtraTools")) ?? [];
  const workspacesRaw = read(value, "workspaces");
  const workspaces: Record<string, WorkspaceOverride> = {};
  if (isRecord(workspacesRaw)) {
    for (const key of Object.keys(workspacesRaw)) {
      const override = asWorkspaceOverride(read(workspacesRaw, key));
      if (override !== null) workspaces[key] = override;
    }
  }
  const combos = asCombosDict(read(value, "combos"));
  const quotaRaw = read(value, "quotaEnabled");
  const muteRaw = read(value, "muteIntermediateText");
  const decisionTimeoutMsRaw = read(value, "decisionTimeoutMs");
  const decisionReviewThresholdRaw = read(value, "decisionReviewThreshold");
  const retentionRaw = read(value, "decisionLogRetentionDays");
  const decisionBackendRaw = read(value, "decisionBackend");
  const decisionModelRaw = read(value, "decisionModel");
  const decisionReviewModeRaw = read(value, "decisionReviewMode");
  const switches = decisionSwitchesOf(value);
  return {
    version: 1,
    enabled: typeof enabledRaw === "boolean" ? enabledRaw : DEFAULT_ORCHESTRATOR_CONFIG.enabled,
    workspaceScoped:
      typeof workspaceScopedRaw === "boolean"
        ? workspaceScopedRaw
        : DEFAULT_ORCHESTRATOR_CONFIG.workspaceScoped,
    planner,
    executor,
    executorStepCap: isInRange(
      executorStepCapRaw,
      EXECUTOR_STEP_CAP.min,
      EXECUTOR_STEP_CAP.max,
    )
      ? executorStepCapRaw
      : EXECUTOR_STEP_CAP.default,
    toolFailThreshold: isInRange(
      toolFailThresholdRaw,
      TOOL_FAIL_THRESHOLD.min,
      TOOL_FAIL_THRESHOLD.max,
    )
      ? toolFailThresholdRaw
      : TOOL_FAIL_THRESHOLD.default,
    maxReviewRounds: isInRange(maxReviewRoundsRaw, MAX_REVIEW_ROUNDS.min, MAX_REVIEW_ROUNDS.max)
      ? maxReviewRoundsRaw
      : MAX_REVIEW_ROUNDS.default,
    askStyle: typeof askStyleRaw === "string" ? askStyleRaw : "",
    plannerExtraTools,
    workspaces,
    combos: combos ?? {},
    quotaEnabled: quotaRaw === true,
    muteIntermediateText: muteRaw !== false,
    ...switches,
    decisionBackend: isDecisionBackendId(decisionBackendRaw)
      ? (decisionBackendRaw as OrchestratorConfigFile["decisionBackend"])
      : "",
    decisionModel: decisionModelOf(value),
    decisionTimeoutMs: isInRange(decisionTimeoutMsRaw, DECISION_TIMEOUT_MS.min, DECISION_TIMEOUT_MS.max)
      ? decisionTimeoutMsRaw
      : DECISION_TIMEOUT_MS.default,
    decisionReviewMode: isDecisionReviewMode(decisionReviewModeRaw)
      ? (decisionReviewModeRaw as DecisionReviewMode)
      : "hint",
    decisionReviewThreshold:
      typeof decisionReviewThresholdRaw === "number" &&
      Number.isFinite(decisionReviewThresholdRaw) &&
      decisionReviewThresholdRaw >= DECISION_REVIEW_THRESHOLD.min &&
      decisionReviewThresholdRaw <= DECISION_REVIEW_THRESHOLD.max
        ? decisionReviewThresholdRaw
        : DECISION_REVIEW_THRESHOLD.default,
    decisionLogRetentionDays: isInRange(
      retentionRaw,
      DECISION_LOG_RETENTION_DAYS.min,
      DECISION_LOG_RETENTION_DAYS.max,
    )
      ? retentionRaw
      : DECISION_LOG_RETENTION_DAYS.default,
  };
}

/** Cross-field rules for save / activation (architecture §3.3 rule 2). */
export function isConfigRoutingValid(config: OrchestratorConfigFile): boolean {
  const { enabled, planner, executor } = config;
  const anyRouteField =
    planner.provider !== "" ||
    planner.model !== "" ||
    planner.effort !== "" ||
    executor.provider !== "" ||
    executor.model !== "" ||
    executor.effort !== "";
  if (!enabled && !anyRouteField) return true;
  if (planner.provider === "" || planner.model === "") return false;
  if (executor.provider === "" || executor.model === "") return false;
  if (planner.provider === "orchestrator" || executor.provider === "orchestrator") return false;
  return !(
    planner.provider === executor.provider &&
    planner.model === executor.model &&
    planner.effort === executor.effort
  );
}
