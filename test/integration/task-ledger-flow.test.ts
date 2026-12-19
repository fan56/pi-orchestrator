/**
 * Layer 2 — WP-14a task ledger flow (design §5 WP-14a behavior 5, §4.1).
 *
 * The handoff with a task graph opens `runtime.taskRun`; the Executor reports
 * transitions through the real `orchestrator_task_update` tool. Both review
 * entry points settle the ledger AFTER the boundary entries are determined —
 * the stable `turn_end` Guardrail branch and the `agent_before_settle`
 * executor branch (the durable fallback) — so `<task_results>` reaches the
 * planner review tail on both hosts and `results-<round>.json` is written.
 * Out-of-scope writes by the Executor are recorded on the running task
 * (record-only) and surface in the same ledger. `done` and `off` clear the
 * run; the settle entries themselves do not.
 *
 * Real hooks + own runtime (run-tracking precedent). The harness ctx has no
 * `sessionManager.getSessionId`, so the handoff tool context is augmented
 * with one; the hooks read the id defensively and degrade to the shared
 * artifacts subdirectory, which the results assertion targets.
 */

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

import { planArtifactsDir } from "../../src/infra/plan-artifacts.ts";
import { isVirtualModel, registerInitialVirtualModel } from "../../src/runtime/virtual-model.ts";
import { registerOrchestratorCommands } from "../../src/runtime/commands.ts";
import { PI_DURABLE_SESSION_ID_ENV } from "../../src/runtime/continuation-budget.ts";
import { registerOrchestratorHooks } from "../../src/runtime/hooks.ts";
import {
  createSessionRuntime,
  type SessionRuntime,
} from "../../src/runtime/session-runtime.ts";
import { ENTRY_ROLE } from "../../src/core/types.ts";
import type { PlanTaskSpec } from "../../src/core/task-types.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";
import { createHandoffTool } from "../../src/tools/handoff.ts";
import { createTaskUpdateTool } from "../../src/tools/task-update.ts";
import { registerLoadTimeTools } from "../../src/tools/registry.ts";
import { createMockPiHarness, type MockModel, type MockPiHarness } from "./harness.ts";
import { tailStateOf } from "./tail-state-helpers.ts";

// Plan artifacts resolve PI_CODING_AGENT_DIR at call time; point it at a
// throwaway directory for the whole file.
const ARTIFACTS_ROOT = mkdtempSync(join(tmpdir(), "pi-orch-wp14a-ledger-"));
process.env.PI_CODING_AGENT_DIR = ARTIFACTS_ROOT;

after(() => {
  delete process.env.PI_CODING_AGENT_DIR;
  try {
    rmSync(ARTIFACTS_ROOT, { recursive: true, force: true });
  } catch {
    // Non-fatal.
  }
});

const PLAN = "# Plan\n## Goal\nShip the graph.\n## Tasks\n1. a -> b\n## Verification\n- tests green";

const ASSISTANT_REPLY = {
  role: "assistant",
  content: [{ type: "text", text: "Executed the task graph." }],
  stopReason: "stop",
  timestamp: 20,
};

const DEPENDENCY_ANALYSIS =
  "task-b consumes task-a's output; task-c is independent. Serial order: a, then b, c.";

function task(
  id: string,
  dependsOn: readonly string[],
  writes: readonly string[],
): PlanTaskSpec {
  return {
    id,
    dependsOn,
    writes,
    title: `Task ${id}`,
    instruction: `Do the ${id} unit of work carefully and report every transition.`,
    verify: "npm test",
  };
}

interface Setup {
  readonly harness: MockPiHarness;
  readonly runtime: SessionRuntime;
}

/** Real hooks + own runtime + the real handoff / task-update tools. */
async function setup(): Promise<Setup> {
  const harness = createMockPiHarness();
  const runtime = createSessionRuntime({ configStore: new ConfigStore(harness.configPath) });
  registerInitialVirtualModel(harness.pi, runtime);
  registerLoadTimeTools(harness.pi, runtime, createHandoffTool(harness.pi, runtime), [
    createTaskUpdateTool(harness.pi, runtime),
  ]);
  registerOrchestratorCommands(harness.pi, runtime, {
    openInspector: () => {},
    openConfig: () => {},
    syncVirtualModelCapacity: () => {},
  });
  registerOrchestratorHooks(harness.pi, runtime, {
    probeOptionalTools: () => {},
    syncVirtualModelCapacity: () => {},
    ensureDockMounted: () => {},
    validateActivationPreconditions: () => true,
    switchToPhysicalFallback: () => true,
    switchToVirtualModel: async () => true,
    isVirtualModel,
  });
  await harness.dispatchSessionStart();
  return { harness, runtime };
}

