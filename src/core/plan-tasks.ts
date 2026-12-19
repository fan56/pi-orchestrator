/**
 * Static validation of the Planner's structured task graph: id grammar,
 * field lengths, write-scope safety, dependency integrity (self / dangling /
 * cycles) and concurrency conflict checks between unordered task pairs.
 *
 * Pure module: zero Pi / TUI / Node runtime dependencies, no I/O. Runs before
 * any task is committed to the ledger, so a malformed handoff never reaches
 * execution. Pi-adapted from `dsh-orchestrator/src/plan-validator.ts` with two
 * deliberate differences: there is no `parallelizable` verdict (pi executes
 * tasks serially) and `mode: "subagent"` is accepted and normalized to inline
 * instead of being the default parallel mode.
 */

import {
  MAX_PLAN_TASKS,
  TASK_ID_RE,
  TASK_INSTRUCTION_MAX_CHARS,
  TASK_TITLE_MAX_CHARS,
  TASK_VERIFY_MAX_CHARS,
} from "./task-types.ts";
import type { PlanTaskSpec } from "./task-types.ts";

const GLOB_CHAR_RE = /[*?[\]{}]/;
const TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

export interface PlanValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  maxWaveWidth: number;
  order: string[];
}

export interface PlanValidationOptions {
  dependencyAnalysis?: string;
  requireDependencyAnalysis?: boolean;
}

