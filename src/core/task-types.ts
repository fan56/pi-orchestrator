/**
 * Task graph shared types and constants for the orchestrator: the single
 * source of truth for task statuses, plan task specs, task records, run
 * state, result summaries and task updates. Pure module — types and
 * constants only, zero runtime logic; consumed by the later task-ledger,
 * handoff and hook work packages.
 */

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const MAX_PLAN_TASKS = 20;
export const TASK_TITLE_MAX_CHARS = 120;
export const TASK_INSTRUCTION_MAX_CHARS = 2000;
export const TASK_VERIFY_MAX_CHARS = 500;
export const TASK_SUMMARY_MAX_CHARS = 300;
export const TASK_ERROR_MAX_CHARS = 240;
export const TASK_ID_RE = /^[a-z][a-z0-9_-]{0,23}$/;
export const TASK_RESULTS_NOTICE_BUDGET = 6000;

// ---------------------------------------------------------------------------
// Task model
// ---------------------------------------------------------------------------

export type TaskStatus = "pending" | "running" | "completed" | "failed" | "blocked" | "cancelled";
export type TaskMode = "inline"; // pi has no subagents; dsh's "subagent" is normalized to inline during validation

export interface PlanTaskSpec {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly writes: readonly string[];
  readonly sharedResources?: readonly string[];
  readonly title: string;
  readonly instruction: string;
  readonly verify: string;
  readonly mode?: "inline" | "subagent";
}

export interface TaskRecord {
  readonly id: string;
  readonly title: string;
  readonly dependsOn: readonly string[];
  readonly writes: readonly string[];
  readonly mode: TaskMode;
  readonly status: TaskStatus;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly durationMs?: number;
  readonly blockedBy?: string;
  readonly error?: string;
  readonly verifyCmd: string;
  readonly verifyPassed?: boolean;
  readonly summary?: string;
  readonly filesChanged: readonly string[];
  readonly scopeViolations: readonly string[];
  /** Written by WP-10: HEAD sha and porcelain snapshot while running, for filesChanged computation. */
  readonly baseline?: { readonly headSha: string | null; readonly porcelain: readonly string[] };
}

export interface TaskRunState {
  readonly round: number;
  readonly order: readonly string[];
  readonly tasks: readonly TaskRecord[];
  readonly failurePolicy: "continue";
}

/** Removed relative to dsh: stopReason, childSessionId, replanTrigger, structuredFallback, toolCalls, toolFailures, verify.snippet (M10b). */
export interface TaskResultSummary {
  readonly id: string;
  readonly title: string;
  readonly mode: TaskMode;
  readonly status: TaskStatus;
  readonly durationMs?: number;
  readonly filesChanged: readonly string[];
  readonly verify: { readonly cmd: string; readonly passed: boolean | null };
  readonly summary: string;
  readonly error: string | null;
  readonly blockedBy?: string;
  readonly scopeViolations: readonly string[];
}

export type TaskUpdate =
  | { readonly id: string; readonly status: "running" }
  | {
      readonly id: string;
      readonly status: "completed";
      readonly summary?: string;
      readonly verifyPassed?: boolean;
      readonly filesChanged?: readonly string[];
    }
  | {
      readonly id: string;
      readonly status: "failed";
      readonly error: string;
      readonly summary?: string;
      readonly filesChanged?: readonly string[];
    };