async function activate(harness: MockPiHarness): Promise<void> {
  await harness.runCommand("orchestrator", "on");
}

interface ToolResult {
  isError?: boolean;
  content?: { text?: string }[];
}

/** Tool context augmented with the session id the harness double lacks. */
function toolCtxWithSessionId(harness: MockPiHarness): ExtensionToolContext {
  const ctx = harness.getToolContext() as unknown as Record<string, unknown>;
  const manager = harness.getSessionManager() as Record<string, unknown>;
  ctx.sessionManager = { ...manager, getSessionId: () => "wp14a-ledger-session" };
  return ctx as unknown as ExtensionToolContext;
}

async function executeHandoff(
  harness: MockPiHarness,
  params: Record<string, unknown>,
): Promise<ToolResult> {
  const tool = harness.getRegisteredTool("orchestrator_handoff");
  assert.ok(tool !== undefined, "the handoff tool must be registered");
  const execute = tool.definition.execute as (
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<ToolResult>;
  return execute("ledger-handoff", params, undefined, undefined, toolCtxWithSessionId(harness));
}

async function executeTaskUpdate(
  harness: MockPiHarness,
  params: Record<string, unknown>,
): Promise<ToolResult> {
  const tool = harness.getRegisteredTool("orchestrator_task_update");
  assert.ok(tool !== undefined, "the task-update tool must be registered");
  const execute = tool.definition.execute as (
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<ToolResult>;
  return execute(`update-${String(params.id)}`, params, undefined, undefined, harness.getToolContext());
}

function entryReasons(harness: MockPiHarness): string[] {
  return harness
    .getBranch()
    .filter((entry) => entry.customType === ENTRY_ROLE)
    .map((entry) => (entry.data as { reason?: string } | undefined)?.reason ?? "");
}

function taskStatuses(runtime: SessionRuntime): Record<string, string> {
  const run = runtime.taskRun;
  assert.ok(run !== null, "a task run must be open");
  return Object.fromEntries(run.tasks.map((taskRecord) => [taskRecord.id, taskRecord.status]));
}

async function handOffTasks(
  harness: MockPiHarness,
  tasks: readonly PlanTaskSpec[],
): Promise<void> {
  await activate(harness);
  await harness.dispatchBeforeAgentStart("user", "run the task graph");
  const result = await executeHandoff(harness, {
    plan: PLAN,
    tasks,
    dependencyAnalysis: DEPENDENCY_ANALYSIS,
  });
  assert.notEqual(result.isError, true, `handoff failed: ${JSON.stringify(result.content)}`);
}

/** Drive the Executor segment into the planner review via the settle boundary. */
async function settleIntoReview(harness: MockPiHarness): Promise<void> {
  await harness.dispatchTurnStart();
  await harness.dispatchMessageEnd(ASSISTANT_REPLY);
  const review = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
  assert.equal(review.continue, true);
  assert.equal((review.entries[0]?.data as { reason?: string } | undefined)?.reason, "review");
}

function setDurable(on: boolean): void {
  if (on) process.env[PI_DURABLE_SESSION_ID_ENV] = "task-ledger-durable";
  else delete process.env[PI_DURABLE_SESSION_ID_ENV];
}

// ---------------------------------------------------------------------------
// Two serial tasks completed -> settled ledger in the review tail
// ---------------------------------------------------------------------------

test("two serial tasks completed: the review tail carries the settled <task_results> ledger and results-0.json is written", async () => {
  const { harness, runtime } = await setup();
  try {
    const tasks = [task("task-a", [], ["src/a/**"]), task("task-b", ["task-a"], ["src/b/**"])];
    await handOffTasks(harness, tasks);

    assert.ok(runtime.taskRun !== null, "the handoff opens the task run");
    assert.equal(runtime.taskRun.round, 0);
    assert.deepEqual(runtime.taskRun.order, ["task-a", "task-b"]);

    for (const params of [
      { id: "task-a", status: "running" },
      { id: "task-a", status: "completed", summary: "first slice done", verifyPassed: true },
      { id: "task-b", status: "running" },
      { id: "task-b", status: "completed", summary: "second slice done", verifyPassed: true },
    ]) {
      const result = await executeTaskUpdate(harness, params);
      assert.notEqual(result.isError, true, `update failed: ${JSON.stringify(result.content)}`);
    }

    await settleIntoReview(harness);

    // The ledger is settled, NOT cleared: the review tail keeps rendering it.
    assert.deepEqual(taskStatuses(runtime), { "task-a": "completed", "task-b": "completed" });
    assert.equal(entryReasons(harness).at(-1), "review");

    const tail = await tailStateOf(harness);
    assert.ok(tail.includes("<task_results>"), "the review tail carries the ledger");
    assert.ok(tail.includes('"status":"completed"'));
    assert.equal(
      (tail.match(/"status":"completed"/g) ?? []).length,
      2,
      "both completed tasks render",
    );

    // results-<round>.json: the hooks read the session id defensively and
    // degrade to the shared subdirectory ("session").
    const resultsPath = join(planArtifactsDir(""), "results-0.json");
    assert.ok(existsSync(resultsPath), "results-0.json is written at the settle entry point");
    const results = JSON.parse(readFileSync(resultsPath, "utf8")) as { id: string; status: string }[];
    assert.deepEqual(
      results.map((entry) => [entry.id, entry.status]),
      [["task-a", "completed"], ["task-b", "completed"]],
    );
  } finally {
    harness.dispose();
  }
});

test("a failed task blocks its dependent while an independent task continues", async () => {
  const { harness, runtime } = await setup();
  try {
    const tasks = [
      task("task-a", [], ["src/a/**"]),
      task("task-b", ["task-a"], ["src/b/**"]),
      task("task-c", [], ["src/c/**"]),
    ];
    await handOffTasks(harness, tasks);

    for (const params of [
      { id: "task-a", status: "running" },
      { id: "task-a", status: "failed", error: "build exploded" },
      { id: "task-c", status: "running" },
      { id: "task-c", status: "completed", summary: "independent done", verifyPassed: true },
    ]) {
      const result = await executeTaskUpdate(harness, params);
      assert.notEqual(result.isError, true, `update failed: ${JSON.stringify(result.content)}`);
    }

    await settleIntoReview(harness);

    assert.deepEqual(taskStatuses(runtime), {
      "task-a": "failed",
      "task-b": "blocked",
      "task-c": "completed",
    });
    const blocked = runtime.taskRun?.tasks.find((entry) => entry.id === "task-b");
    assert.equal(blocked?.blockedBy, "task-a", "the dependent records its blocking dependency");

    const tail = await tailStateOf(harness);
    assert.ok(tail.includes("<task_results>"));
    assert.ok(tail.includes('"status":"failed"'));
    assert.ok(tail.includes('"status":"blocked"'));
    assert.ok(tail.includes('"blockedBy":"task-a"'));
    assert.ok(tail.includes('"status":"completed"'), "the independent task keeps running");
  } finally {
    harness.dispose();
  }
});

test("out-of-scope writes are recorded on the running task and surface in <task_results>", async () => {
  const { harness, runtime } = await setup();
  try {
    await handOffTasks(harness, [task("task-a", [], ["src/**"]), task("task-b", ["task-a"], ["src/b/**"])]);
    const started = await executeTaskUpdate(harness, { id: "task-a", status: "running" });
    assert.notEqual(started.isError, true);

    await harness.dispatchTurnStart(); // lock the executor step role

    // In-scope write: recorded as evidence-free, never denied.
    const inScope = await harness.dispatchToolCall({
      toolCallId: "write-ok",
      toolName: "write",
      input: { path: "src/a/ok.txt" },
    });
    assert.equal(inScope.blocked, false, "writes are record-only, never denied");
    assert.equal(runtime.taskRun?.tasks[0]?.scopeViolations.length, 0);

    // Out-of-scope write: recorded on the running task.
    const outOfScope = await harness.dispatchToolCall({
      toolCallId: "write-evil",
      toolName: "write",
      input: { path: "etc/evil.txt" },
    });
    assert.equal(outOfScope.blocked, false);
    assert.equal(
      runtime.taskRun?.tasks[0]?.scopeViolations.length,
      1,
      "the breach is appended to the running task",
    );
    assert.match(runtime.taskRun?.tasks[0]?.scopeViolations[0] ?? "", /etc\/evil\.txt/);

    await settleIntoReview(harness);

    const tail = await tailStateOf(harness);
    assert.ok(tail.includes("<task_results>"));
    assert.ok(tail.includes("etc/evil.txt"), "the breach surfaces in the ledger");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Both entry points settle the ledger
// ---------------------------------------------------------------------------

test("stable: the turn_end Guardrail review entry point also settles the ledger", async () => {
  const { harness, runtime } = await setup();
  try {
    await handOffTasks(harness, [task("task-a", [], ["src/**"]), task("task-b", ["task-a"], ["src/b/**"])]);
    await executeTaskUpdate(harness, { id: "task-a", status: "running" });

    // Trip the tool-failure Guardrail inside the executor step.
    await harness.dispatchTurnStart();
    for (const index of [0, 1]) {
      await harness.dispatchToolExecutionEnd({
        toolCallId: `fail-${index}`,
        toolName: "bash",
        result: {
          content: [{ type: "text", text: "Command exited with code 2" }],
          structuredContent: { exit_code: 2 },
        },
        isError: false,
      });
    }
    const boundary = await harness.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(boundary.continue, true, "stable turn_end keeps the 0.2.1 return shape");
    assert.equal((boundary.entries[0]?.data as { reason?: string } | undefined)?.reason, "tool-failures");

    assert.deepEqual(
      taskStatuses(runtime),
      { "task-a": "cancelled", "task-b": "blocked" },
      "the run is settled, not cleared",
    );
    assert.ok(existsSync(join(planArtifactsDir(""), "results-0.json")));

    const tail = await tailStateOf(harness);
    assert.match(tail, /<orchestrator-state role="planner" mode="review">/);
    assert.ok(tail.includes("<task_results>"), "the review tail carries the ledger");
  } finally {
    harness.dispose();
  }
});

test("durable: the settle executor branch is the only review path and settles the ledger too", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await handOffTasks(harness, [task("task-a", [], ["src/**"]), task("task-b", ["task-a"], ["src/b/**"])]);
    await executeTaskUpdate(harness, { id: "task-a", status: "running" });
    await settleIntoReview(harness);

    assert.deepEqual(
      taskStatuses(runtime),
      { "task-a": "cancelled", "task-b": "blocked" },
      "the run is settled, not cleared",
    );
    assert.ok(existsSync(join(planArtifactsDir(""), "results-0.json")));

    const tail = await tailStateOf(harness);
    assert.match(tail, /<orchestrator-state role="planner" mode="review">/);
    assert.ok(tail.includes("<task_results>"), "the review tail carries the ledger");
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

test("a done boundary clears the task run", async () => {
  const { harness, runtime } = await setup();
  try {
    await handOffTasks(harness, [task("task-a", [], ["src/**"]), task("task-b", ["task-a"], ["src/b/**"])]);
    await executeTaskUpdate(harness, { id: "task-a", status: "running" });
    await settleIntoReview(harness);
    assert.ok(runtime.taskRun !== null, "the review keeps the ledger open");

    // The planner delivers: the settle done branch closes the round.
    await harness.dispatchMessageEnd(ASSISTANT_REPLY);
    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, false);
    assert.equal(entryReasons(harness).at(-1), "done");
    assert.equal(runtime.taskRun, null, "done clears the task run");

    const tail = await tailStateOf(harness);
    assert.ok(!tail.includes("<task_results>"), "no ledger after done");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// taskRun leftovers (review S-1): an abandoned run must not ride into the
// next review's <task_results>
// ---------------------------------------------------------------------------

test("an executor Stop followed by a new user turn clears the abandoned task run; the next review tail carries no stale ledger", async () => {
  const { harness, runtime } = await setup();
  try {
    const tasks = [task("task-a", [], ["src/a/**"]), task("task-b", ["task-a"], ["src/b/**"])];
    await handOffTasks(harness, tasks);
    assert.ok(runtime.taskRun !== null, "the handoff opens the task run");

    // Stop mid-Executor, then the user opens a new turn.
    await harness.dispatchAgentSettled(true);
    await harness.dispatchBeforeAgentStart("user", "drop it and plan something else");
    assert.equal(runtime.taskRun, null, "the new user turn clears the abandoned run");
    assert.equal(runtime.pendingAbortResume, null, "the executor marker is dropped");

    // The new plan hands off WITHOUT tasks: no fresh run opens, and the
    // review tail must not render the abandoned graph.
    const result = await executeHandoff(harness, { plan: PLAN });
    assert.notEqual(result.isError, true);
    assert.equal(runtime.taskRun, null);
    await settleIntoReview(harness);
    const tail = await tailStateOf(harness);
    assert.ok(
      !tail.includes("<task_results>"),
      "no abandoned task graph rides into the review tail",
    );
    assert.ok(!tail.includes("task-a"), "the old task ids are gone from the tail");
  } finally {
    harness.dispose();
  }
});

test("switching to a physical model during the review clears the settled task run (model-changed)", async () => {
  const { harness, runtime } = await setup();
  try {
    const tasks = [task("task-a", [], ["src/a/**"]), task("task-b", ["task-a"], ["src/b/**"])];
    await handOffTasks(harness, tasks);
    await settleIntoReview(harness);
    assert.ok(runtime.taskRun !== null, "the review keeps the settled ledger open");

    const physical: MockModel = {
      provider: "phys-prov",
      id: "phys-model-1",
      name: "Physical Model",
      api: "openai-completions",
      contextWindow: 100_000,
      maxTokens: 4_096,
      thinking: false,
      hasAuth: true,
      virtual: false,
    };
    harness.registerModel(physical);
    await harness.dispatchModelSelect(physical, harness.currentModelModel, "set");

    assert.equal(runtime.taskRun, null, "model-changed drops the ledger of the exited plan");
    assert.equal(runtime.pendingAbortResume, null, "no Stop-recovery marker survives the exit");
    assert.equal(runtime.getState().role, null);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// S-1: an abandoned ledger must not survive into the next review
// ---------------------------------------------------------------------------

test("executor Stop, a new user turn (which clears the ledger), then a no-tasks handoff leave no stale <task_results> in the review tail (S-1)", async () => {
  const { harness, runtime } = await setup();
  try {
    await handOffTasks(harness, [task("task-a", [], ["src/**"]), task("task-b", ["task-a"], ["src/b/**"])]);
    await executeTaskUpdate(harness, { id: "task-a", status: "running" });

    // Stop while the Executor is mid-run:
    await harness.dispatchAgentSettled(true);
    assert.ok(runtime.taskRun !== null, "the abandoned run is still staged before the new turn");

    // The next user turn opens a fresh plan; the new handoff carries NO tasks.
    await harness.dispatchBeforeAgentStart("user", "take a new direction");
    const result = await executeHandoff(harness, { plan: PLAN });
    assert.notEqual(result.isError, true, `handoff failed: ${JSON.stringify(result.content)}`);
    assert.equal(
      runtime.taskRun,
      null,
      "S-1: the new user turn already cleared the stale ledger; the no-tasks handoff keeps it clear",
    );

    await settleIntoReview(harness);
    const tail = await tailStateOf(harness);
    assert.match(tail, /<orchestrator-state role="planner" mode="review">/);
    assert.ok(
      !tail.includes("<task_results>"),
      "the abandoned task graph must not render into the new review",
    );
  } finally {
    harness.dispose();
  }
});

// S-1, send-back variant: a review send-back (no new user turn) whose new
// plan carries NO task graph goes through the handoff tool alone — the tool's
// `runtime.taskRun = null` is then the only thing clearing the settled
// ledger, so the next review tail must not render the abandoned graph.
test("a review send-back handoff without a task graph clears the settled ledger; the next review tail carries no stale <task_results>", async () => {
  const { harness, runtime } = await setup();
  try {
    await handOffTasks(harness, [task("task-a", [], ["src/**"]), task("task-b", ["task-a"], ["src/b/**"])]);
    await executeTaskUpdate(harness, { id: "task-a", status: "running" });

    // The Executor stops mid-run and the settle boundary opens the planner
    // review; the ledger is settled, not cleared.
    await settleIntoReview(harness);
    assert.ok(runtime.taskRun !== null, "the review keeps the settled ledger open");

    // The planner review step begins (a continuation segment, NOT a new user
    // turn — no `before_agent_start`), then the review sends the plan back
    // WITHOUT a task graph: only the handoff tool can clear the ledger here.
    await harness.dispatchTurnStart();
    const result = await executeHandoff(harness, {
      plan: PLAN,
      notes: "drop the task graph, run the work serially",
    });
    assert.notEqual(result.isError, true, `handoff failed: ${JSON.stringify(result.content)}`);
    assert.equal(
      runtime.taskRun,
      null,
      "S-1: the send-back no-tasks handoff clears the settled ledger",
    );

    await settleIntoReview(harness);
    const tail = await tailStateOf(harness);
    assert.match(tail, /<orchestrator-state role="planner" mode="review">/);
    assert.ok(
      !tail.includes("<task_results>"),
      "the abandoned task graph must not render into the next review",
    );
    assert.ok(!tail.includes("task-a"), "the old task ids are gone from the tail");
  } finally {
    harness.dispose();
  }
});

