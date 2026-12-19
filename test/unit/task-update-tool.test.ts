/**
 * Unit tests for `orchestrator_task_update` (WP-10, design §5).
 *
 * Git-backed cases build real throwaway repositories under the system
 * temporary directory (never inside ~/.pi) and clean them up in an `after`
 * hook. `pi.exec` is emulated with `child_process.execFile`, so the tool's
 * hardened `/usr/bin/env …` argv runs for real.
 */

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";

import { startTaskRun } from "../../src/core/task-ledger.ts";
import type { PlanTaskSpec } from "../../src/core/task-types.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";
import type { SessionRuntime } from "../../src/runtime/session-runtime.ts";
import { registerLoadTimeTools } from "../../src/tools/registry.ts";
import { createTaskUpdateTool } from "../../src/tools/task-update.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface ExecOutcome {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
  readonly killed: boolean;
}

/** Emulate `pi.exec` with a real process spawn (no shell). */
function execCapture(
  command: string,
  args: string[],
  options: { cwd?: string; timeout?: number; maxBuffer?: number },
): Promise<ExecOutcome> {
  return new Promise((resolve) => {
    execFile(command, args, { ...options, encoding: "utf8" }, (error, stdout, stderr) => {
      const err = error as (Error & { code?: number | string | null; killed?: boolean }) | null;
      resolve({
        stdout: typeof stdout === "string" ? stdout : "",
        stderr: typeof stderr === "string" ? stderr : "",
        code: error === null ? 0 : typeof err?.code === "number" ? err.code : -1,
        killed: err?.killed === true,
      });
    });
  });
}

/** A minimal `pi` double: git-capable exec plus a capturing registerTool. */
function fakePi(cwd: string): ExtensionAPI & { registered: string[] } {
  const registered: string[] = [];
  const api = {
    registered,
    async exec(
      command: string,
      args: string[],
      options: { cwd?: string; timeout?: number; maxBuffer?: number },
    ): Promise<ExecOutcome> {
      return execCapture(command, args, { ...options, cwd: options?.cwd ?? cwd });
    },
    registerTool(tool: ToolDefinition): void {
      registered.push(tool.name);
    },
  };
  return api as unknown as ExtensionAPI & { registered: string[] };
}

function spec(id: string, dependsOn: readonly string[] = []): PlanTaskSpec {
  return { id, dependsOn, writes: [], title: `Task ${id}`, instruction: "do it", verify: "true" };
}

/** Runtime with the fold state forced into the given role and a fresh task run. */
function runtimeAs(role: "planner" | "executor" | null, specs: readonly PlanTaskSpec[], order?: readonly string[]): SessionRuntime {
  const runtime = createSessionRuntime();
  if (role !== null) {
    runtime.stageBoundaryTransition({
      role,
      reason: role === "executor" ? "handoff" : "activate",
      plan: "# Plan",
    });
  }
  runtime.taskRun = startTaskRun(specs, order ?? specs.map((entry) => entry.id), 1);
  return runtime;
}

function toolOf(runtime: SessionRuntime, pi: ExtensionAPI): ToolDefinition {
  return createTaskUpdateTool(pi, runtime);
}

async function call(
  tool: ToolDefinition,
  params: { id: string; status: string; summary?: string; error?: string; verifyPassed?: boolean },
  cwd: string,
): Promise<{ text: string; isError: boolean; details: { status: string; filesChanged: readonly string[]; error?: string } }> {
  const outcome = await tool.execute!("call-1", params, undefined, undefined, { cwd } as unknown as ExtensionToolContext);
  const result = outcome as {
    content: readonly { type: string; text: string }[];
    isError?: boolean;
    details: { status: string; filesChanged: readonly string[]; error?: string };
  };
  return {
    text: result.content[0]?.text ?? "",
    isError: result.isError === true,
    details: result.details,
  };
}

// -- Temporary git repositories -------------------------------------------

const tempDirs: string[] = [];

