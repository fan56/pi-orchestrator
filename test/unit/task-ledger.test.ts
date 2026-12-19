/**
 * Unit tests for the serial task ledger (`src/core/task-ledger.ts`):
 * the pending -> running -> completed | failed state machine, failed-cascade
 * blocking, round settlement, write-target extraction and record-only write
 * scope checks. All functions under test are pure.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  applyTaskUpdate,
  extractWriteTargets,
  scopeViolationsOf,
  settleTaskRun,
  startTaskRun,
  taskResultsOf,
} from "../../src/core/task-ledger.ts";
import type { PlanTaskSpec, TaskRunState } from "../../src/core/task-types.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function spec(overrides: Partial<PlanTaskSpec> & Pick<PlanTaskSpec, "id">): PlanTaskSpec {
  return {
    dependsOn: [],
    writes: [`${overrides.id}.txt`],
    title: `Task ${overrides.id}`,
    instruction: `Do ${overrides.id}`,
    verify: "echo ok",
    ...overrides,
  };
}

/** a -> b -> c chain plus an independent d (the cascade fixture from the design). */
function cascadeSpecs(): readonly PlanTaskSpec[] {
  return [
    spec({ id: "a" }),
    spec({ id: "b", dependsOn: ["a"] }),
    spec({ id: "c", dependsOn: ["b"] }),
    spec({ id: "d" }),
  ];
}

function cascadeRun(): TaskRunState {
  return startTaskRun(cascadeSpecs(), ["a", "b", "c", "d"], 1);
}

function start(run: TaskRunState, id: string): TaskRunState {
  const outcome = applyTaskUpdate(run, { id, status: "running" });
  assert.equal(outcome.rejected, undefined, `start(${id}) should be accepted`);
  return outcome.run;
}

function complete(
  run: TaskRunState,
  id: string,
  extra: { summary?: string; verifyPassed?: boolean; filesChanged?: readonly string[] } = {},
): TaskRunState {
  const outcome = applyTaskUpdate(run, { id, status: "completed", ...extra });
  assert.equal(outcome.rejected, undefined, `complete(${id}) should be accepted`);
  return outcome.run;
}

function fail(run: TaskRunState, id: string, error: string): TaskRunState {
  const outcome = applyTaskUpdate(run, { id, status: "failed", error });
  assert.equal(outcome.rejected, undefined, `fail(${id}) should be accepted`);
  return outcome.run;
}

function statusOf(run: TaskRunState, id: string): TaskRunState["tasks"][number]["status"] {
  const task = run.tasks.find((t) => t.id === id);
  assert.ok(task, `task ${id} exists`);
  return task.status;
}

// ---------------------------------------------------------------------------
// startTaskRun
// ---------------------------------------------------------------------------

describe("startTaskRun", () => {
  test("lays records out in order with pending state and fixed failure policy", () => {
    const run = startTaskRun(cascadeSpecs(), ["d", "a", "b", "c"], 3);
    assert.equal(run.round, 3);
    assert.deepEqual(run.order, ["d", "a", "b", "c"]);
    assert.deepEqual(run.tasks.map((t) => t.id), ["d", "a", "b", "c"]);
    for (const task of run.tasks) {
      assert.equal(task.status, "pending");
      assert.equal(task.mode, "inline");
      assert.deepEqual(task.filesChanged, []);
      assert.deepEqual(task.scopeViolations, []);
      assert.equal(task.verifyCmd, `echo ok`);
    }
    assert.equal(run.failurePolicy, "continue");
  });

  test("appends specs missing from order and preserves writes", () => {
    const run = startTaskRun(
      [spec({ id: "x", writes: ["src/**/*.ts"] }), spec({ id: "y" })],
      ["x"],
      1,
    );
    assert.deepEqual(run.tasks.map((t) => t.id), ["x", "y"]);
    assert.deepEqual(run.tasks[1]!.writes, ["y.txt"]);
  });

  test("does not mutate the input specs", () => {
    const specs = cascadeSpecs();
    const snapshot = JSON.parse(JSON.stringify(specs));
    startTaskRun(specs, ["a", "b", "c", "d"], 1);
    assert.deepEqual(specs, snapshot);
  });
});

