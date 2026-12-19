/**
 * Serial task ledger: the pure state machine and write-scope bookkeeping for
 * the orchestrated Executor phase (synced from dsh-orchestrator v1.8.1).
 *
 * Every function is pure — it takes an immutable `TaskRunState` and returns a
 * new one. No I/O, no module-level mutable state; the only clock read is
 * `Date.now()` inside `applyTaskUpdate` (settlement takes `now` explicitly so
 * tests stay deterministic). The hooks work package drives
 * `startTaskRun` -> `applyTaskUpdate`... -> `settleTaskRun` per round and
 * renders `taskResultsOf` output through `src/core/prompts.ts`.
 *
 * pi differences from dsh (design M10/M11):
 * - Write-scope breaches are recorded on the running task (`scopeViolations`)
 *   instead of denying the tool call: the Executor runs inline with the full
 *   toolset, so the ledger only keeps evidence.
 * - `writes: []` marks a read-only task: every call to a write tool is
 *   recorded as a violation (dsh denies up front).
 * - A failed task cascades `blocked` onto its transitive pending dependents,
 *   each with `blockedBy` set to its first not-yet-completed dependency;
 *   `failurePolicy` is fixed to `"continue"`, everything else keeps running.
 * - `settleTaskRun` closes the round: pending tasks with an uncompleted
 *   dependency become `blocked`, the rest `cancelled`; running tasks become
 *   `cancelled`. Calling it again on a settled run is a no-op.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";

import { TASK_ERROR_MAX_CHARS, TASK_SUMMARY_MAX_CHARS } from "./task-types.ts";
import type {
  PlanTaskSpec,
  TaskRecord,
  TaskResultSummary,
  TaskRunState,
  TaskUpdate,
} from "./task-types.ts";

// ---------------------------------------------------------------------------
// Write tools (mirrors dsh-orchestrator src/write-scope-guard.ts WRITE_TOOLS)
// ---------------------------------------------------------------------------

/** Tools whose invocations mutate workspace files via path args or patch headers. */
const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "apply_patch",
  "str_replace_editor",
  "multi_edit",
  "delete_file",
  "rm",
  "notebook_edit",
]);

const PATH_ARG_KEYS: readonly string[] = [
  "path",
  "file_path",
  "filePath",
  "target_file",
  "TargetFile",
  "filename",
  "file",
  "destination",
  "to",
];
const PATH_LIST_ARG_KEYS: readonly string[] = ["paths", "files", "targets"];
const PATCH_ARG_KEYS: readonly string[] = ["patch", "input", "diff", "content"];
const PATCH_PATH_RE = /^\*\*\*\s+(?:(?:Add|Update|Delete)\s+File|Move\s+to):\s*(.+)$/gm;

/** dsh caps the reported `filesChanged` list at 20 entries. */
const MAX_FILES_CHANGED = 20;

function addStringTarget(out: string[], value: unknown): void {
  if (typeof value === "string" && value.trim() !== "") {
    out.push(value.trim());
  }
}

/**
 * Extract target file paths from a mutating tool's arguments; returns `[]`
 * for any non-write tool. Mirrors dsh `extractWriteTargets`: single-value
 * path keys, list-valued keys, plus `apply_patch` patch-header paths.
 */
export function extractWriteTargets(toolName: string, args: unknown): readonly string[] {
  if (!WRITE_TOOLS.has(toolName)) return [];
  if (typeof args !== "object" || args === null) return [];
  const record = args as Record<string, unknown>;
  const targets: string[] = [];

  for (const key of PATH_ARG_KEYS) {
    addStringTarget(targets, record[key]);
  }
  for (const key of PATH_LIST_ARG_KEYS) {
    const list = record[key];
    if (Array.isArray(list)) {
      for (const item of list) addStringTarget(targets, item);
    }
  }
  if (toolName === "apply_patch") {
    for (const key of PATCH_ARG_KEYS) {
      const raw = record[key];
      if (typeof raw !== "string") continue;
      for (const match of raw.matchAll(PATCH_PATH_RE)) {
        addStringTarget(targets, match[1]);
      }
    }
  }
  return [...new Set(targets)];
}

// ---------------------------------------------------------------------------
// Path scope matching (mirrors dsh write-scope-guard.ts + plan-validator.ts;
// `normalizeScopePath` lives in plan-tasks.ts after WP-02 — duplicated here
// because that module is not a dependency of this work package)
// ---------------------------------------------------------------------------

