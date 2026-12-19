/**
 * Atomic, revision-fenced persistence for `pi-orchestrator.json`.
 *
 * Allowed runtime dependencies: Node built-ins only. The optional
 * `getAgentDir` export exists in `@earendil-works/pi-coding-agent`'s
 * declarations but the package is a peer dep and is not resolvable from this
 * standalone workspace at test time; the default path below reproduces its
 * semantics exactly (`PI_CODING_AGENT_DIR` with `~` expansion, else
 * `~/.pi/agent`). Supplying `configPath` keeps every unit test isolated.
 *
 * No module-level mutable state: the mtime+size cache lives on the instance.
 */

import {
  closeSync,
  copyFileSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

import {
  DEFAULT_ORCHESTRATOR_CONFIG,
  normalizeOrchestratorConfigFile,
  parseOrchestratorConfigFile,
} from "../core/schema.ts";
import { normalizePlannerExtraTools } from "../core/policy.ts";
import type { OrchestratorConfigFile } from "../core/types.ts";

// ---------------------------------------------------------------------------
// Revision and result contracts
// ---------------------------------------------------------------------------

/** Optimistic-lock token: the file's `mtimeMs` + `size` pair. */
export interface ConfigRevision {
  readonly mtimeMs: number;
  readonly size: number;
}

export interface ConfigLoadResult {
  readonly config: OrchestratorConfigFile;
  readonly revision: ConfigRevision | null;
  /** Set once per corrupt file revision; the raw file is never overwritten. */
  readonly warning?: string;
}

export type ConfigSaveResult =
  | { readonly ok: true; readonly revision: ConfigRevision }
  | {
      readonly ok: false;
      readonly conflict: true;
      readonly expected: ConfigRevision | null;
      readonly actual: ConfigRevision | null;
      readonly message: string;
    };

interface CacheEntry {
  readonly stat: ConfigRevision;
  readonly result: ConfigLoadResult;
}

const INVALID_CONFIG_WARNING =
  "Invalid pi-orchestrator.json; using defaults. Fix or save via /orchestrator config.";

const NUMBER_FIELDS = [
  "executorStepCap",
  "toolFailThreshold",
  "maxReviewRounds",
  "decisionTimeoutMs",
  "decisionReviewThreshold",
  "decisionLogRetentionDays",
] as const;
const ROUTE_FIELDS = ["provider", "model", "effort"] as const;
/** New 0.2.0 boolean/enum leaves surfaced by the degradation warning. */
const FLAG_FIELDS = [
  "quotaEnabled",
  "decisionEnabled",
  "decisionClassify",
  "decisionReview",
  "decisionGoal",
  "decisionBackend",
  "decisionModel",
  "decisionReviewMode",
  "askStyle",
] as const;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * P1-9: describe exactly which fields were replaced with defaults so the
 * caller can warn the user, while every other valid field stays in effect.
 */
function degradationWarning(parsed: Record<string, unknown>, config: OrchestratorConfigFile): string {
  const degraded: string[] = [];
  for (const field of ["enabled", "workspaceScoped", ...NUMBER_FIELDS] as const) {
    if (!Object.is(parsed[field], config[field])) degraded.push(field);
  }
  for (const field of FLAG_FIELDS) {
    const raw = parsed[field];
    const effective = config[field];
    // Absent on a 0.1.x file is legal (defaults apply), so only a present
    // field whose value was replaced is reported.
    if (raw !== undefined && !Object.is(raw, effective)) degraded.push(field);
  }
  // `plannerExtraTools` is an array, so `Object.is` cannot compare it; compare
  // content instead. A present-but-illegal value (non-array or non-string
  // element) normalizes to `[]` and is reported.
  const rawPlannerExtraTools = parsed.plannerExtraTools;
  if (
    rawPlannerExtraTools !== undefined &&
    JSON.stringify(rawPlannerExtraTools) !== JSON.stringify(config.plannerExtraTools)
  ) {
    degraded.push("plannerExtraTools");
  }
  const rawCombos = parsed.combos;
  if (rawCombos !== undefined) {
    const combos = config.combos ?? {};
    if (!isRecord(rawCombos)) {
      degraded.push("combos");
    } else {
      for (const key of Object.keys(rawCombos)) {
        if (!Object.prototype.hasOwnProperty.call(combos, key)) degraded.push(`combos.${key}`);
      }
    }
  }
  for (const role of ["planner", "executor"] as const) {
    const raw = parsed[role];
    if (!isRecord(raw)) {
      if (JSON.stringify(raw) !== JSON.stringify(config[role])) degraded.push(role);
      continue;
    }
    for (const field of ROUTE_FIELDS) {
      if (!Object.is(raw[field], config[role][field])) degraded.push(`${role}.${field}`);
    }
  }
  const rawWorkspaces = parsed.workspaces;
  if (!isRecord(rawWorkspaces)) {
    degraded.push("workspaces");
  } else {
    for (const key of Object.keys(rawWorkspaces)) {
      if (!Object.prototype.hasOwnProperty.call(config.workspaces, key)) degraded.push(`workspaces.${key}`);
    }
  }
  const detail = degraded.length === 0 ? "" : `: ${degraded.join(", ")}`;
  return `Invalid field(s) in pi-orchestrator.json were replaced with defaults${detail}. All other valid settings were kept.`;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function revisionOf(stat: Stats): ConfigRevision {
  return { mtimeMs: stat.mtimeMs, size: stat.size };
}

function revisionsEqual(a: ConfigRevision | null, b: ConfigRevision | null): boolean {
  if (a === null || b === null) return a === b;
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function expandTilde(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

/** Same resolution as `getAgentDir()`: env override first, then `~/.pi/agent`. */
function defaultConfigPath(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = envDir !== undefined && envDir !== "" ? expandTilde(envDir) : join(homedir(), ".pi", "agent");
  return join(agentDir, "pi-orchestrator.json");
}

function cloneDefaultConfig(): OrchestratorConfigFile {
  return {
    ...DEFAULT_ORCHESTRATOR_CONFIG,
    planner: { ...DEFAULT_ORCHESTRATOR_CONFIG.planner },
    executor: { ...DEFAULT_ORCHESTRATOR_CONFIG.executor },
    workspaces: {},
    combos: {},
  };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class ConfigStore {
  /** Absolute path of the persisted file (injectable for isolated tests). */
  readonly configPath: string;

  private cached: CacheEntry | null = null;

  constructor(configPath?: string) {
    this.configPath = configPath ?? defaultConfigPath();
  }

  /** Read-through cache keyed by `mtimeMs + size`; never throws on a bad file. */
  load(): ConfigLoadResult {
    let stat: Stats;
    try {
      stat = statSync(this.configPath);
    } catch (error: unknown) {
      if (isNotFound(error)) {
        this.cached = null;
        return { config: cloneDefaultConfig(), revision: null };
      }
      throw error;
    }

    const revision = revisionOf(stat);
    if (this.cached !== null && revisionsEqual(this.cached.stat, revision)) {
      return this.cached.result;
    }

    let raw: string;
    try {
      raw = readFileSync(this.configPath, "utf8");
    } catch (error: unknown) {
      if (isNotFound(error)) {
        this.cached = null;
        return { config: cloneDefaultConfig(), revision: null };
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return this.degrade(revision);
    }
    // Only structural/file-level corruption is backed up and reset. A single
    // out-of-range field keeps every other legal value (architecture §3.3).
    if (!isRecord(parsed) || parsed.version !== 1) return this.degrade(revision);
    const strict = parseOrchestratorConfigFile(parsed);
    const config = strict ?? normalizeOrchestratorConfigFile(parsed);
    let warning = strict !== null ? undefined : degradationWarning(parsed, config);
    // WP-06b: a strict-valid file may still carry names the planner guardrail
    // (`normalizePlannerExtraTools`) drops at use time. Name the count once
    // per revision instead of dropping them silently.
    if (strict !== null && Array.isArray(parsed.plannerExtraTools)) {
      const kept = normalizePlannerExtraTools(parsed.plannerExtraTools);
      const dropped = parsed.plannerExtraTools.length - kept.length;
      if (dropped > 0) {
        warning = `Dropped ${dropped} invalid plannerExtraTools ${
          dropped === 1 ? "entry" : "entries"
        }; see /orchestrator status.`;
      }
    }

    const result: ConfigLoadResult = { config, revision, ...(warning === undefined ? {} : { warning }) };
    this.cached = { stat: revision, result };
    return result;
  }

  /**
   * Optimistically save `nextFile`. A changed disk revision yields a
   * `conflict: true` result and leaves the existing file untouched.
   */
  save(nextFile: OrchestratorConfigFile, expectedRevision: ConfigRevision | null): ConfigSaveResult {
    const actual = this.currentRevision();
    if (!revisionsEqual(actual, expectedRevision)) {
      return {
        ok: false,
        conflict: true,
        expected: expectedRevision,
        actual,
        message: "Configuration changed on disk; reload before saving.",
      };
    }

    const directory = dirname(this.configPath);
    mkdirSync(directory, { recursive: true });
    const temporaryPath = join(
      directory,
      `.${basename(this.configPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );
    const payload = `${JSON.stringify(nextFile, null, 2)}\n`;
    try {
      // Single exclusive create avoids a same-name race and keeps the temp
      // file private from the first byte written.
      const descriptor = openSync(temporaryPath, "wx", 0o600);
      try {
        writeFileSync(descriptor, payload, "utf8");
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      renameSync(temporaryPath, this.configPath);
    } catch (error: unknown) {
      try {
        unlinkSync(temporaryPath);
      } catch {
        // Cleanup is best-effort; the original file was never touched.
      }
      throw error;
    }

    const savedRevision = revisionOf(statSync(this.configPath));
    const result: ConfigLoadResult = { config: nextFile, revision: savedRevision };
    this.cached = { stat: savedRevision, result };
    return { ok: true, revision: savedRevision };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private currentRevision(): ConfigRevision | null {
    try {
      return revisionOf(statSync(this.configPath));
    } catch (error: unknown) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /** Back up the corrupt file once per stat, then serve safe defaults. */
  private degrade(revision: ConfigRevision): ConfigLoadResult {
    try {
      const suffix = `${Date.now()}-${randomBytes(4).toString("hex")}`;
      copyFileSync(this.configPath, `${this.configPath}.corrupt-${suffix}.bak`);
    } catch {
      // A failed backup must not mask the original read error.
    }
    const result: ConfigLoadResult = {
      config: cloneDefaultConfig(),
      revision,
      warning: INVALID_CONFIG_WARNING,
    };
    this.cached = { stat: revision, result };
    return result;
  }
}