/** Normalize a declared write path or directory prefix into POSIX form. */
export function normalizeScopePath(raw: string): string {
  let normalized = raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (normalized === "") {
    // "" here means either empty input (stays "") or the input was only
    // "./" prefixes — the whole repository, normalized to "." so that
    // pathsOverlap treats it as overlapping everything (matches the
    // ledger's matchesEntry, where "" and "." are both repo-wide).
    return raw.trim() === "" ? "" : ".";
  }
  if (normalized === ".") return ".";
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function hasGlob(value: string): boolean {
  return GLOB_CHAR_RE.test(value);
}

function globStaticPrefix(pattern: string): string {
  const parts = pattern.split("/");
  const prefix: string[] = [];
  for (const part of parts) {
    if (hasGlob(part)) break;
    prefix.push(part);
  }
  return prefix.join("/");
}

/** True when two normalized write paths/prefixes/globs can touch the same file. */
export function pathsOverlap(rawA: string, rawB: string): boolean {
  const a = normalizeScopePath(rawA);
  const b = normalizeScopePath(rawB);
  if (a === "" || b === "") return false;
  if (a === "." || b === ".") return true;
  if (a === b) return true;

  const aGlob = hasGlob(a);
  const bGlob = hasGlob(b);
  if (!aGlob && !bGlob) {
    return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  }

  const rootOnlyA = aGlob && !a.includes("/") && !a.includes("**");
  const rootOnlyB = bGlob && !b.includes("/") && !b.includes("**");
  if (rootOnlyA && !bGlob) return !b.includes("/");
  if (rootOnlyB && !aGlob) return !a.includes("/");
  if (rootOnlyA && rootOnlyB) return true;

  const prefixA = aGlob ? globStaticPrefix(a) : a;
  const prefixB = bGlob ? globStaticPrefix(b) : b;
  if (prefixA === "" || prefixB === "") return true;
  if (prefixA === prefixB) return true;
  return prefixA.startsWith(`${prefixB}/`) || prefixB.startsWith(`${prefixA}/`);
}

function findCyclePath(
  ids: readonly string[],
  dependentsByDep: ReadonlyMap<string, readonly string[]>,
  remaining: ReadonlySet<string>,
): string[] {
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const dfs = (node: string): string[] | undefined => {
    color.set(node, 1);
    stack.push(node);
    for (const next of dependentsByDep.get(node) ?? []) {
      if (!remaining.has(next)) continue;
      const state = color.get(next) ?? 0;
      if (state === 1) {
        const idx = stack.indexOf(next);
        return [...stack.slice(idx), next];
      }
      if (state === 0) {
        const found = dfs(next);
        if (found !== undefined) return found;
      }
    }
    stack.pop();
    color.set(node, 2);
    return undefined;
  };
  for (const id of ids) {
    if (!remaining.has(id) || (color.get(id) ?? 0) !== 0) continue;
    const cycle = dfs(id);
    if (cycle !== undefined) return cycle;
  }
  return [];
}

/**
 * Validate a structured task DAG before committing a Planner handoff.
 * `mode: "subagent"` is accepted and treated exactly like "inline" (pi has no
 * subagents); any other mode value is rejected.
 */
export function validatePlanTasks(
  tasks: readonly PlanTaskSpec[],
  options: PlanValidationOptions = {},
): PlanValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!Array.isArray(tasks) || tasks.length === 0) {
    return {
      ok: false,
      errors: ["tasks must be a non-empty array when provided"],
      warnings,
      maxWaveWidth: 0,
      order: [],
    };
  }
  if (tasks.length > MAX_PLAN_TASKS) {
    errors.push(`tasks length ${tasks.length} exceeds maximum ${MAX_PLAN_TASKS}`);
  }
  if (
    options.requireDependencyAnalysis &&
    tasks.length >= 2 &&
    (options.dependencyAnalysis?.trim() ?? "") === ""
  ) {
    errors.push("dependencyAnalysis must be non-empty when handing off 2 or more structured tasks");
  }

  const byId = new Map<string, PlanTaskSpec>();
  const ids: string[] = [];

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i]!;
    if (typeof task !== "object" || task === null) {
      errors.push(`tasks[${i}] must be an object`);
      continue;
    }
    const label = typeof task.id === "string" && task.id !== "" ? `task "${task.id}"` : `tasks[${i}]`;
    if (typeof task.id !== "string" || !TASK_ID_RE.test(task.id)) {
      errors.push(`${label} id must match ${TASK_ID_RE.source}`);
    } else if (byId.has(task.id)) {
      errors.push(`duplicate task id "${task.id}"`);
    } else {
      byId.set(task.id, task);
      ids.push(task.id);
    }

    const title = typeof task.title === "string" ? task.title.trim() : "";
    if (title === "") errors.push(`${label} title must be non-empty`);
    else if (title.length > TASK_TITLE_MAX_CHARS) {
      errors.push(`${label} title exceeds ${TASK_TITLE_MAX_CHARS} characters`);
    }

    const instruction = typeof task.instruction === "string" ? task.instruction.trim() : "";
    if (instruction === "") errors.push(`${label} instruction must be non-empty`);
    else if (instruction.length > TASK_INSTRUCTION_MAX_CHARS) {
      errors.push(`${label} instruction exceeds ${TASK_INSTRUCTION_MAX_CHARS} characters`);
    }

    const verify = typeof task.verify === "string" ? task.verify.trim() : "";
    if (verify === "") errors.push(`${label} verify must be non-empty`);
    else if (verify.length > TASK_VERIFY_MAX_CHARS) {
      errors.push(`${label} verify exceeds ${TASK_VERIFY_MAX_CHARS} characters`);
    }

    if (task.mode !== undefined && task.mode !== "subagent" && task.mode !== "inline") {
      errors.push(`${label} mode must be "inline" or "subagent"`);
    }

    if (!Array.isArray(task.dependsOn)) {
      errors.push(`${label} dependsOn must be an array`);
    }
    if (!Array.isArray(task.writes)) {
      errors.push(`${label} writes must be an array`);
    } else {
      for (const writePath of task.writes) {
        if (typeof writePath !== "string" || writePath.trim() === "") {
          errors.push(`${label} writes entries must be non-empty strings`);
        } else if (TRAVERSAL_RE.test(writePath)) {
          errors.push(`${label} write path "${writePath}" must not contain ".." traversal`);
        }
      }
      if (task.writes.length === 0 && instruction !== "" && instruction.length < 40) {
        warnings.push(`${label} is a short read-only task (<40 chars); consider merging into another step`);
      }
    }
  }

  // Stop before graph checks if basic structure/ids are invalid.
  if (errors.length > 0) {
    return { ok: false, errors, warnings, maxWaveWidth: 0, order: [] };
  }

  const inDegree = new Map<string, number>();
  const dependentsByDep = new Map<string, string[]>();
  for (const id of ids) {
    inDegree.set(id, 0);
    dependentsByDep.set(id, []);
  }

  for (const task of tasks) {
    const seenDeps = new Set<string>();
    for (const dep of task.dependsOn) {
      if (dep === task.id) {
        errors.push(`task "${task.id}" cannot depend on itself`);
        continue;
      }
      if (!byId.has(dep)) {
        errors.push(`task "${task.id}" depends on unknown task "${dep}"`);
        continue;
      }
      if (seenDeps.has(dep)) continue;
      seenDeps.add(dep);
      inDegree.set(task.id, (inDegree.get(task.id) ?? 0) + 1);
      dependentsByDep.get(dep)!.push(task.id);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, maxWaveWidth: 0, order: [] };
  }

  // Kahn's topological sort.
  const queue: string[] = [];
  for (const id of ids) {
    if ((inDegree.get(id) ?? 0) === 0) queue.push(id);
  }
  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    for (const next of dependentsByDep.get(current) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (order.length < ids.length) {
    const remaining = new Set(ids.filter((id) => !order.includes(id)));
    const cycle = findCyclePath(ids, dependentsByDep, remaining);
    const desc = cycle.length > 0 ? cycle.join(" -> ") : [...remaining].join(", ");
    errors.push(`dependency cycle detected: ${desc}`);
    return { ok: false, errors, warnings, maxWaveWidth: 0, order: [] };
  }

  // Transitive ancestor sets for concurrency conflict checks, plus wave levels.
  const ancestors = new Map<string, Set<string>>();
  const waveLevel = new Map<string, number>();
  const waveCounts = new Map<number, number>();
  for (const id of order) {
    const task = byId.get(id)!;
    const anc = new Set<string>();
    let level = 0;
    for (const dep of task.dependsOn) {
      anc.add(dep);
      for (const upper of ancestors.get(dep) ?? []) anc.add(upper);
      level = Math.max(level, (waveLevel.get(dep) ?? 0) + 1);
    }
    ancestors.set(id, anc);
    waveLevel.set(id, level);
    waveCounts.set(level, (waveCounts.get(level) ?? 0) + 1);
  }

  // Check every unordered pair that has no dependency path between them.
  for (let i = 0; i < ids.length; i++) {
    const a = byId.get(ids[i]!)!;
    for (let j = i + 1; j < ids.length; j++) {
      const b = byId.get(ids[j]!)!;
      const ordered = ancestors.get(a.id)!.has(b.id) || ancestors.get(b.id)!.has(a.id);
      if (ordered) continue;

      for (const wa of a.writes) {
        for (const wb of b.writes) {
          if (pathsOverlap(wa, wb)) {
            errors.push(
              `concurrent write conflict between "${a.id}" (${wa}) and "${b.id}" (${wb}); add dependsOn or narrow writes`,
            );
          }
        }
      }

      const resA = new Set((a.sharedResources ?? []).map((r) => r.trim()).filter(Boolean));
      for (const rawRes of b.sharedResources ?? []) {
        const res = rawRes.trim();
        if (res !== "" && resA.has(res)) {
          errors.push(
            `concurrent sharedResource "${res}" conflict between "${a.id}" and "${b.id}"; add dependsOn or remove overlap`,
          );
        }
      }
    }
  }

  // Anti-over-splitting: more than one task all targeting the exact same
  // single non-glob file — the plan should have been one task (pi-specific:
  // no subagent mode, so the check covers every task regardless of `mode`).
  if (
    tasks.length > 1 &&
    tasks.every((t) => t.writes.length === 1 && !hasGlob(normalizeScopePath(t.writes[0]!)))
  ) {
    const uniqueTargets = new Set(tasks.map((t) => normalizeScopePath(t.writes[0]!)));
    if (uniqueTargets.size === 1) {
      errors.push(
        `over-split single-file plan: all ${tasks.length} tasks write only to "${[...uniqueTargets][0]}"; merge into one task or omit tasks`,
      );
    }
  }

  const maxWaveWidth = Math.max(0, ...waveCounts.values());

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    maxWaveWidth,
    order,
  };
}