/** Normalize a declared write path or directory prefix into POSIX form. */
function normalizeScopePath(raw: string): string {
  let normalized = raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (normalized === "" || normalized === ".") return normalized === "." ? "." : "";
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function globToRegex(pattern: string): RegExp {
  let regex = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  regex += "$";
  return new RegExp(regex);
}

function matchesEntry(relPosix: string, absResolved: string, rawEntry: string): boolean {
  const trimmed = rawEntry.trim();
  if (trimmed === "") return false;
  if (isAbsolute(trimmed)) {
    const normAbs = normalizeScopePath(resolve(trimmed).split(sep).join("/"));
    const normTarget = normalizeScopePath(absResolved.split(sep).join("/"));
    if (/[*?[\]]/.test(normAbs)) return globToRegex(normAbs).test(normTarget);
    return normTarget === normAbs || normTarget.startsWith(`${normAbs}/`);
  }
  const entry = normalizeScopePath(trimmed);
  if (entry === "" || entry === ".") return true;
  if (/[*?[\]]/.test(entry)) {
    return globToRegex(entry).test(relPosix);
  }
  return relPosix === entry || relPosix.startsWith(`${entry}/`);
}

/** True when `target` resolves within `cwd` and matches at least one writes entry. */
function isPathWithinScope(target: string, cwd: string, writes: readonly string[]): boolean {
  if (writes.length === 0) return false;
  const root = resolve(cwd);
  const resolved = resolve(root, target);
  const rel = relative(root, resolved);
  const relPosix = rel === "" ? "." : rel.split(sep).join("/");
  const escaped = relPosix === ".." || relPosix.startsWith("../") || isAbsolute(rel);
  if (escaped) {
    return writes.some((entry) => isAbsolute(entry.trim()) && matchesEntry(relPosix, resolved, entry));
  }
  return writes.some((entry) => matchesEntry(relPosix, resolved, entry));
}

// ---------------------------------------------------------------------------
// Run lifecycle
// ---------------------------------------------------------------------------

function initialRecord(spec: PlanTaskSpec): TaskRecord {
  return {
    id: spec.id,
    title: spec.title,
    dependsOn: [...spec.dependsOn],
    writes: [...spec.writes],
    // pi has no subagents; dsh's "subagent" is normalized to "inline" during
    // plan validation (WP-02) and again here for direct callers.
    mode: "inline",
    status: "pending",
    verifyCmd: spec.verify,
    filesChanged: [],
    scopeViolations: [],
  };
}

/**
 * Open a fresh run for one round. Records are laid out in `order` (specs not
 * mentioned in `order` are appended in input order as a defensive fallback).
 */
export function startTaskRun(
  tasks: readonly PlanTaskSpec[],
  order: readonly string[],
  round: number,
): TaskRunState {
  const byId = new Map(tasks.map((spec) => [spec.id, spec] as const));
  const seen = new Set<string>();
  const ordered: PlanTaskSpec[] = [];
  for (const id of order) {
    const spec = byId.get(id);
    if (spec === undefined || seen.has(id)) continue;
    seen.add(id);
    ordered.push(spec);
  }
  for (const spec of tasks) {
    if (!seen.has(spec.id)) {
      seen.add(spec.id);
      ordered.push(spec);
    }
  }
  return {
    round,
    order: [...order],
    tasks: ordered.map((spec) => initialRecord(spec)),
    failurePolicy: "continue",
  };
}

// ---------------------------------------------------------------------------
// Task updates (the orchestrator_task_update state machine)
// ---------------------------------------------------------------------------

export interface TaskUpdateOutcome {
  readonly run: TaskRunState;
  /** Non-null reason when the update was not applied. */
  readonly rejected?: string;
}

function statusByIdOf(run: TaskRunState): Map<string, TaskRecord["status"]> {
  return new Map(run.tasks.map((task) => [task.id, task.status] as const));
}

/** First dependency (in `dependsOn` order) that is not `completed`. */
function firstUncompletedDependency(
  task: TaskRecord,
  statuses: ReadonlyMap<string, TaskRecord["status"]>,
): string | undefined {
  return task.dependsOn.find((dep) => statuses.get(dep) !== "completed");
}

function dependencyGateRejection(
  task: TaskRecord,
  update: TaskUpdate,
  statuses: ReadonlyMap<string, TaskRecord["status"]>,
): string | undefined {
  const uncompleted = firstUncompletedDependency(task, statuses);
  if (uncompleted === undefined) return undefined;
  const state = statuses.get(uncompleted) ?? "unknown";
  return `task "${update.id}" cannot reach "${update.status}": dependency "${uncompleted}" is ${state}`;
}

function capText(raw: string | undefined, max: number): string | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  if (text === "") return undefined;
  return text.length > max ? text.slice(0, max) : text;
}