function git(dir: string, args: readonly string[]): void {
  execFileSync("git", args, { cwd: dir, stdio: "ignore" });
}

/** Real repo with one committed `base.txt`; returns its worktree path. */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-orch-task-update-"));
  tempDirs.push(dir);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "test"]);
  writeFileSync(join(dir, "base.txt"), "base\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

/** Plain temporary directory without git (for the non-repo degradation case). */
function makePlainDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-orch-task-update-plain-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Role gate and ledger rejections
// ---------------------------------------------------------------------------

describe("orchestrator_task_update role gate", () => {
  test("denies when orchestration is inactive, the role is not executor, or no run is active", async () => {
    const dir = makePlainDir();
    const inactive = createSessionRuntime();
    const inactiveResult = await call(toolOf(inactive, fakePi(dir)), { id: "a", status: "running" }, dir);
    assert.equal(inactiveResult.isError, true);
    assert.match(inactiveResult.text, /Orchestration is not active/);

    const planner = runtimeAs("planner", [spec("a")]);
    const plannerResult = await call(toolOf(planner, fakePi(dir)), { id: "a", status: "running" }, dir);
    assert.equal(plannerResult.isError, true);
    assert.match(plannerResult.text, /Only the Executor/);

    const executor = createSessionRuntime();
    executor.stageBoundaryTransition({ role: "executor", reason: "handoff", plan: "# Plan" });
    const noRun = await call(toolOf(executor, fakePi(dir)), { id: "a", status: "running" }, dir);
    assert.equal(noRun.isError, true);
    assert.match(noRun.text, /no task run is active/);
  });

  test("rejects a dependency-gate violation and leaves the run untouched", async () => {
    const dir = makePlainDir();
    const runtime = runtimeAs("executor", [spec("a"), spec("b", ["a"])]);
    const before = runtime.taskRun;
    const tool = toolOf(runtime, fakePi(dir));

    const result = await call(tool, { id: "b", status: "running" }, dir);
    assert.equal(result.isError, true);
    assert.match(result.text, /dependency "a" is pending/);
    assert.match(result.text, /cannot reach "running"/);
    assert.equal(runtime.taskRun, before);
  });

  test("rejects an unknown task id", async () => {
    const dir = makePlainDir();
    const runtime = runtimeAs("executor", [spec("a")]);
    const result = await call(toolOf(runtime, fakePi(dir)), { id: "nope", status: "running" }, dir);
    assert.equal(result.isError, true);
    assert.match(result.text, /unknown task id "nope"/);
  });
});

// ---------------------------------------------------------------------------
// Successful migrations
// ---------------------------------------------------------------------------

describe("orchestrator_task_update migrations", () => {
  test("applies running → completed with summary and verifyPassed", async () => {
    const dir = makePlainDir();
    const runtime = runtimeAs("executor", [spec("a")]);
    const tool = toolOf(runtime, fakePi(dir));

    const started = await call(tool, { id: "a", status: "running" }, dir);
    assert.equal(started.isError, false);
    assert.match(started.text, /Task "a" is now running/);
    assert.equal(runtime.taskRun?.tasks[0]?.status, "running");

    const finished = await call(
      tool,
      { id: "a", status: "completed", summary: "done", verifyPassed: true },
      dir,
    );
    assert.equal(finished.isError, false);
    assert.equal(finished.details.filesChanged.length, 0);

    const record = runtime.taskRun?.tasks[0];
    assert.equal(record?.status, "completed");
    assert.equal(record?.summary, "done");
    assert.equal(record?.verifyPassed, true);
    assert.equal(record?.startedAt !== undefined, true);
    assert.equal(record?.finishedAt !== undefined, true);
  });

  test("applies a failed update with a default error text", async () => {
    const dir = makePlainDir();
    const runtime = runtimeAs("executor", [spec("a"), spec("b", ["a"])]);
    const tool = toolOf(runtime, fakePi(dir));

    await call(tool, { id: "a", status: "running" }, dir);
    const failed = await call(tool, { id: "a", status: "failed" }, dir);
    assert.equal(failed.isError, false);
    const record = runtime.taskRun?.tasks.find((task) => task.id === "a");
    assert.equal(record?.status, "failed");
    assert.equal(record?.error, "task failed");
    assert.equal(record?.verifyPassed, false);
    // failurePolicy "continue": the blocked cascade, not a rejection.
    assert.equal(runtime.taskRun?.tasks.find((task) => task.id === "b")?.status, "blocked");
  });

  test("rejects an illegal completed → running transition", async () => {
    const dir = makePlainDir();
    const runtime = runtimeAs("executor", [spec("a")]);
    const tool = toolOf(runtime, fakePi(dir));
    await call(tool, { id: "a", status: "running" }, dir);
    await call(tool, { id: "a", status: "completed" }, dir);
    const again = await call(tool, { id: "a", status: "running" }, dir);
    assert.equal(again.isError, true);
    assert.match(again.text, /cannot start from status "completed"/);
  });
});

// ---------------------------------------------------------------------------
// registerLoadTimeTools extra wiring
// ---------------------------------------------------------------------------

describe("registerLoadTimeTools", () => {
  function stub(name: string): ToolDefinition {
    return { name } as ToolDefinition;
  }

  test("registers extra tools and claims ownership", () => {
    const runtime = createSessionRuntime();
    const pi = fakePi(makePlainDir());
    registerLoadTimeTools(pi, runtime, stub("orchestrator_handoff"), [stub("orchestrator_task_update")]);
    assert.deepEqual(pi.registered, ["orchestrator_handoff", "orchestrator_task_update"]);
    assert.deepEqual([...runtime.ownedTools].sort(), ["orchestrator_handoff", "orchestrator_task_update"]);
  });

  test("without extra behaves exactly as before", () => {
    const runtime = createSessionRuntime();
    const pi = fakePi(makePlainDir());
    registerLoadTimeTools(pi, runtime, stub("orchestrator_handoff"));
    assert.deepEqual(pi.registered, ["orchestrator_handoff"]);
    assert.deepEqual([...runtime.ownedTools], ["orchestrator_handoff"]);
  });
});

// ---------------------------------------------------------------------------
// filesChanged (M11) — real git repositories
// ---------------------------------------------------------------------------

describe("orchestrator_task_update filesChanged", () => {
  test("a pre-dirty workspace is not attributed to the first task", async () => {
    const dir = makeRepo();
    // Dirty BEFORE the task starts.
    writeFileSync(join(dir, "dirty.txt"), "pre-existing\n");

    const runtime = runtimeAs("executor", [spec("a")]);
    const tool = toolOf(runtime, fakePi(dir));

    const started = await call(tool, { id: "a", status: "running" }, dir);
    assert.equal(started.isError, false);
    const runningRecord = runtime.taskRun?.tasks[0];
    assert.match(runningRecord?.baseline?.headSha ?? "", /^[0-9a-f]{40}$/);
    assert.deepEqual(
      runningRecord?.baseline?.porcelain.map((line) => line.slice(3)),
      ["dirty.txt"],
    );

    // Work done during the task.
    writeFileSync(join(dir, "new.txt"), "created\n");
    appendFileSync(join(dir, "base.txt"), "changed during task\n");

    const finished = await call(tool, { id: "a", status: "completed", summary: "ok" }, dir);
    assert.equal(finished.isError, false);
    // diff --name-only <sha> ∪ current porcelain − baseline; dirty.txt excluded.
    assert.deepEqual(finished.details.filesChanged, ["base.txt", "new.txt"]);
    assert.equal(runtime.taskRun?.tasks[0]?.filesChanged.length, 2);
  });

  test("files committed between tasks are still listed (diff path)", async () => {
    const dir = makeRepo();
    const runtime = runtimeAs("executor", [spec("a")]);
    const tool = toolOf(runtime, fakePi(dir));

    const started = await call(tool, { id: "a", status: "running" }, dir);
    assert.equal(started.isError, false);

    writeFileSync(join(dir, "committed.txt"), "committed during task\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "mid-task"]);

    const finished = await call(tool, { id: "a", status: "completed" }, dir);
    assert.equal(finished.isError, false);
    // The porcelain is clean, so only `diff --name-only <sha>` can see it.
    assert.deepEqual(finished.details.filesChanged, ["committed.txt"]);
  });

  test("a worktree without git degrades to an empty file list", async () => {
    const dir = makePlainDir();
    const runtime = runtimeAs("executor", [spec("a")]);
    const tool = toolOf(runtime, fakePi(dir));

    const started = await call(tool, { id: "a", status: "running" }, dir);
    assert.equal(started.isError, false);
    assert.equal(runtime.taskRun?.tasks[0]?.baseline?.headSha, null);

    writeFileSync(join(dir, "untracked.txt"), "data\n");
    const finished = await call(tool, { id: "a", status: "completed", summary: "ok" }, dir);
    assert.equal(finished.isError, false);
    assert.deepEqual(finished.details.filesChanged, []);
    assert.equal(runtime.taskRun?.tasks[0]?.filesChanged.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Cross-await identity guard (R-1): a git probe can take seconds; `off`,
// a session reset or a role switch may clear or replace the run meanwhile.
// ---------------------------------------------------------------------------

describe("orchestrator_task_update cross-await identity guard", () => {
  /** fakePi whose exec runs `mutate` on the first call (mid-await mutation). */
  function fakePiMutating(dir: string, mutate: () => void): ExtensionAPI {
    const pi = fakePi(dir);
    const original = pi.exec.bind(pi);
    let first = true;
    (pi as unknown as { exec: unknown }).exec = async (
      command: string,
      args: string[],
      options: { cwd?: string; timeout?: number; maxBuffer?: number },
    ): Promise<ExecOutcome> => {
      if (first) {
        first = false;
        mutate();
      }
      return original(command, args, options);
    };
    return pi;
  }

  test("running: a run cleared mid-exec is not resurrected and the update is discarded", async () => {
    const dir = makePlainDir();
    const runtime = runtimeAs("executor", [spec("a")]);
    const pi = fakePiMutating(dir, () => {
      runtime.taskRun = null;
    });

    const result = await call(toolOf(runtime, pi), { id: "a", status: "running" }, dir);
    assert.equal(result.isError, true);
    assert.match(result.text, /no longer active/);
    assert.equal(runtime.taskRun, null);
  });

  test("running: a run replaced mid-exec is not overwritten with the stale one", async () => {
    const dir = makePlainDir();
    const runtime = runtimeAs("executor", [spec("a")]);
    const replacement = startTaskRun([spec("b")], ["b"], 1);
    const pi = fakePiMutating(dir, () => {
      runtime.taskRun = replacement;
    });

    const result = await call(toolOf(runtime, pi), { id: "a", status: "running" }, dir);
    assert.equal(result.isError, true);
    assert.match(result.text, /no longer active/);
    assert.equal(runtime.taskRun, replacement);
    assert.equal(runtime.taskRun?.tasks[0]?.id, "b");
  });

  test("completed: a run cleared mid-exec is not resurrected", async () => {
    const dir = makeRepo();
    const runtime = runtimeAs("executor", [spec("a")]);
    const started = await call(toolOf(runtime, fakePi(dir)), { id: "a", status: "running" }, dir);
    assert.equal(started.isError, false);

    const pi = fakePiMutating(dir, () => {
      runtime.taskRun = null;
    });
    const result = await call(
      toolOf(runtime, pi),
      { id: "a", status: "completed", summary: "ok" },
      dir,
    );
    assert.equal(result.isError, true);
    assert.match(result.text, /no longer active/);
    assert.equal(runtime.taskRun, null);
  });
});