// ---------------------------------------------------------------------------
// State machine and dependency gate
// ---------------------------------------------------------------------------

describe("applyTaskUpdate state machine", () => {
  test("full happy path records timestamps and duration", () => {
    let run = cascadeRun();
    run = start(run, "a");
    assert.equal(statusOf(run, "a"), "running");
    assert.ok(typeof run.tasks.find((t) => t.id === "a")!.startedAt === "number");
    run = complete(run, "a", {
      summary: "did a",
      verifyPassed: true,
      filesChanged: ["a.txt", " a.txt ", "", 42 as unknown as string],
    });
    const a = run.tasks.find((t) => t.id === "a")!;
    assert.equal(a.status, "completed");
    assert.ok(typeof a.finishedAt === "number");
    assert.ok(typeof a.durationMs === "number");
    assert.equal(a.summary, "did a");
    assert.equal(a.verifyPassed, true);
    assert.deepEqual(a.filesChanged, ["a.txt"]);
  });

  test("rejects unknown task ids", () => {
    const run = cascadeRun();
    const outcome = applyTaskUpdate(run, { id: "zz", status: "running" });
    assert.match(outcome.rejected!, /unknown task id/);
    assert.equal(outcome.run, run);
  });

  test("rejects running while a dependency is not completed", () => {
    const run = cascadeRun();
    const outcome = applyTaskUpdate(run, { id: "b", status: "running" });
    assert.match(outcome.rejected!, /dependency "a" is pending/);
    assert.equal(statusOf(outcome.run, "b"), "pending");
  });

  test("rejects completing a task that never started", () => {
    const run = cascadeRun();
    const outcome = applyTaskUpdate(run, { id: "a", status: "completed" });
    assert.match(outcome.rejected!, /cannot finish from status "pending"/);
  });

  test("rejects illegal transitions (completed -> running, running -> running)", () => {
    let run = cascadeRun();
    run = start(run, "a");
    run = complete(run, "a");
    const reRun = applyTaskUpdate(run, { id: "a", status: "running" });
    assert.match(reRun.rejected!, /cannot start from status "completed"/);
    const reStart = applyTaskUpdate(start(run, "b"), { id: "b", status: "running" });
    assert.match(reStart.rejected!, /cannot start from status "running"/);
  });

  test("rejects failing a task that never started", () => {
    const run = cascadeRun();
    const outcome = applyTaskUpdate(run, { id: "a", status: "failed", error: "boom" });
    assert.match(outcome.rejected!, /cannot finish from status "pending"/);
    assert.equal(statusOf(outcome.run, "a"), "pending");
  });

  test("completing still requires dependencies completed", () => {
    // Legal transitions can never produce a running task with uncompleted
    // dependencies; force one to exercise the completed-branch gate.
    const run = cascadeRun();
    const forced: TaskRunState = {
      ...run,
      tasks: run.tasks.map((t) =>
        t.id === "c" ? { ...t, status: "running" as const, startedAt: 1 } : t,
      ),
    };
    const outcome = applyTaskUpdate(forced, { id: "c", status: "completed" });
    assert.match(outcome.rejected!, /dependency "b" is pending/);
    assert.equal(statusOf(outcome.run, "c"), "running");
  });
});

// ---------------------------------------------------------------------------
// Failed cascade
// ---------------------------------------------------------------------------

describe("failed cascade blocks transitive dependents", () => {
  test("a fails -> b and c blocked, d still completable", () => {
    let run = cascadeRun();
    run = start(run, "a");
    run = fail(run, "a", "boom");

    const b = run.tasks.find((t) => t.id === "b")!;
    const c = run.tasks.find((t) => t.id === "c")!;
    assert.equal(b.status, "blocked");
    assert.equal(b.blockedBy, "a");
    assert.equal(c.status, "blocked");
    assert.equal(c.blockedBy, "b"); // first uncompleted dependency, not the root
    assert.equal(statusOf(run, "d"), "pending");

    // d is unaffected and can still run to completion.
    run = start(run, "d");
    run = complete(run, "d");
    assert.equal(statusOf(run, "d"), "completed");
    assert.equal(run.failurePolicy, "continue");
  });

  test("blocked cascade runs only once; already blocked tasks keep their blockedBy", () => {
    let run = cascadeRun();
    run = start(run, "a");
    run = fail(run, "a", "boom");
    const afterFirst = run;
    run = start(run, "d");
    run = fail(run, "d", "boom too"); // no dependents: nothing else blocked
    const b = run.tasks.find((t) => t.id === "b")!;
    const c = run.tasks.find((t) => t.id === "c")!;
    assert.equal(b, afterFirst.tasks.find((t) => t.id === "b"));
    assert.equal(c.blockedBy, "b");
  });

  test("failure after a completed prefix only blocks the unreachable tail", () => {
    // a completes, b fails -> c blocked, d unaffected.
    let run = cascadeRun();
    run = start(run, "a");
    run = complete(run, "a");
    run = start(run, "b");
    run = fail(run, "b", "b broke");
    assert.equal(statusOf(run, "a"), "completed");
    assert.equal(statusOf(run, "c"), "blocked");
    assert.equal(statusOf(run, "d"), "pending");
  });
});