function normalizeFilesChanged(raw: readonly string[] | undefined): readonly string[] {
  if (raw === undefined) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed === "" || out.includes(trimmed)) continue;
    out.push(trimmed);
  }
  return out.slice(0, MAX_FILES_CHANGED);
}

function durationMsOf(record: TaskRecord, finishedAt: number): number | undefined {
  if (record.startedAt === undefined) return undefined;
  return Math.max(0, finishedAt - record.startedAt);
}

function replaceTask(run: TaskRunState, index: number, record: TaskRecord): TaskRunState {
  const tasks = run.tasks.slice();
  tasks[index] = record;
  return { ...run, tasks };
}

/** Dependents index: dep id -> ids that list it in `dependsOn`. */
function dependentsMapOf(run: TaskRunState): Map<string, string[]> {
  const dependents = new Map<string, string[]>();
  for (const task of run.tasks) {
    for (const dep of task.dependsOn) {
      const bucket = dependents.get(dep);
      if (bucket === undefined) dependents.set(dep, [task.id]);
      else bucket.push(task.id);
    }
  }
  return dependents;
}

/**
 * After a failure, every still-pending transitive dependent becomes `blocked`
 * with `blockedBy` = its first not-completed dependency. Mirrors dsh
 * `cascadeBlock`; tasks that are not pending keep their status.
 */
function cascadeBlock(run: TaskRunState, failedId: string): TaskRunState {
  const dependents = dependentsMapOf(run);
  const statuses = statusByIdOf(run);
  const visited = new Set<string>([failedId]);
  const queue = [...(dependents.get(failedId) ?? [])];
  const blocked = new Map<string, TaskRecord>();

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const current = run.tasks.find((task) => task.id === id);
    if (current === undefined) continue;
    if (current.status === "pending") {
      const blockedBy = firstUncompletedDependency(current, statuses) ?? failedId;
      blocked.set(id, { ...current, status: "blocked", blockedBy });
    }
    const children = dependents.get(id);
    if (children !== undefined) queue.push(...children);
  }
  if (blocked.size === 0) return run;
  return { ...run, tasks: run.tasks.map((task) => blocked.get(task.id) ?? task) };
}

/**
 * Apply one orchestrator task update. Legal transitions are the state machine
 * `pending -> running -> completed | failed`; anything else (unknown id,
 * illegal transition, dependencies not all completed) is rejected with a
 * reason and the run is returned unchanged.
 */
export function applyTaskUpdate(run: TaskRunState, update: TaskUpdate): TaskUpdateOutcome {
  const index = run.tasks.findIndex((task) => task.id === update.id);
  if (index < 0) {
    return { run, rejected: `unknown task id "${update.id}"` };
  }
  const current = run.tasks[index]!;
  const statuses = statusByIdOf(run);

  if (update.status === "running") {
    if (current.status !== "pending") {
      return { run, rejected: `task "${current.id}" cannot start from status "${current.status}"` };
    }
    const gate = dependencyGateRejection(current, update, statuses);
    if (gate !== undefined) return { run, rejected: gate };
    return {
      run: replaceTask(run, index, { ...current, status: "running", startedAt: Date.now() }),
    };
  }

  if (current.status !== "running") {
    return { run, rejected: `task "${current.id}" cannot finish from status "${current.status}"` };
  }
  const gate = dependencyGateRejection(current, update, statuses);
  if (gate !== undefined) return { run, rejected: gate };

  const finishedAt = Date.now();
  const durationMs = durationMsOf(current, finishedAt);
  const filesChanged = update.filesChanged === undefined
    ? current.filesChanged
    : normalizeFilesChanged(update.filesChanged);

  if (update.status === "completed") {
    const summary = capText(update.summary, TASK_SUMMARY_MAX_CHARS);
    return {
      run: replaceTask(run, index, {
        ...current,
        status: "completed",
        finishedAt,
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(summary === undefined ? {} : { summary }),
        ...(update.verifyPassed === undefined ? {} : { verifyPassed: update.verifyPassed }),
        filesChanged,
      }),
    };
  }

  // failed
  const error = capText(update.error, TASK_ERROR_MAX_CHARS) ?? "task failed";
  const summary = capText(update.summary, TASK_SUMMARY_MAX_CHARS);
  const failed: TaskRecord = {
    ...current,
    status: "failed",
    finishedAt,
    ...(durationMs === undefined ? {} : { durationMs }),
    error,
    ...(summary === undefined ? {} : { summary }),
    verifyPassed: false,
    filesChanged,
  };
  return { run: cascadeBlock(replaceTask(run, index, failed), current.id) };
}

