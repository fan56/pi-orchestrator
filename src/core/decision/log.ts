/**
 * Local-only decision telemetry.
 *
 * Every decision call appends one `decision` line immediately. Nothing here
 * throws into the caller: the telemetry is advisory, so a full disk, a bad
 * line, or a rename race only produces a `warn` on the injected logger.
 *
 * The file contains labels, confidences, ids and timings — never message
 * text. Its default home is `~/.pi/agent/orchestrator/decisions.jsonl`;
 * `PI_CODING_AGENT_DIR` (when set, `~` expanded) replaces `~/.pi/agent`,
 * mirroring `ConfigStore`'s `getAgentDir()` semantics.
 *
 * Zero external dependencies: line validation is hand-written (no zod), and
 * writes are serialized through a promise chain so two concurrent calls
 * cannot interleave partial lines.
 */

import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DecisionSite } from "./caller.ts";

/** The exact shape of one persisted line (strict, hand-validated). */
export interface DecisionEvent {
  /** Epoch ms. */
  readonly ts: number;
  readonly type: "decision";
  readonly eventId: string;
  readonly sessionId?: string;
  /** The user message id that triggered the call (classify / goal). */
  readonly messageId?: string;
  readonly site: DecisionSite;
  readonly backend?: string;
  readonly model?: string;
  readonly kind: "ok" | "failed" | "off";
  readonly code?: string;
  /** Primary decision label: classify kind / review verdict / goal 0|1. */
  readonly primary?: string | number;
  readonly confidence?: number;
  readonly latencyMs?: number;
  readonly truncated?: boolean;
  readonly note?: string;
}

/** What the caller passes to the log for one call result. */
export type DecisionRecord = Omit<DecisionEvent, "ts" | "type" | "eventId">;

/** Minimal logger seam; a warn-only logger is all this module needs. */
export interface LogWarn {
  warn?: (message: string) => void;
}

function expandTilde(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

/** Same resolution as the host's `getAgentDir()`: env override, else `~/.pi/agent`. */
export function decisionsLogPath(env: NodeJS.ProcessEnv = process.env): string {
  const envDir = env.PI_CODING_AGENT_DIR;
  const agentDir = envDir !== undefined && envDir !== "" ? expandTilde(envDir) : join(homedir(), ".pi", "agent");
  return join(agentDir, "orchestrator", "decisions.jsonl");
}

/** One day in epoch ms. */
export const DAY_MS = 86_400_000;

/** Clamp a configured retention to the supported 1–30 day window. */
export function retentionDaysOf(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value)
    ? Math.min(30, Math.max(1, Math.trunc(value)))
    : 7;
}

const SITES = ["classify", "review", "goal"] as const;
const KINDS = ["ok", "failed", "off"] as const;

/** Hand-written line validator (zod-free, architecture §2.3). */
function parseLine(raw: string): DecisionEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const read = (key: string): unknown => {
    try {
      return record[key];
    } catch {
      return undefined;
    }
  };
  const ts = read("ts");
  if (typeof ts !== "number" || !Number.isInteger(ts)) return null;
  if (read("type") !== "decision") return null;
  const eventId = read("eventId");
  if (typeof eventId !== "string" || eventId === "") return null;
  const site = read("site");
  if (typeof site !== "string" || !(SITES as readonly string[]).includes(site)) return null;
  const kind = read("kind");
  if (typeof kind !== "string" || !(KINDS as readonly string[]).includes(kind)) return null;
  const event: Record<string, unknown> = { ts, type: "decision", eventId, site, kind };
  for (const key of ["sessionId", "messageId", "backend", "model", "code", "note"] as const) {
    const value = read(key);
    if (value !== undefined) {
      if (typeof value !== "string") return null;
      event[key] = value;
    }
  }
  for (const key of ["confidence", "latencyMs"] as const) {
    const value = read(key);
    if (value !== undefined) {
      if (typeof value !== "number" || !Number.isFinite(value)) return null;
      event[key] = value;
    }
  }
  const truncated = read("truncated");
  if (truncated !== undefined) {
    if (typeof truncated !== "boolean") return null;
    event.truncated = truncated;
  }
  const primary = read("primary");
  if (primary !== undefined) {
    if (typeof primary !== "string" && typeof primary !== "number") return null;
    event.primary = primary;
  }
  return event as unknown as DecisionEvent;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** File operations this module uses, injectable for tests. */