// ---------------------------------------------------------------------------
// Settlement
// ---------------------------------------------------------------------------

describe("settleTaskRun", () => {
  test("blocks pending tasks with uncompleted deps, cancels the rest, stops running tasks", () => {
    let run = cascadeRun();
    run = start(run, "a");
    run = complete(run, "a");
    run = start(run, "b"); // left running at settlement
    // c: pending, dep b not completed -> blocked; d: pending, no deps -> cancelled
    const settled = settleTaskRun(run, 5000);

    assert.equal(statusOf(settled, "a"), "completed");
    const b = settled.tasks.find((t) => t.id === "b")!;
    assert.equal(b.status, "cancelled");
    assert.equal(b.finishedAt, 5000);
    assert.ok(typeof b.durationMs === "number");
    const c = settled.tasks.find((t) => t.id === "c")!;
    assert.equal(c.status, "blocked");
    assert.equal(c.blockedBy, "b");
    const d = settled.tasks.find((t) => t.id === "d")!;
    assert.equal(d.status, "cancelled");
    assert.equal(d.finishedAt, 5000);
    assert.equal(d.durationMs, undefined); // never started
  });

  test("is idempotent: settling a settled run returns it unchanged", () => {
    let run = cascadeRun();
    run = start(run, "a");
    run = complete(run, "a");
    run = start(run, "b");
    const once = settleTaskRun(run, 5000);
    const twice = settleTaskRun(once, 9000);
    assert.equal(twice, once);
    assert.deepEqual(twice, once);
  });

  test("settling a fully completed run is a no-op", () => {
    let run = cascadeRun();
    run = start(run, "a");
    run = complete(run, "a");
    run = start(run, "b");
    run = complete(run, "b");
    run = start(run, "c");
    run = complete(run, "c");
    run = start(run, "d");
    run = complete(run, "d");
    assert.equal(settleTaskRun(run, 1234), run);
  });

  test("pending task whose deps all completed is cancelled, not blocked", () => {
    let run = cascadeRun();
    run = start(run, "a");
    run = complete(run, "a");
    const settled = settleTaskRun(run, 100);
    assert.equal(statusOf(settled, "b"), "cancelled");
    assert.equal(settled.tasks.find((t) => t.id === "b")!.blockedBy, undefined);
  });
});

// ---------------------------------------------------------------------------
// Write target extraction
// ---------------------------------------------------------------------------