// ---------------------------------------------------------------------------
// Settlement
// ---------------------------------------------------------------------------

/**
 * Close the round: pending tasks with an uncompleted dependency become
 * `blocked` (blockedBy = first uncompleted dependency), the remaining pending
 * become `cancelled`, running tasks become `cancelled`. Idempotent: a settled
 * run is returned unchanged (same reference).
 */
export function settleTaskRun(run: TaskRunState, now: number): TaskRunState {
  const statuses = statusByIdOf(run);
  let changed = false;
  const tasks = run.tasks.map((task): TaskRecord => {
    if (task.status === "pending") {
      changed = true;
      const blockedBy = firstUncompletedDependency(task, statuses);
      if (blockedBy !== undefined) return { ...task, status: "blocked", blockedBy };
      return { ...task, status: "cancelled", finishedAt: now };
    }
    if (task.status === "running") {
      changed = true;
      const durationMs = durationMsOf(task, now);
      return {
        ...task,
        status: "cancelled",
        finishedAt: now,
        ...(durationMs === undefined ? {} : { durationMs }),
      };
    }
    return task;
  });
  if (!changed) return run;
  return { ...run, tasks };
}

// ---------------------------------------------------------------------------
// Results view
// ---------------------------------------------------------------------------

function defaultErrorOf(task: TaskRecord): string | null {
  switch (task.status) {
    case "completed":
    case "pending":
    case "running":
      return null;
    case "failed":
      return task.error ?? "task failed";
    case "blocked":
      return task.error ?? `blocked by ${task.blockedBy ?? "an upstream failure"}`;
    case "cancelled":
      return task.error ?? "cancelled";
  }
}

function defaultSummaryOf(task: TaskRecord, error: string | null): string {
  switch (task.status) {
    case "completed":
      return "completed";
    case "blocked":
      return `Blocked by "${task.blockedBy ?? "an upstream failure"}"`;
    case "failed":
      return error ?? "task failed";
    case "cancelled":
      return "cancelled";
    case "pending":
    case "running":
      return "";
  }
}

/**
 * Render the run as result summaries (the shape the prompts module formats
 * into the state notice). Field defaults follow dsh: unknown verify outcome is
 * `null`, blocked/failed/cancelled get short English fallback texts.
 */
export function taskResultsOf(run: TaskRunState): readonly TaskResultSummary[] {
  return run.tasks.map((task) => {
    const error = defaultErrorOf(task);
    return {
      id: task.id,
      title: task.title,
      mode: task.mode,
      status: task.status,
      ...(task.durationMs === undefined ? {} : { durationMs: task.durationMs }),
      filesChanged: task.filesChanged,
      verify: { cmd: task.verifyCmd, passed: task.verifyPassed ?? null },
      summary: task.summary ?? defaultSummaryOf(task, error),
      error,
      ...(task.blockedBy === undefined ? {} : { blockedBy: task.blockedBy }),
      scopeViolations: task.scopeViolations,
    };
  });
}

// ---------------------------------------------------------------------------
// Write-scope recording (record-only; dsh denies, pi keeps evidence)
// ---------------------------------------------------------------------------

/**
 * Write-scope breaches of one tool call against the currently running task.
 * Never throws and never denies: callers append the returned strings to the
 * task's `scopeViolations`. A read-only task (`writes: []`) records every
 * write-tool call; with a declared scope only out-of-scope extracted targets
 * are recorded. No running task, non-write tool, or unextractable target
 * yields `[]`.
 */
export function scopeViolationsOf(
  run: TaskRunState | null,
  toolName: string,
  args: unknown,
  cwd: string,
): readonly string[] {
  if (run === null || !WRITE_TOOLS.has(toolName)) return [];
  const active = run.tasks.find((task) => task.status === "running");
  if (active === undefined) return [];

  if (active.writes.length === 0) {
    return [`task "${active.id}" is read-only (writes: []); write call "${toolName}" recorded as a scope violation`];
  }

  const targets = extractWriteTargets(toolName, args);
  const violations: string[] = [];
  for (const target of targets) {
    if (!isPathWithinScope(target, cwd, active.writes)) {
      violations.push(
        `task "${active.id}" attempted "${toolName}" on "${target}" outside allowed write scope [${active.writes.join(", ")}]`,
      );
    }
  }
  return [...new Set(violations)];
}
