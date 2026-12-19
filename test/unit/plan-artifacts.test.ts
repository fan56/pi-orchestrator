import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

import {
  planArtifactsDir,
  writePlanTasks,
  writeTaskResults,
} from "../../src/infra/plan-artifacts.ts";
import type { PlanTaskSpec, TaskResultSummary } from "../../src/core/task-types.ts";

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

const SAMPLE_TASKS: PlanTaskSpec[] = [
  {
    id: "audit",
    dependsOn: [],
    writes: ["src/a.ts"],
    sharedResources: ["lock"],
    title: "Audit",
    instruction: "Do the audit",
    verify: "npm test",
    mode: "inline",
  },
  {
    id: "fix",
    dependsOn: ["audit"],
    writes: ["src/b.ts"],
    title: "Fix",
    instruction: "Fix it",
    verify: "npm test",
  },
];

const SAMPLE_RESULTS: TaskResultSummary[] = [
  {
    id: "audit",
    title: "Audit",
    mode: "inline",
    status: "completed",
    durationMs: 1200,
    filesChanged: ["src/a.ts"],
    verify: { cmd: "npm test", passed: true },
    summary: "done",
    error: null,
    scopeViolations: [],
  },
  {
    id: "fix",
    title: "Fix",
    mode: "inline",
    status: "blocked",
    filesChanged: [],
    verify: { cmd: "npm test", passed: null },
    summary: "",
    error: null,
    blockedBy: "audit",
    scopeViolations: [],
  },
];

function makeRoot(): string {
  return mkdtempSync(join(tmpdir(), "pi-orch-plan-artifacts-"));
}

/** Run one child `node -e` writer to completion. */
function spawnNodeEval(code: string): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (exitCode) => resolve({ code: exitCode ?? -1, stderr }));
  });
}

// ---------------------------------------------------------------------------
// Round-trip
// ---------------------------------------------------------------------------

