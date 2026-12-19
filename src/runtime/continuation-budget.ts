/**
 * Continuation budget (F1 / F11): the single decision point for how many
 * executor→review continuations one run chain may still spend, and when the
 * current review is the final one. To change the host policy, change only
 * this file's decision table (see `reviewContinuationBudget`).
 *
 * Pure functions, zero module-level mutable state (repo hard rule): the
 * durability probe reads the caller-provided env object fresh on every call
 * and never caches it; nothing here imports host modules.
 */

// ---------------------------------------------------------------------------
// Public contracts
// ---------------------------------------------------------------------------

/** Host-side continuation cap (`continuation limit reached (5)`, DAS:129). */
export const HOST_CONTINUATION_HARD_MAX = 5;

/** Env var whose presence marks the running host as pi-durable-tui. */
export const PI_DURABLE_SESSION_ID_ENV = "PI_DURABLE_SESSION_ID";

/**
 * Whether the current host is pi-durable-tui. Reads `env` fresh on every
 * call, never caches. Only call from events after `session_start` (during
 * `session_start` itself and at extension load time the var is not yet set).
 */
export function isDurableHost(env: NodeJS.ProcessEnv): boolean {
  const value = env[PI_DURABLE_SESSION_ID_ENV];
  return typeof value === "string" && value.length > 0;
}

/** Inputs to the continuation-budget decision, taken from the run chain. */
export interface ContinuationBudgetView {
  /** `runtime.chainContinues`: continuations already spent in this chain. */
  readonly used: number;
  /** `runtime.queuedInputsInChain`: busy-time inputs possibly costing 1 each. */
  readonly queuedInputs: number;
  /** Whether the host is pi-durable-tui (`isDurableHost(process.env)`). */
  readonly durable: boolean;
}

// ---------------------------------------------------------------------------
// Decision table (the only place this policy exists)
// ---------------------------------------------------------------------------

/**
 * Continuations this chain still allows, counting the one about to happen.
 * `Infinity` = unlimited (non-durable hosts have no continuation cap, so the
 * final-review branch stays unreachable there).
 *
 * Decision table — change host policy only by editing these two lines:
 * - `durable === false` → `Infinity`
 * - `durable === true`  → `max(1, HOST_CONTINUATION_HARD_MAX − queuedInputs)`
 *   (each queued busy-time input conservatively reserves one continuation;
 *   floor at 1 so a chain always gets its final review instead of the host
 *   aborting with `continuation limit reached (5)`).
 */
export function reviewContinuationBudget(view: ContinuationBudgetView): number {
  if (!view.durable) return Number.POSITIVE_INFINITY;
  return Math.max(1, HOST_CONTINUATION_HARD_MAX - view.queuedInputs);
}

/**
 * Whether this review must be the final one: the upcoming continuation is
 * the last one the budget allows, so the orchestrator wraps up instead of
 * requesting another round the host would reject.
 */
export function isFinalReview(view: ContinuationBudgetView): boolean {
  const budget = reviewContinuationBudget(view);
  return budget !== Number.POSITIVE_INFINITY && view.used + 1 >= budget;
}