describe("extractWriteTargets", () => {
  test("ignores non-write tools entirely", () => {
    assert.deepEqual(extractWriteTargets("read", { path: "x.txt" }), []);
    assert.deepEqual(extractWriteTargets("grep", { file: "x.txt" }), []);
    assert.deepEqual(extractWriteTargets("bash", { file: "x.txt" }), []);
    assert.deepEqual(extractWriteTargets("write", null), []);
  });

  test("reads the dsh path-argument key set", () => {
    assert.deepEqual(extractWriteTargets("write", { path: " a.txt " }), ["a.txt"]);
    assert.deepEqual(extractWriteTargets("edit", { file_path: "b.txt" }), ["b.txt"]);
    assert.deepEqual(extractWriteTargets("edit", { filePath: "c.txt" }), ["c.txt"]);
    assert.deepEqual(extractWriteTargets("edit", { target_file: "d.txt" }), ["d.txt"]);
    assert.deepEqual(extractWriteTargets("edit", { TargetFile: "e.txt" }), ["e.txt"]);
    assert.deepEqual(extractWriteTargets("rm", { filename: "f.txt" }), ["f.txt"]);
    assert.deepEqual(extractWriteTargets("rm", { file: "g.txt" }), ["g.txt"]);
    assert.deepEqual(extractWriteTargets("write", { destination: "h.txt" }), ["h.txt"]);
    assert.deepEqual(extractWriteTargets("write", { to: "i.txt" }), ["i.txt"]);
  });

  test("reads list-valued keys and dedupes", () => {
    assert.deepEqual(
      extractWriteTargets("multi_edit", { paths: ["a.ts", " b.ts ", "a.ts"], files: ["c.ts"] }),
      ["a.ts", "b.ts", "c.ts"],
    );
    assert.deepEqual(extractWriteTargets("multi_edit", { targets: ["x"] }), ["x"]);
    assert.deepEqual(extractWriteTargets("multi_edit", { paths: "not-a-list" }), []);
  });

  test("extracts apply_patch patch-header paths", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@",
      "*** Add File: src/new.ts",
      "+content",
      "*** Delete File: src/old.ts",
      "*** Move to: src/renamed.ts",
      "*** End Patch",
    ].join("\n");
    assert.deepEqual(
      extractWriteTargets("apply_patch", { patch }),
      ["src/a.ts", "src/new.ts", "src/old.ts", "src/renamed.ts"],
    );
    assert.deepEqual(extractWriteTargets("apply_patch", { input: patch }), [
      "src/a.ts",
      "src/new.ts",
      "src/old.ts",
      "src/renamed.ts",
    ]);
    assert.deepEqual(extractWriteTargets("apply_patch", { diff: patch, content: patch }), [
      "src/a.ts",
      "src/new.ts",
      "src/old.ts",
      "src/renamed.ts",
    ]);
  });

  test("does not read patch headers for other write tools", () => {
    assert.deepEqual(extractWriteTargets("write", { patch: "*** Add File: x.ts\n" }), []);
  });
});

// ---------------------------------------------------------------------------
// Write scope recording
// ---------------------------------------------------------------------------

function runningRun(writes: readonly string[]): TaskRunState {
  const specs = [spec({ id: "t", writes })];
  const run = startTaskRun(specs, ["t"], 1);
  return start(run, "t");
}

describe("scopeViolationsOf", () => {
  test("returns nothing without a running task or for non-write tools", () => {
    assert.deepEqual(scopeViolationsOf(null, "write", { path: "x" }, "/tmp"), []);
    const idle = startTaskRun([spec({ id: "t" })], ["t"], 1);
    assert.deepEqual(scopeViolationsOf(idle, "write", { path: "x" }, "/tmp"), []);
    assert.deepEqual(scopeViolationsOf(runningRun(["t.txt"]), "grep", { path: "x" }, "/tmp"), []);
    assert.deepEqual(scopeViolationsOf(runningRun(["t.txt"]), "write", null, "/tmp"), []);
  });

  test("a read-only task records every write call", () => {
    const run = runningRun([]);
    const violations = scopeViolationsOf(run, "write", { path: "anything.txt" }, "/tmp");
    assert.equal(violations.length, 1);
    assert.match(violations[0]!, /read-only \(writes: \[\]\)/);
    assert.match(violations[0]!, /task "t"/);
    // Any write tool counts, even one with no extractable path argument.
    assert.equal(scopeViolationsOf(run, "edit", { note: "no path" }, "/tmp").length, 1);
  });

  test("in-scope directory prefixes and globs do not report", () => {
    const prefixRun = runningRun(["src/"]);
    assert.deepEqual(
      scopeViolationsOf(prefixRun, "write", { path: "src/sub/deep.ts" }, "/work"),
      [],
    );
    assert.equal(
      scopeViolationsOf(prefixRun, "write", { path: "README.md" }, "/work").length,
      1,
    );

    const globRun = runningRun(["src/**/*.ts"]);
    assert.deepEqual(
      scopeViolationsOf(globRun, "write", { path: "src/a/b/c.ts" }, "/work"),
      [],
    );
    assert.equal(scopeViolationsOf(globRun, "write", { path: "src/a.md" }, "/work").length, 1);
    assert.equal(
      scopeViolationsOf(globRun, "write", { path: "docs/other.ts" }, "/work").length,
      1,
    );
  });

  test("`..` escapes and unrelated absolute targets are recorded", () => {
    const run = runningRun(["src/"]);
    const escaped = scopeViolationsOf(run, "write", { path: "../evil.txt" }, "/work");
    assert.equal(escaped.length, 1);
    assert.match(escaped[0]!, /outside allowed write scope \[src\/\]/);
    assert.equal(
      scopeViolationsOf(run, "write", { path: "/tmp/evil.txt" }, "/work").length,
      1,
    );
    assert.deepEqual(scopeViolationsOf(run, "write", { path: "src/ok.txt" }, "/work"), []);
  });

  test("violations are recorded, not enforced: the run is never mutated", () => {
    const run = runningRun(["src/"]);
    const before = run.tasks.find((t) => t.id === "t")!;
    scopeViolationsOf(run, "write", { path: "../evil.txt" }, "/work");
    assert.equal(run.tasks.find((t) => t.id === "t"), before);
    assert.deepEqual(before.scopeViolations, []);
  });
});

