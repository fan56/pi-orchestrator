/**
 * Unit tests for the decision telemetry log (`src/core/decision/log.ts`):
 * append/readAll round-trip, malformed-line tolerance, the daily prune with
 * atomic rewrite, retention clamping and the agent-dir path resolution.
 * Every test writes to a temp directory; no test touches the real
 * `~/.pi/agent`.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import {
  DAY_MS,
  DecisionLog,
  decisionsLogPath,
  retentionDaysOf,
} from "../../src/core/decision/log.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-orch-decision-log-"));
}

function pathIn(dir: string): string {
  return join(dir, "orchestrator", "decisions.jsonl");
}

function record(overrides: Record<string, unknown> = {}): import("../../src/core/decision/log.ts").DecisionRecord {
  return {
    site: "classify",
    kind: "ok",
    primary: "request",
    confidence: 0.9,
    latencyMs: 120,
    ...overrides,
  } as import("../../src/core/decision/log.ts").DecisionRecord;
}

describe("decisionsLogPath", () => {
  test("PI_CODING_AGENT_DIR wins, ~/ expands; default is ~/.pi/agent", () => {
    assert.equal(
      decisionsLogPath({ PI_CODING_AGENT_DIR: "/custom/agent" }),
      join("/custom/agent", "orchestrator", "decisions.jsonl"),
    );
    assert.match(decisionsLogPath({ PI_CODING_AGENT_DIR: "~/agent" }), /agent\/orchestrator\/decisions\.jsonl$/);
    assert.match(decisionsLogPath({}), /\.pi\/agent\/orchestrator\/decisions\.jsonl$/);
  });
});

describe("retentionDaysOf", () => {
  test("clamps to 1-30 and defaults to 7", () => {
    assert.equal(retentionDaysOf(undefined), 7);
    assert.equal(retentionDaysOf(Number.NaN), 7);
    assert.equal(retentionDaysOf(0), 1);
    assert.equal(retentionDaysOf(-5), 1);
    assert.equal(retentionDaysOf(31), 30);
    assert.equal(retentionDaysOf(7.9), 7);
    assert.equal(retentionDaysOf(14), 14);
  });
});

describe("DecisionLog", () => {
  test("append + readAll round-trips one JSONL line per event", async () => {
    const dir = tempDir();
    try {
      const log = new DecisionLog(pathIn(dir));
      const eventId = log.append(record());
      assert.match(eventId, /^[0-9a-z]+-[0-9a-z]+$/);
      const events = await log.readAll();
      assert.equal(events.length, 1);
      assert.equal(events[0]?.type, "decision");
      assert.equal(events[0]?.site, "classify");
      assert.equal(events[0]?.confidence, 0.9);
      assert.equal(typeof events[0]?.ts, "number");
      const raw = readFileSync(pathIn(dir), "utf8");
      assert.equal(raw.split("\n").filter(l => l.trim() !== "").length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("malformed lines are skipped on read and the valid ones survive", async () => {
    const dir = tempDir();
    try {
      mkdirSync(join(dir, "orchestrator"), { recursive: true });
      writeFileSync(
        pathIn(dir),
        [
          JSON.stringify({ ts: 1, type: "decision", eventId: "e1", site: "review", kind: "off" }),
          "not json at all",
          JSON.stringify({ ts: 2, type: "decision", eventId: "e2", site: "bogus-site", kind: "ok" }),
          JSON.stringify({ ts: 3, type: "decision", eventId: "e3", site: "goal", kind: "ok" }),
          "",
        ].join("\n"),
      );
      const events = await new DecisionLog(pathIn(dir)).readAll();
      assert.deepEqual(events.map(e => e.eventId), ["e1", "e3"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prune removes events older than retention and rewrites atomically", async () => {
    const dir = tempDir();
    try {
      const now = 1_700_000_000_000;
      const log = new DecisionLog(pathIn(dir), undefined, () => now);
      log.append(record()); // fresh
      // Backdate the file with one stale line (9 days old at 7-day retention).
      await log.readAll(); // drain the write chain
      const fresh = readFileSync(pathIn(dir), "utf8");
      const stale = JSON.stringify({ ts: now - 9 * DAY_MS, type: "decision", eventId: "stale", site: "classify", kind: "off" });
      writeFileSync(pathIn(dir), `${stale}\n${fresh}`);
      await log.prune(7);
      const events = await log.readAll();
      assert.deepEqual(events.map(e => e.eventId).filter(id => id !== "stale").length, 1);
      assert.equal(events.some(e => e.eventId === "stale"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prune runs at most once per UTC day even when called repeatedly", async () => {
    const dir = tempDir();
    try {
      const now = 1_700_000_000_000;
      const log = new DecisionLog(pathIn(dir), undefined, () => now);
      log.append(record()); // create the file and land one fresh event
      await log.readAll(); // drain the write chain
      await log.prune(7);
      // An aged event appended after the sweep must survive until tomorrow's
      // window — a second same-day prune must be a no-op.
      const stale = JSON.stringify({ ts: now - 40 * DAY_MS, type: "decision", eventId: "old", site: "classify", kind: "off" });
      const existing = readFileSync(pathIn(dir), "utf8");
      writeFileSync(pathIn(dir), `${existing}${stale}\n`);
      await log.prune(7);
      const events = await log.readAll();
      assert.equal(events.some(e => e.eventId === "old"), true, "same-day second prune must not run");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readAll on a missing file resolves empty without throwing", async () => {
    const dir = tempDir();
    try {
      const events = await new DecisionLog(pathIn(dir)).readAll();
      assert.deepEqual(events, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an event with an illegal field is dropped, never persisted", async () => {
    const dir = tempDir();
    try {
      const log = new DecisionLog(pathIn(dir));
      const okId = log.append(record());
      log.append(record({ confidence: "not-a-number" }) as never);
      const events = await log.readAll();
      assert.deepEqual(events.map(e => e.eventId), [okId]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
