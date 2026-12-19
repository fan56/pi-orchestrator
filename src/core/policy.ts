/**
 * Planner Guardrail: a strict positive tool allowlist plus per-call payload
 * guards for the two long-term-memory write tools.
 *
 * Pure module: zero Pi / TUI / Node runtime dependencies, no I/O, no module-level
 * mutable counters. The `tool_call` gate in `src/runtime/hooks.ts` calls
 * `plannerDenialReason` before every Planner tool call (and the same reason may
 * be checked again by the tool itself), so this function must stay pure.
 *
 * Positive allowlist semantics: a name that is not listed is denied. That is
 * deliberate — a name-based blacklist would silently admit the next write or
 * dispatch tool a bundle adds. Pi-adapted from `dsh-orchestrator/lib/policy.js`.
 *
 * The topic guards mirror the *real* `@aiwayds/pi-topic-memory` parameter
 * schema: `topic_observe(kind, text)`, `topic_save(title, conclusion,
 * triggers?, status?, ...)`. They only reject malformed/abusive payloads; a
 * legal call is never blocked (the tool validates its own TypeBox schema).
 */

// ---------------------------------------------------------------------------
// Limits (the volume/length anti-abuse checks from dsh-orchestrator/policy.js)
// ---------------------------------------------------------------------------

export const TOPIC_OBSERVE_MAX_CHARS = 1000;
export const TOPIC_SAVE_MAX_CHARS = 8000;
export const TOPIC_TRIGGERS_MAX = 12;

export const TOPIC_OBSERVE_KINDS: ReadonlySet<string> = new Set([
  "decision",
  "finding",
  "constraint",
  "question",
]);

export const TOPIC_SAVE_STATUSES: ReadonlySet<string> = new Set([
  "draft",
  "stable",
  "deprecated",
]);

// ---------------------------------------------------------------------------
// Allowlist groups (frozen-by-convention constants; never mutated at runtime)
// ---------------------------------------------------------------------------

/** Pi built-in read-only file tools. */
export const PLANNER_FILE_READ_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "find",
  "ls",
]);

/** The five tools registered by this extension itself (activation-only exposure). */
export const ORCHESTRATOR_OWNED_TOOLS: ReadonlySet<string> = new Set([
  "git_inspect",
  "todo_write",
  "ask_user_question",
  "orchestrator_handoff",
  "orchestrator_task_update",
]);

/**
 * Owned tools the Planner may call. `orchestrator_task_update` is owned for
 * registration/visibility bookkeeping but deliberately NOT Planner-allowed
 * (design §4.4): it is the Executor's reporting tool, hidden from the
 * Planner, and a stray Planner call is denied by the role gate instead of
 * being silently admitted by the allowlist.
 */
const PLANNER_OWNED_TOOLS: ReadonlySet<string> = new Set([
  "git_inspect",
  "todo_write",
  "ask_user_question",
  "orchestrator_handoff",
]);

/** All five `@aiwayds/pi-topic-memory` model-facing tools. */
export const TOPIC_MEMORY_TOOLS: ReadonlySet<string> = new Set([
  "topic_search",
  "topic_open",
  "topic_history",
  "topic_save",
  "topic_observe",
]);

/**
 * The strict Planner allowlist. Anything absent is denied by
 * `plannerDenialReason`, including unknown third-party tools.
 */
export const PLANNER_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  ...PLANNER_FILE_READ_TOOLS,
  ...PLANNER_OWNED_TOOLS,
  ...TOPIC_MEMORY_TOOLS,
]);

// ---------------------------------------------------------------------------
// Configurable extra tools (synced from dsh-orchestrator v1.7.0)
// ---------------------------------------------------------------------------

/**
 * Valid extra tool name: alphanumeric start, `[A-Za-z0-9_.:/-]`, 1-128 chars
 * (case-sensitive). Guards the config-driven `plannerExtraTools` leaf against
 * empty, whitespace, quote/comma-injection and control-character names.
 */
export const PLANNER_EXTRA_TOOL_RE: RegExp = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;

/** Optional per-call context for `plannerDenialReason` (config-driven extras). */
export interface PlannerToolContext {
  readonly extraTools?: ReadonlySet<string>;
}