// ---------------------------------------------------------------------------
// taskResultsOf
// ---------------------------------------------------------------------------

describe("taskResultsOf", () => {
  test("renders every field for each outcome", () => {
    let run = cascadeRun();
    run = start(run, "a");
    run = complete(run, "a", {
      summary: "did a",
      verifyPassed: true,
      filesChanged: ["a.txt"],
    });
    run = start(run, "b");
    run = fail(run, "b", "b broke"); // c becomes blocked
    run = start(run, "d");
    run = complete(run, "d"); // completed without verifyPassed/summary
    const settled = settleTaskRun(run, 4321); // nothing left pending/running here
    assert.equal(settled, run);

    const results = taskResultsOf(settled);
    assert.deepEqual(results.map((r) => r.id), settled.order);

    const a = results.find((r) => r.id === "a")!;
    assert.deepEqual(
      Object.keys(a).sort(),
      [
        "durationMs",
        "error",
        "filesChanged",
        "id",
        "mode",
        "scopeViolations",
        "status",
        "summary",
        "title",
        "verify",
      ].sort(),
    );
    assert.equal(a.status, "completed");
    assert.equal(a.mode, "inline");
    assert.ok(typeof a.durationMs === "number");
    assert.deepEqual(a.filesChanged, ["a.txt"]);
    assert.deepEqual(a.verify, { cmd: "echo ok", passed: true });
    assert.equal(a.summary, "did a");
    assert.equal(a.error, null);
    assert.equal(a.blockedBy, undefined);
    assert.deepEqual(a.scopeViolations, []);

    const b = results.find((r) => r.id === "b")!;
    assert.equal(b.status, "failed");
    assert.equal(b.error, "b broke");
    assert.equal(b.summary, "b broke"); // falls back to the error text
    assert.equal(b.verify.passed, false);

    const c = results.find((r) => r.id === "c")!;
    assert.equal(c.status, "blocked");
    assert.equal(c.blockedBy, "b");
    assert.equal(c.error, "blocked by b");
    assert.equal(c.summary, `Blocked by "b"`);
    assert.deepEqual(c.verify, { cmd: "echo ok", passed: null });

    const d = results.find((r) => r.id === "d")!;
    assert.equal(d.status, "completed");
    assert.equal(d.verify.passed, null); // unknown outcome
    assert.equal(d.summary, "completed"); // default text
    assert.ok(typeof d.durationMs === "number"); // it did run
    assert.deepEqual(d.filesChanged, []);
  });

  test("pending and running tasks render empty summaries without errors", () => {
    const run = cascadeRun();
    const results = taskResultsOf(run);
    for (const result of results) {
      assert.equal(result.status, "pending");
      assert.equal(result.summary, "");
      assert.equal(result.error, null);
      assert.equal(result.verify.passed, null);
      assert.equal(result.durationMs, undefined);
    }
  });
});

