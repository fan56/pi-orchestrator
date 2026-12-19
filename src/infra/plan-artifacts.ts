/**
 * Task-graph artifacts persisted under the agent directory: the planner's
 * structured DAG (`plan-<round>.tasks.json`) and the executor's per-task
 * results (`results-<round>.json`), written to
 * `<agentDir>/pi-orchestrator-plans/<sanitized sessionId>/` so a finished
 * session can be read back.
 *
 * Allowed runtime dependencies: Node built-ins only. The agent directory is
 * resolved exactly like `src/infra/config-store.ts` (`PI_CODING_AGENT_DIR`
 * with `~` expansion, else `~/.pi/agent`); passing `agentDir` explicitly
 * keeps every unit test isolated.
 *
 * Session ids are host-assigned and not guaranteed to be filesystem-safe, so
 * every character outside `A-Za-z0-9._-` collapses to `-` and the result is
 * capped at 64 characters. The mapping is stable: the same input always
 * resolves to the same directory.
 *
 * Nothing here throws into the caller: a read-only directory, a planted
 * symlink or a non-serializable payload makes the write return `null` and
 * the loop continue without the record. Writes go through a private temp
 * file + `rename`, so a reader (or a concurrent writer for the same round)
 * never observes a half-written file.
 */

import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { randomBytes } from "node:crypto";

import type { PlanTaskSpec, TaskResultSummary } from "../core/task-types.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Plans root under the agent directory, shared by all sessions. */
const PLANS_ROOT_DIR = "pi-orchestrator-plans";

/**
 * The sanitized session directory name is capped at 64 characters: a very
 * long id would otherwise fail every write with ENAMETOOLONG. Truncation can
 * map two distinct long ids to the same directory (no hash suffix by design —
 * accepted collision risk, ids are host-generated).
 */
const SESSION_DIR_MAX_CHARS = 64;

/** Fallback directory name when sanitization collapses an id to nothing. */
const SESSION_DIR_FALLBACK = "session";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Collapse a session id to a stable, filesystem-safe directory name: every
 * character outside `A-Za-z0-9._-` becomes `-`, leading dots are stripped
 * (so the directory is never hidden), the result is capped at
 * {@link SESSION_DIR_MAX_CHARS} characters, and an empty result falls back to
 * `session`.
 */
function sanitizedSessionDirName(sessionId: string): string {
  const safe = sessionId
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^\.+/, "")
    .slice(0, SESSION_DIR_MAX_CHARS);
  return safe === "" ? SESSION_DIR_FALLBACK : safe;
}

function expandTilde(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

/** Same resolution as `getAgentDir()`: env override first, then `~/.pi/agent`. */
function resolveAgentDir(agentDir?: string): string {
  const explicit = agentDir !== undefined && agentDir !== "" ? expandTilde(agentDir) : undefined;
  if (explicit !== undefined) return explicit;
  const envDir = process.env.PI_CODING_AGENT_DIR;
  if (envDir !== undefined && envDir !== "") return expandTilde(envDir);
  return join(homedir(), ".pi", "agent");
}

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

/**
 * Directory holding one session's task-graph artifacts:
 * `<agentDir>/pi-orchestrator-plans/<sanitized sessionId>`. Pure path
 * computation — no filesystem access, never fails.
 */
export function planArtifactsDir(sessionId: string, agentDir?: string): string {
  const id = typeof sessionId === "string" ? sessionId : "";
  return join(resolveAgentDir(agentDir), PLANS_ROOT_DIR, sanitizedSessionDirName(id));
}

/**
 * Write the planner's structured task DAG for `round` to
 * `plan-<round>.tasks.json`. Returns the written path, or `null` when the
 * write failed (read-only directory, symlink escape, non-serializable
 * payload, invalid round). Never throws.
 */
export function writePlanTasks(
  sessionId: string,
  round: number,
  tasks: readonly PlanTaskSpec[],
  agentDir?: string,
): string | null {
  return writeArtifact(sessionId, round, `plan-${round}.tasks.json`, tasks, agentDir);
}

/**
 * Write the executor's per-task results for `round` to
 * `results-<round>.json`. Returns the written path, or `null` when the write
 * failed. Never throws.
 */
export function writeTaskResults(
  sessionId: string,
  round: number,
  results: readonly TaskResultSummary[],
  agentDir?: string,
): string | null {
  return writeArtifact(sessionId, round, `results-${round}.json`, results, agentDir);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function isNotFound(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Whether `path` is absent (and may be created) or an existing real
 * directory. A symlink — or any non-directory — makes this `false`, so a
 * planted link is rejected before anything is written through it.
 */
function isWritableDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch (error: unknown) {
    return isNotFound(error);
  }
}

/**
 * Atomically write one artifact: create the session directory, refuse a
 * symlink-planted path that resolves outside the real agent directory, then
 * write a private temp file and `rename` it over the target.
 */
function writeArtifact(
  sessionId: string,
  round: number,
  fileName: string,
  payload: unknown,
  agentDir?: string,
): string | null {
  let temporaryPath: string | null = null;
  try {
    if (typeof sessionId !== "string" || !Number.isSafeInteger(round) || round < 0) return null;

    // Serialize first: a non-serializable payload must not leave any
    // directory behind.
    const body = `${JSON.stringify(payload, null, 2)}\n`;
    const rootDir = resolveAgentDir(agentDir);
    const sessionDir = join(rootDir, PLANS_ROOT_DIR, sanitizedSessionDirName(sessionId));
    // Refuse planted symlinks before creating anything, so a hostile
    // `pi-orchestrator-plans` or session symlink cannot even receive the
    // intermediate directories.
    if (!isWritableDir(join(rootDir, PLANS_ROOT_DIR)) || !isWritableDir(sessionDir)) return null;
    mkdirSync(sessionDir, { recursive: true });
    // After mkdir, resolve any symlink along the path: a planted
    // `pi-orchestrator-plans` or session symlink must not redirect the
    // writes outside the real agent directory.
    const realSession = realpathSync(sessionDir);
    const realRoot = realpathSync(rootDir);
    if (realSession !== realRoot && !realSession.startsWith(realRoot + sep)) return null;

    const target = join(sessionDir, fileName);
    // Single exclusive create avoids a same-name race and keeps the temp
    // file private from the first byte written.
    temporaryPath = join(sessionDir, `.${fileName}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    const descriptor = openSync(temporaryPath, "wx", 0o600);
    try {
      writeFileSync(descriptor, body, "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporaryPath, target);
    temporaryPath = null;
    return target;
  } catch {
    if (temporaryPath !== null) {
      try {
        unlinkSync(temporaryPath);
      } catch {
        // Cleanup is best-effort; the target was never touched.
      }
    }
    return null;
  }
}