/** Trim, filter by valid name pattern (case-sensitive), and deduplicate in order. */
export function normalizePlannerExtraTools(raw: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!PLANNER_EXTRA_TOOL_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Extra tool names that are neither on the built-in planner allowlist nor
 * owned by this extension: a user-listed `orchestrator_task_update` (or any
 * other owned name) must stay behind the role gate, not be admitted as an
 * "extra" (design §4.4).
 */
export function effectivePlannerExtraTools(extra: readonly string[] | undefined): string[] {
  if (extra === undefined || extra.length === 0) return [];
  return normalizePlannerExtraTools(extra).filter(
    (name) => !PLANNER_ALLOWED_TOOLS.has(name) && !ORCHESTRATOR_OWNED_TOOLS.has(name),
  );
}

// ---------------------------------------------------------------------------
// Denial groups: short English reasons, grouped by *why* a name is forbidden.
// ---------------------------------------------------------------------------

export interface PlannerDeniedGroup {
  readonly why: string;
  readonly tools: readonly string[];
}

export const PLANNER_DENIED_GROUPS: readonly PlannerDeniedGroup[] = [
  {
    why: "runs commands or scripts (the Executor's job)",
    tools: ["bash", "powershell", "codemode", "run_code"],
  },
  {
    why: "writes or edits files (the Executor's job)",
    tools: ["edit", "write", "apply_patch"],
  },
  {
    why: "dispatches arbitrary MCP tools (one generic dispatcher cannot be classified as read-only)",
    tools: ["mcp__*"],
  },
];

const MCP_DENIAL_WHY = "dispatches an MCP tool (a generic dispatcher cannot be classified as read-only)";

const WHY_OF: ReadonlyMap<string, string> = new Map(
  PLANNER_DENIED_GROUPS.flatMap((group) => group.tools.map((tool) => [tool, group.why] as const)),
);

// ---------------------------------------------------------------------------
// Pure payload guards
// ---------------------------------------------------------------------------

/** Read a field without trusting the shape of the model-supplied arguments. */
function arg(args: unknown, key: string): unknown {
  if (typeof args !== "object" || args === null) return undefined;
  return (args as Record<string, unknown>)[key];
}

/** `topic_observe(kind, text)` — invalid kinds are silently relabelled "finding" by the tool. */
export function topicObserveDenialReason(args: unknown): string | undefined {
  const kind = arg(args, "kind");
  if (typeof kind !== "string" || !TOPIC_OBSERVE_KINDS.has(kind)) {
    return "kind must be decision, finding, constraint, or question (the tool would otherwise relabel it as finding)";
  }
  const text = arg(args, "text");
  if (typeof text === "string" && text.length > TOPIC_OBSERVE_MAX_CHARS) {
    return `text is limited to ${TOPIC_OBSERVE_MAX_CHARS} characters; split it or record the rest after the Executor verifies`;
  }
  return undefined;
}

/** `topic_save(title, conclusion, triggers?, status?, ...)` — volume checks only. */
export function topicSaveDenialReason(args: unknown): string | undefined {
  const status = arg(args, "status");
  if (status !== undefined && (typeof status !== "string" || !TOPIC_SAVE_STATUSES.has(status))) {
    return "status must be draft, stable, or deprecated";
  }
  const conclusion = arg(args, "conclusion");
  if (typeof conclusion === "string" && conclusion.length > TOPIC_SAVE_MAX_CHARS) {
    return `conclusion is limited to ${TOPIC_SAVE_MAX_CHARS} characters`;
  }
  const triggers = arg(args, "triggers");
  if (Array.isArray(triggers) && triggers.length > TOPIC_TRIGGERS_MAX) {
    return `triggers is limited to ${TOPIC_TRIGGERS_MAX} entries`;
  }
  return undefined;
}

type PayloadGuard = (args: unknown) => string | undefined;

const PAYLOAD_GUARDS: ReadonlyMap<string, PayloadGuard> = new Map<string, PayloadGuard>([
  ["topic_observe", topicObserveDenialReason],
  ["topic_save", topicSaveDenialReason],
]);

// ---------------------------------------------------------------------------
// Name helpers and the single gate entry point
// ---------------------------------------------------------------------------

export function isPlannerAllowedToolName(name: string): boolean {
  return PLANNER_ALLOWED_TOOLS.has(name);
}

/** True only for the tools this extension registers (activation-only exposure). */
export function isOrchestratorOwnedToolName(name: string): boolean {
  return ORCHESTRATOR_OWNED_TOOLS.has(name);
}

export function isTopicMemoryToolName(name: string): boolean {
  return TOPIC_MEMORY_TOOLS.has(name);
}

/** Used by hooks to record `shellCallIds` for failure classification. */
export function isShellToolName(name: string): boolean {
  return name === "bash" || name === "powershell";
}

function denialWhy(name: string): string {
  if (name.startsWith("mcp__")) return MCP_DENIAL_WHY;
  return WHY_OF.get(name) ?? "is not on the Planner allowlist";
}

/**
 * Why `toolName` (called with `args`) is denied in the Planner role, or `null`
 * when it is allowed. The message stays short and actionable: the role prompt
 * already renders the same allowlist, so repeating every name on each denial
 * only spends tokens. `src/runtime/hooks.ts` checks for a non-null result.
 */
export function plannerDenialReason(toolName: string, args: unknown, context?: PlannerToolContext): string | null {
  // Configured extras bypass the allowlist but never the per-call payload
  // guards: a built-in name listed in `extraTools` is still checked below.
  if (context?.extraTools?.has(toolName)) {
    const detail = PAYLOAD_GUARDS.get(toolName)?.(args);
    if (detail === undefined) return null;
    return `The Planner role cannot call "${toolName}" that way: ${detail}. ` +
      "Adjust the call, or hand the work to the Executor with orchestrator_handoff(plan).";
  }
  if (!PLANNER_ALLOWED_TOOLS.has(toolName)) {
    return `The Planner role does not run the work: "${toolName}" ${denialWhy(toolName)}. ` +
      "Read with read / grep / find / ls or inspect the repository with git_inspect, " +
      "then hand the work to the Executor with orchestrator_handoff(plan).";
  }
  const detail = PAYLOAD_GUARDS.get(toolName)?.(args);
  if (detail === undefined) return null;
  return `The Planner role cannot call "${toolName}" that way: ${detail}. ` +
    "Adjust the call, or hand the work to the Executor with orchestrator_handoff(plan).";
}

/**
 * Why `toolName` is denied for the Executor role, or `null` when allowed. The
 * Executor runs with the full toolset; the only denial is the user-facing
 * question tool, which the Planner owns — the Executor never addresses the
 * user directly. Pure like `plannerDenialReason` (the deny path runs twice
 * per call). The message routes the Executor back to the Planner.
 */
export function executorDenialReason(toolName: string): string | null {
  if (toolName !== "ask_user_question") return null;
  return `"${toolName}" is planner-only: the Executor never addresses the user. ` +
    "Stop with no tool call and report the missing information to the Planner.";
}