export interface LogFs {
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  appendFile(path: string, data: string): Promise<void>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

const nodeFs: LogFs = {
  mkdir: (path, options) => mkdir(path, options),
  appendFile: async (path, data) => {
    await appendFile(path, data);
  },
  readFile: async (path, encoding) => readFile(path, encoding),
  writeFile: async (path, data) => {
    await writeFile(path, data);
  },
  rename: async (from, to) => {
    await rename(from, to);
  },
};

/**
 * A file-backed decision log. Writes are serialized through a promise chain
 * so two concurrent tool calls cannot interleave partial lines; `readAll()`
 * waits for that same chain so a caller never sees a half-written event.
 */
export class DecisionLog {
  readonly path: string;
  private readonly logger: LogWarn | undefined;
  private readonly now: () => number;
  private readonly fs: LogFs;
  private writes: Promise<void> = Promise.resolve();
  /** Date key of the last successful prune (UTC day), so cleanup runs at most once a day. */
  private lastCleanupDay: string | undefined;

  constructor(
    path: string = decisionsLogPath(),
    logger?: LogWarn,
    now: () => number = Date.now,
    fs: LogFs = nodeFs,
  ) {
    this.path = path;
    this.logger = logger;
    this.now = now;
    this.fs = fs;
  }

  /** Append one decision event; returns the generated event id. */
  append(record: DecisionRecord): string {
    const eventId = `${this.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const event: DecisionEvent = { ...record, ts: this.now(), type: "decision", eventId };
    this.enqueue(async () => {
      await this.appendLine(event);
    });
    return eventId;
  }

  /** Create the parent directory and run a retention sweep (at most once per day). */
  initialize(retentionDays: number): void {
    this.enqueue(async () => {
      await this.fs.mkdir(dirname(this.path), { recursive: true });
      await this.prune(retentionDays);
    });
  }

  /** Read and validate every line; malformed lines are skipped with a warning. */
  async readAll(): Promise<DecisionEvent[]> {
    await this.writes;
    let text: string;
    try {
      text = await this.fs.readFile(this.path, "utf8");
    } catch (error: unknown) {
      if (!isNotFound(error)) this.warn("reading decision log failed");
      return [];
    }
    const events: DecisionEvent[] = [];
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const event = parseLine(line);
      if (event === null) this.warn("skipping malformed decision log line");
      else events.push(event);
    }
    return events;
  }

  /**
   * Remove events older than `retentionDays` by rewriting the file. A failed
   * sweep is only warned about; the original file stays intact because the
   * rewrite goes through a temp file and an atomic rename.
   */
  async prune(retentionDays: number): Promise<void> {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.lastCleanupDay === day) return;
    const days = retentionDaysOf(retentionDays);
    let lines: string[];
    let original: string;
    try {
      original = await this.fs.readFile(this.path, "utf8");
      lines = original.split("\n").filter((line) => line.trim() !== "");
    } catch (error: unknown) {
      if (!isNotFound(error)) this.warn("decision log cleanup read failed");
      this.lastCleanupDay = day;
      return;
    }
    const cutoff = this.now() - days * DAY_MS;
    const kept = lines.filter((line) => {
      // An unparseable line is not evidence of age: keep it so a report can
      // show it rather than silently losing data.
      const parsed = parseLine(line);
      return parsed === null || parsed.ts >= cutoff;
    });
    if (kept.length === lines.length) {
      this.lastCleanupDay = day;
      return;
    }
    try {
      // Another profile may have appended between our read and the rewrite.
      // If the file changed, skip this cycle: append is atomic, rename is
      // not, and losing one event is worse than pruning a day late.
      const current = await this.fs.readFile(this.path, "utf8");
      if (current !== original) return;
      const temp = `${this.path}.${process.pid}.tmp`;
      await this.fs.writeFile(temp, kept.length === 0 ? "" : `${kept.join("\n")}\n`);
      await this.fs.rename(temp, this.path);
      this.lastCleanupDay = day;
    } catch {
      this.warn("decision log cleanup rewrite failed");
    }
  }

  /** Run a prune before the next append (at most once per day). */
  pruneBeforeWrite(retentionDays: number): void {
    this.enqueue(() => this.prune(retentionDays));
  }

  private enqueue(task: () => Promise<void>): void {
    this.writes = this.writes.then(task).catch(() => {
      this.warn("decision log write failed");
    });
  }

  private async appendLine(event: DecisionEvent): Promise<void> {
    // Re-validate through the same guard readers use: an invalid event is
    // dropped, never persisted.
    const line = JSON.stringify(event);
    const checked = parseLine(line);
    if (checked === null) {
      this.warn("dropping invalid decision event");
      return;
    }
    await this.fs.mkdir(dirname(this.path), { recursive: true });
    await this.fs.appendFile(this.path, `${JSON.stringify(checked)}\n`);
  }

  private warn(message: string): void {
    try {
      this.logger?.warn?.(message);
    } catch {
      // A throwing logger must not break the write chain.
    }
  }
}