test("writes plan tasks and results that read back identically", () => {
  const root = makeRoot();
  try {
    const tasksPath = writePlanTasks("sess-1", 0, SAMPLE_TASKS, root);
    const expectedTasksPath = join(root, "pi-orchestrator-plans", "sess-1", "plan-0.tasks.json");
    assert.equal(tasksPath, expectedTasksPath);
    assert.deepEqual(JSON.parse(readFileSync(expectedTasksPath, "utf8")), SAMPLE_TASKS);
    assert.ok(readFileSync(expectedTasksPath, "utf8").endsWith("\n"));

    const resultsPath = writeTaskResults("sess-1", 3, SAMPLE_RESULTS, root);
    const expectedResultsPath = join(root, "pi-orchestrator-plans", "sess-1", "results-3.json");
    assert.equal(resultsPath, expectedResultsPath);
    assert.deepEqual(JSON.parse(readFileSync(expectedResultsPath, "utf8")), SAMPLE_RESULTS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planArtifactsDir matches the written files' directory", () => {
  const root = makeRoot();
  try {
    const tasksPath = writePlanTasks("sess-1", 2, SAMPLE_TASKS, root);
    assert.notEqual(tasksPath, null);
    assert.equal(dirname(tasksPath as string), planArtifactsDir("sess-1", root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Session id sanitization
// ---------------------------------------------------------------------------

test("sanitizes hostile session ids to a stable, capped directory name", () => {
  const root = makeRoot();
  try {
    const hostile = `${"a".repeat(30)}/../${"b".repeat(30)}  ..${"c".repeat(140)}`;
    const dir = planArtifactsDir(hostile, root);
    const name = basename(dir);
    assert.match(name, /^[A-Za-z0-9._-]+$/);
    assert.ok(name.length <= 64, `directory name too long: ${name.length}`);
    assert.ok(!name.startsWith("."), "directory name must not be hidden");
    // Stable: the same input always maps to the same directory.
    assert.equal(planArtifactsDir(hostile, root), dir);

    // Writes for the long id land in exactly that sanitized directory.
    const tasksPath = writePlanTasks(hostile, 1, SAMPLE_TASKS, root);
    const resultsPath = writeTaskResults(hostile, 1, SAMPLE_RESULTS, root);
    assert.equal(dirname(tasksPath as string), dir);
    assert.equal(dirname(resultsPath as string), dir);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "plan-1.tasks.json"), "utf8")), SAMPLE_TASKS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collapses empty or all-unsafe session ids to the fallback name", () => {
  const root = makeRoot();
  try {
    assert.equal(basename(planArtifactsDir("", root)), "session");
    assert.equal(basename(planArtifactsDir("..", root)), "session");
    // "///" collapses to one "-" — a valid restricted name, so no fallback.
    assert.equal(basename(planArtifactsDir("///", root)), "-");
    const tasksPath = writePlanTasks("", 0, SAMPLE_TASKS, root);
    assert.equal(dirname(tasksPath as string), join(root, "pi-orchestrator-plans", "session"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Symlink rejection
// ---------------------------------------------------------------------------

test("refuses a session directory planted as a symlink outside the agent dir", () => {
  const root = makeRoot();
  const outside = makeRoot();
  try {
    mkdirSync(join(root, "pi-orchestrator-plans"));
    symlinkSync(outside, join(root, "pi-orchestrator-plans", "evil"));
    const result = writePlanTasks("evil", 0, SAMPLE_TASKS, root);
    assert.equal(result, null);
    // Nothing was written through the symlink.
    assert.deepEqual(readdirSync(outside), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("refuses a symlinked pi-orchestrator-plans root", () => {
  const root = makeRoot();
  const outside = makeRoot();
  try {
    symlinkSync(outside, join(root, "pi-orchestrator-plans"));
    assert.equal(writePlanTasks("x", 0, SAMPLE_TASKS, root), null);
    assert.equal(writeTaskResults("x", 0, SAMPLE_RESULTS, root), null);
    assert.deepEqual(readdirSync(outside), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Read-only directory
// ---------------------------------------------------------------------------

test("returns null for a read-only plans directory", () => {
  const root = makeRoot();
  const plans = join(root, "pi-orchestrator-plans");
  mkdirSync(plans);
  chmodSync(plans, 0o500);
  try {
    assert.equal(writePlanTasks("sess", 0, SAMPLE_TASKS, root), null);
    assert.equal(writeTaskResults("sess", 0, SAMPLE_RESULTS, root), null);
    assert.deepEqual(readdirSync(plans), []);
  } finally {
    chmodSync(plans, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Invalid input: never throws, creates nothing
// ---------------------------------------------------------------------------

test("returns null on invalid input without throwing or creating anything", () => {
  const root = makeRoot();
  try {
    assert.equal(writePlanTasks("sess", -1, SAMPLE_TASKS, root), null);
    assert.equal(writePlanTasks("sess", 1.5, SAMPLE_TASKS, root), null);
    assert.equal(writePlanTasks("sess", Number.NaN, SAMPLE_TASKS, root), null);
    assert.equal(writeTaskResults("sess", -3, SAMPLE_RESULTS, root), null);
    assert.equal(existsSyncSafe(join(root, "pi-orchestrator-plans")), false);

    // A session path occupied by a regular file cannot become a directory.
    const plans = join(root, "pi-orchestrator-plans");
    mkdirSync(plans);
    writeFileSync(join(plans, "occupied"), "x");
    assert.equal(writePlanTasks("occupied", 0, SAMPLE_TASKS, root), null);
    assert.equal(statSync(join(plans, "occupied")).isFile(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("returns null for a non-serializable payload", () => {
  const root = makeRoot();
  try {
    const hostile = [
      { id: "x", title: 1n as unknown as string, dependsOn: [], writes: [], instruction: "", verify: "" },
    ] as unknown as PlanTaskSpec[];
    assert.equal(writePlanTasks("sess", 0, hostile, root), null);
    // Serialization happens before mkdir, so no directory was created.
    assert.equal(existsSyncSafe(join(root, "pi-orchestrator-plans")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Concurrency: same round, two real writer processes
// ---------------------------------------------------------------------------

test("concurrent writers for the same round never leave a half file", async () => {
  const root = makeRoot();
  try {
    const moduleUrl = JSON.stringify(
      pathToFileURL(join(import.meta.dirname, "..", "..", "src", "infra", "plan-artifacts.ts")).href,
    );
    const rootArg = JSON.stringify(root);
    const makeChild = (marker: string) => `
      (async () => {
        const mod = await import(${moduleUrl});
        const tasks = Array.from({ length: 25 }, (_, i) => ({
          id: "t" + i,
          dependsOn: [],
          writes: [],
          title: ${JSON.stringify(marker)} + i,
          instruction: "i",
          verify: "v",
        }));
        for (let i = 0; i < 20; i++) {
          const path = mod.writePlanTasks("race", 7, tasks, ${rootArg});
          if (path === null) throw new Error("writePlanTasks returned null at " + i);
        }
      })().then(
        () => process.exit(0),
        (error) => { console.error(error); process.exit(1); },
      );
    `;

    const [first, second] = await Promise.all([spawnNodeEval(makeChild("a")), spawnNodeEval(makeChild("b"))]);
    assert.equal(first.code, 0, `first writer failed: ${first.stderr}`);
    assert.equal(second.code, 0, `second writer failed: ${second.stderr}`);

    const sessionDir = join(root, "pi-orchestrator-plans", "race");
    // The final file is always one complete payload: 25 uniform tasks, never
    // a mixture of the two writers.
    const final = JSON.parse(readFileSync(join(sessionDir, "plan-7.tasks.json"), "utf8")) as PlanTaskSpec[];
    assert.equal(final.length, 25);
    const titles = final.map((task) => task.title);
    // One complete payload wins: every title carries the same writer marker,
    // never a mixture of the two children.
    const markers = new Set(titles.map((title) => (title as string)[0]));
    assert.equal(markers.size, 1, `mixed payloads observed: ${titles.join(",")}`);
    const marker = titles[0] as string;
    assert.ok(marker.startsWith("a") || marker.startsWith("b"), `unexpected marker: ${marker}`);
    assert.deepEqual(
      titles,
      Array.from({ length: 25 }, (_, i) => `${marker[0]}${i}`),
    );
    // No temp file leftovers.
    assert.deepEqual(readdirSync(sessionDir).sort(), ["plan-7.tasks.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function existsSyncSafe(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}