// Golden equivalence for WP-03b: scope decisions captured from the
// pre-change ledger (private normalizeScopePath copy) before it switched to
// the shared implementation in plan-tasks.ts. Each case runs through the
// public scopeViolationsOf surface, which exercises normalizeScopePath,
// globToRegex and matchesEntry together.
describe("path scope matching golden (WP-03b)", () => {
  const runWith = (writes: readonly string[]): TaskRunState => {
    const spec: PlanTaskSpec = {
      id: "g",
      dependsOn: [],
      writes,
      title: "golden",
      instruction: "golden",
      verify: "echo ok",
    };
    const started = startTaskRun([spec], ["g"], 1);
    const outcome = applyTaskUpdate(started, { id: "g", status: "running" });
    assert.equal(outcome.rejected, undefined);
    return outcome.run;
  };

  test("scope decisions match the values captured from the pre-change ledger", () => {
    const cases: readonly {
      writes: readonly string[];
      path: string;
      cwd?: string;
      violations: readonly string[];
    }[] = [
      {
        writes: ["src"],
        path: "src/a.ts",
        violations: [],
      },
      {
        writes: ["src"],
        path: "srcx/a.ts",
        violations: ['task "g" attempted "write" on "srcx/a.ts" outside allowed write scope [src]'],
      },
      {
        writes: ["src/"],
        path: "src/a.ts",
        violations: [],
      },
      {
        writes: ["./src"],
        path: "src/a.ts",
        violations: [],
      },
      {
        writes: ["src/**/*.ts"],
        path: "src/a/b/c.ts",
        violations: [],
      },
      {
        writes: ["src/**/*.ts"],
        path: "src/a.md",
        violations: ['task "g" attempted "write" on "src/a.md" outside allowed write scope [src/**/*.ts]'],
      },
      {
        writes: ["src/*.ts"],
        path: "src/b/c.ts",
        violations: ['task "g" attempted "write" on "src/b/c.ts" outside allowed write scope [src/*.ts]'],
      },
      {
        writes: ["src/*.ts"],
        path: "src/b.ts",
        violations: [],
      },
      {
        writes: ["/work/gen/*.ts"],
        path: "gen/x.ts",
        violations: [],
      },
      {
        writes: ["/work/gen/*.ts"],
        path: "gen/x.js",
        violations: ['task "g" attempted "write" on "gen/x.js" outside allowed write scope [/work/gen/*.ts]'],
      },
      {
        writes: ["gen/../src"],
        path: "src/a.ts",
        violations: ['task "g" attempted "write" on "src/a.ts" outside allowed write scope [gen/../src]'],
      },
      {
        writes: ["src", "docs/*.md"],
        path: "docs/a.md",
        violations: [],
      },
      {
        writes: ["/other/abs"],
        path: "src/a.ts",
        violations: ['task "g" attempted "write" on "src/a.ts" outside allowed write scope [/other/abs]'],
      },
      {
        writes: [],
        path: "x",
        violations: ['task "g" is read-only (writes: []); write call "write" recorded as a scope violation'],
      },
      {
        writes: ["src?"],
        path: "srcx",
        violations: [],
      },
      {
        writes: ["src/[ab].ts"],
        path: "src/a.ts",
        violations: ['task "g" attempted "write" on "src/a.ts" outside allowed write scope [src/[ab].ts]'],
      },
      {
        writes: ["src/[ab].ts"],
        path: "src/c.ts",
        violations: ['task "g" attempted "write" on "src/c.ts" outside allowed write scope [src/[ab].ts]'],
      },
      {
        writes: ["**/*.ts"],
        path: "any/deep/file.ts",
        violations: [],
      },
      {
        writes: ["src"],
        path: "../evil.txt",
        violations: ['task "g" attempted "write" on "../evil.txt" outside allowed write scope [src]'],
      },
      {
        writes: ["/work/src"],
        path: "../evil.txt",
        violations: ['task "g" attempted "write" on "../evil.txt" outside allowed write scope [/work/src]'],
      },
      {
        writes: ["src/./sub//"],
        path: "src/sub/f.ts",
        violations: ['task "g" attempted "write" on "src/sub/f.ts" outside allowed write scope [src/./sub//]'],
      },
    ];
    for (const { writes, path, cwd, violations } of cases) {
      assert.deepEqual(scopeViolationsOf(runWith(writes), "write", { path }, cwd ?? "/work"), violations);
    }
  });
});
