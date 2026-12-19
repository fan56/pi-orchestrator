/**
 * Layer 2 — WP-14a Stop recovery (design §5 WP-14a behaviors 1-3, §4.9,
 * §4.10 contract (f)).
 *
 * An aborted run no longer writes a `done(aborted)` banner at settle: it
 * stages `runtime.pendingAbortResume`, which the next run consumes:
 *
 *   - planner review + plan  → `planner-review`: the user's next turn writes
 *     `done(aborted)` BEFORE the `user` entry (entry order is load-bearing);
 *     a non-user-driven run instead becomes `resumePending` — the tail
 *     carries the resume lead, the review round stays untouched and no role
 *     entry is written;
 *   - executor mid-run       → `executor`: dropped by the next user turn,
 *     which keeps the interrupted invariant (prev executor + user reason).
 *
 * An off landing clears the marker through `resetSessionScopedState()`.
 *
 * Per the v4 contract, `userTurnInRun` is true only for turns that saw
 * `before_agent_start` — a durable busy-time queued input never triggers the
 * user-turn transition, so it writes no `user` entry and never consumes the
 * marker; the "done(aborted) before user entry" order is asserted on the
 * stable path (test 2).
 *
 * These tests wire the REAL hooks with a real `SessionRuntime` the test owns
 * (the composition root keeps its runtime private by design), plus the real
 * handoff tool and commands, so the resume fields are directly observable.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { MockModel, MockSessionEntry } from "./harness.ts";
import { createMockPiHarness, type MockPiHarness } from "./harness.ts";
import { isVirtualModel, registerInitialVirtualModel } from "../../src/runtime/virtual-model.ts";
import { registerOrchestratorCommands } from "../../src/runtime/commands.ts";
import { PI_DURABLE_SESSION_ID_ENV } from "../../src/runtime/continuation-budget.ts";
import { registerOrchestratorHooks } from "../../src/runtime/hooks.ts";
import {
  createSessionRuntime,
  type SessionRuntime,
} from "../../src/runtime/session-runtime.ts";
import { ENTRY_ROLE } from "../../src/core/types.ts";
import { startTaskRun } from "../../src/core/task-ledger.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";
import { createHandoffTool } from "../../src/tools/handoff.ts";
import { registerLoadTimeTools } from "../../src/tools/registry.ts";
import { tailStateOf } from "./tail-state-helpers.ts";

const PLAN = "# Plan\n## Goal\nShip it.\n## Steps\n1. implement\n## Verification\n- tests green";

const ASSISTANT_REPLY = {
  role: "assistant",
  content: [{ type: "text", text: "Implemented and verified." }],
  stopReason: "stop",
  timestamp: 20,
};

interface Setup {
  readonly harness: MockPiHarness;
  readonly runtime: SessionRuntime;
}

/** Real hooks + own runtime, so the resume fields are directly observable. */
async function setup(): Promise<Setup> {
  const harness = createMockPiHarness();
  const runtime = createSessionRuntime({ configStore: new ConfigStore(harness.configPath) });
  registerInitialVirtualModel(harness.pi, runtime);
  registerLoadTimeTools(harness.pi, runtime, createHandoffTool(harness.pi, runtime));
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

interface HandoffToolResult {
  isError?: boolean;
}

async function executeHandoff(
  harness: MockPiHarness,
  params: Record<string, unknown> = { plan: PLAN },
): Promise<HandoffToolResult> {
  const tool = harness.getRegisteredTool("orchestrator_handoff");
  assert.ok(tool !== undefined, "the handoff tool must be registered");
  const execute = tool.definition.execute as (
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<HandoffToolResult>;
  return execute("stop-resume-handoff", params, undefined, undefined, harness.getToolContext());
}

function roleEntries(harness: MockPiHarness, reason?: string): MockSessionEntry[] {
  return harness.getBranch().filter(
    (entry) =>
      entry.customType === ENTRY_ROLE &&
      (reason === undefined || (entry.data as { reason?: string } | undefined)?.reason === reason),
  );
}

function entryData(entry: MockSessionEntry | undefined): Record<string, unknown> {
  return (entry?.data ?? {}) as Record<string, unknown>;
}

/**
 * Drive planner first-pass -> Executor -> planner review through the real
 * settle boundary. The chain stays alive afterwards (contract (f): the
 * review continuation segment keeps `isRunning` true until a settle).
 */
async function driveToReview(harness: MockPiHarness): Promise<void> {
  await activate(harness);
  await harness.dispatchBeforeAgentStart("user", "long task");
  const result = await executeHandoff(harness);
  assert.notEqual(result.isError, true);
  await harness.dispatchTurnStart();
  await harness.dispatchMessageEnd(ASSISTANT_REPLY);
  const review = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
  assert.equal(review.continue, true);
  assert.equal(entryData(review.entries[0]).reason, "review");
}

/** Turn the durable-host signal on/off (fresh read on every hook call). */
function setDurable(on: boolean): void {
  if (on) process.env[PI_DURABLE_SESSION_ID_ENV] = "stop-resume-durable";
  else delete process.env[PI_DURABLE_SESSION_ID_ENV];
}

// ---------------------------------------------------------------------------
// Behavior 1 + 3: Stop during the planner review -> marker -> resume
// ---------------------------------------------------------------------------

test("Stop during the planner review stages a marker; a non-user-driven run resumes with the resume lead and the review round unchanged", async () => {
  const { harness, runtime } = await setup();
  try {
    await driveToReview(harness);
    await harness.dispatchAgentSettled(true); // Stop mid-review

    assert.deepEqual(runtime.pendingAbortResume, { kind: "planner-review" });
    assert.equal(
      roleEntries(harness, "done").length,
      0,
      "a Stop no longer writes the done(aborted) banner at settle",
    );
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "review");

    // Non-user-driven run (settle continuation / restart resume): agent_start
    // only, no `before_agent_start`, no user turn.
    const branchLength = harness.getBranch().length;
    await harness.startRunWithoutBeforeAgentStart();
    const tail = await tailStateOf(harness);

    assert.match(tail, /Resume: your previous reply ended without a handoff/);
    assert.match(tail, /Review round 0\/2/, "the review round is untouched by the resume");
    assert.equal(
      harness.getBranch().length,
      branchLength,
      "the resume consumption writes no role entry",
    );
    assert.equal(runtime.pendingAbortResume, null, "the marker is consumed");
    assert.equal(runtime.resumePending, true);
  } finally {
    harness.dispose();
  }
});

test("the resume flag clears when the next role entry lands", async () => {
  const { harness, runtime } = await setup();
  try {
    await driveToReview(harness);
    await harness.dispatchAgentSettled(true);
    await harness.startRunWithoutBeforeAgentStart();
    const resumedTail = await tailStateOf(harness);
    assert.match(resumedTail, /Resume: your previous reply ended without a handoff/);
    assert.equal(runtime.resumePending, true);

    // The planner hands off again — the executor role entry lands.
    const sentBack = await executeHandoff(harness);
    assert.notEqual(sentBack.isError, true);
    const tail = await tailStateOf(harness);

    assert.doesNotMatch(tail, /Resume: your previous reply/, "the resume lead ends with the role entry");
    assert.match(tail, /<orchestrator-state role="executor">/);
    assert.equal(runtime.resumePending, false);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Behavior 2: the user's next turn writes done(aborted) BEFORE the user entry
// ---------------------------------------------------------------------------

test("stable: the user's next turn writes done(aborted) first, then the user entry", async () => {
  const { harness, runtime } = await setup();
  try {
    await driveToReview(harness);
    await harness.dispatchAgentSettled(true);
    assert.deepEqual(runtime.pendingAbortResume, { kind: "planner-review" });

    const usersBefore = roleEntries(harness, "user").length;
    await harness.dispatchBeforeAgentStart("user", "how far did it get?");

    const entries = roleEntries(harness);
    const done = entryData(entries.at(-2));
    const user = entryData(entries.at(-1));
    assert.equal(done.reason, "done", "the banner entry comes FIRST");
    assert.equal(done.aborted, true);
    assert.equal(done.reviewRound, 0);
    assert.equal(user.reason, "user", "the user entry opens the new turn");
    assert.equal(roleEntries(harness, "user").length, usersBefore + 1);
    assert.equal(runtime.pendingAbortResume, null, "the marker is consumed");

    const tail = await tailStateOf(harness);
    assert.doesNotMatch(tail, /Resume: your previous reply/, "a user-driven turn never resumes");
    assert.match(tail, /first pass/);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// v4 contract: durable busy-time queued input never consumes the marker
// ---------------------------------------------------------------------------

test("durable: a busy-time queued input writes no user entry and never consumes the resume marker", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await driveToReview(harness);
    // Busy-time input while the chain is still active: observed, queued,
    // never delivered (the durable host drops it — A-2).
    await harness.dispatchInput({ text: "queued message", source: "interactive" });
    assert.equal(runtime.queuedInputsInChain, 1);
    await harness.dispatchAgentSettled(true); // Stop mid-review

    assert.deepEqual(runtime.pendingAbortResume, { kind: "planner-review" });
    assert.equal(
      roleEntries(harness, "user").length,
      1,
      "the queued busy-time input never triggers the user-turn transition",
    );

    // The compensated run that follows is NOT user-driven: it resumes.
    const branchLength = harness.getBranch().length;
    await harness.startRunWithoutBeforeAgentStart();
    const tail = await tailStateOf(harness);
    assert.match(tail, /Resume: your previous reply ended without a handoff/);
    assert.match(tail, /Review round 0\/2/);
    assert.equal(harness.getBranch().length, branchLength);
    assert.equal(runtime.pendingAbortResume, null);
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Behavior 1 (executor kind) + behavior 2 (drop)
// ---------------------------------------------------------------------------

test("Stop during the Executor stages the executor marker; the next user turn drops it without a done entry", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "long task");
    const result = await executeHandoff(harness);
    assert.notEqual(result.isError, true);
    await harness.dispatchTurnStart();
    await harness.dispatchAgentSettled(true); // Stop mid-executor

    assert.deepEqual(runtime.pendingAbortResume, { kind: "executor" });
    assert.equal(
      roleEntries(harness, "done").length,
      0,
      "an executor abort writes no banner either",
    );

    const rolesBefore = roleEntries(harness).length;
    await harness.dispatchBeforeAgentStart("user", "what happened?");

    assert.equal(roleEntries(harness).length, rolesBefore + 1, "only the user entry is written");
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "user");
    assert.equal(runtime.pendingAbortResume, null);

    const tail = await tailStateOf(harness);
    assert.match(
      tail,
      /The user interrupted the Executor mid-task/,
      "the dropped executor marker keeps the interrupted invariant",
    );
    assert.doesNotMatch(tail, /Resume: your previous reply/);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Contract (f): continuation-segment Stop / off, marker cleared by off
// ---------------------------------------------------------------------------

test("continuation-segment Stop stages the marker; a later streaming off lands pendingOff and clears every session-scoped field", async () => {
  const { harness, runtime } = await setup();
  try {
    await driveToReview(harness);
    assert.equal(runtime.isRunning, true, "the review continuation segment keeps the run alive");

    await harness.dispatchAgentSettled(true); // Stop inside the continuation segment
    assert.deepEqual(runtime.pendingAbortResume, { kind: "planner-review" });

    // The host restarts the segment (agent_start only); the marker survives
    // and becomes a pending resume.
    await harness.startRunWithoutBeforeAgentStart();
    assert.equal(runtime.isRunning, true);
    const tail = await tailStateOf(harness);
    assert.match(tail, /Resume: your previous reply ended without a handoff/);

    // /orchestrator off while `isRunning` is true takes the streaming path.
    await harness.runCommand("orchestrator", "off");
    assert.ok(
      harness.notifications.some((notice) => /after the current step/.test(notice.message)),
      "an off during the resumed segment must take the pendingOff streaming path",
    );
    const boundary = await harness.dispatchTurnEnd({ outcome: "completed", turnIndex: 1 });
    assert.equal(entryData(boundary.entries.at(-1)).reason, "off");
    assert.equal(boundary.continue, false);

    assert.equal(runtime.pendingOff, false, "the off is landed");
    assert.equal(runtime.pendingAbortResume, null);
    assert.equal(runtime.resumePending, false);
    assert.equal(runtime.taskRun, null);
    assert.deepEqual(runtime.scopeViolations, []);
    assert.equal(runtime.getState().role, null);
  } finally {
    harness.dispose();
  }
});

test("an immediate off clears a staged resume marker", async () => {
  const { harness, runtime } = await setup();
  try {
    await driveToReview(harness);
    await harness.dispatchAgentSettled(true);
    assert.deepEqual(runtime.pendingAbortResume, { kind: "planner-review" });

    await harness.runCommand("orchestrator", "off"); // idle: immediate landing
    assert.equal(runtime.pendingAbortResume, null);

    // A later re-activation + user turn writes no deferred banner.
    await harness.runCommand("orchestrator", "on");
    await harness.dispatchBeforeAgentStart("user", "fresh start");
    assert.equal(roleEntries(harness, "done").length, 0);
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "user");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// S-2: a staged marker must not fabricate done(aborted) after a model
// switch away and back
// ---------------------------------------------------------------------------

test("Stop during review, a physical switch and re-activation, then a user turn: no done(aborted) banner is fabricated", async () => {
  const { harness, runtime } = await setup();
  try {
    await driveToReview(harness);
    await harness.dispatchAgentSettled(true); // Stop mid-review
    assert.deepEqual(runtime.pendingAbortResume, { kind: "planner-review" });

    // Switch to a physical model (model-changed), then back to the virtual
    // one (activate).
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
    assert.equal(runtime.pendingAbortResume, null, "model-changed clears the staged marker");
    const virtual = harness.findModel("orchestrator", "orchestrator");
    assert.ok(virtual !== undefined);
    await harness.dispatchModelSelect(virtual, harness.currentModelModel, "set");

    // The next user turn must not fabricate the deferred banner.
    await harness.dispatchBeforeAgentStart("user", "continue from here");
    assert.equal(
      roleEntries(harness, "done").length,
      0,
      "a plan-less planner state must not produce a done(aborted) banner",
    );
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "user");
    assert.equal(runtime.pendingAbortResume, null);
  } finally {
    harness.dispose();
  }
});

test("a staged planner-review marker meeting a plan-less planner state is dropped without a done entry (consumer guard)", async () => {
  const { harness, runtime } = await setup();
  try {
    // Re-activated session: role planner, plan null (no review in flight).
    await activate(harness);
    // Simulate a marker that survived into this state (any non-user path
    // that re-activated without clearing it).
    runtime.pendingAbortResume = { kind: "planner-review" };

    await harness.dispatchBeforeAgentStart("user", "fresh question");

    assert.equal(
      roleEntries(harness, "done").length,
      0,
      "the consumer guard drops the marker: no done(aborted) entry",
    );
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "user");
    assert.equal(runtime.pendingAbortResume, null, "the marker is consumed either way");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// C-1: an off landing for an INACTIVE session writes no off entry
// ---------------------------------------------------------------------------

test("an off during an inactive session's streaming run lands without writing an off entry", async () => {
  const { harness, runtime } = await setup();
  try {
    // No activation: role stays null. A running segment (agent_start
    // compensation only) makes `/orchestrator off` take the streaming path.
    await harness.startRunWithoutBeforeAgentStart();
    assert.equal(runtime.isRunning, true);
    assert.equal(runtime.getState().role, null);

    await harness.runCommand("orchestrator", "off");
    assert.ok(
      harness.notifications.some((notice) => /after the current step/.test(notice.message)),
      "the streaming pendingOff path is taken",
    );

    const boundary = await harness.dispatchTurnEnd({ outcome: "completed", turnIndex: 0 });
    assert.equal(runtime.pendingOff, false, "the off is landed");
    assert.equal(runtime.getState().role, null);
    assert.equal(runtime.taskRun, null, "the session-scoped cleanup still runs");
    const offEntries = harness.getBranch().filter(
      (entry) =>
        entry.customType === ENTRY_ROLE &&
        (entry.data as { reason?: string } | undefined)?.reason === "off",
    );
    assert.equal(offEntries.length, 0, "no prev:null off entry for an inactive session");
    assert.equal(boundary.entries.length, 0, "the boundary returns no entries");
    assert.equal(boundary.continue, false);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// N3: state-cleanup symmetry for the model-changed write points
// ---------------------------------------------------------------------------

test("before_agent_start model-changed clears the task ledger and the staged abort-resume marker", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "open the plan");
    // Stage exactly the two fields the write point must clear: a live task
    // ledger and a Stop-recovery marker (as if a Stop had happened before).
    runtime.taskRun = startTaskRun(
      [{ id: "t-1", dependsOn: [], writes: [], title: "T", instruction: "do it", verify: "true" }],
      ["t-1"],
      1,
    );
    runtime.pendingAbortResume = { kind: "planner-review" };

    // Switch to a physical model WITHOUT model_select (a host restore): the
    // harness's selected model is set directly, so no model_select event
    // fires and the switch only becomes visible to before_agent_start.
    const physical: MockModel = {
      provider: "phys-prov",
      id: "phys-model-2",
      name: "Physical Model Two",
      api: "openai-completions",
      contextWindow: 100_000,
      maxTokens: 4_096,
      thinking: false,
      hasAuth: true,
      virtual: false,
    };
    harness.registerModel(physical);
    (harness as unknown as { currentModel: MockModel }).currentModel = physical;
    await harness.dispatchBeforeAgentStart("user", "next turn on a physical model");

    assert.equal(runtime.taskRun, null, "model-changed drops the ledger of the exited plan");
    assert.equal(runtime.pendingAbortResume, null, "model-changed drops the staged marker");
    assert.equal(
      roleEntries(harness, "done").length,
      0,
      "no done(aborted) banner may be fabricated by the switch",
    );
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "model-changed");
  } finally {
    harness.dispose();
  }
});

test("explicit virtual-model activation (model_select) clears a staged abort-resume marker", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "open the plan");
    runtime.pendingAbortResume = { kind: "planner-review" };

    // An explicit model_select of the virtual model takes the activate
    // branch (the handler is not gated by the command's internalModelSwitch).
    const virtual = harness.findModel("orchestrator", "orchestrator");
    assert.ok(virtual !== undefined);
    await harness.dispatchModelSelect(virtual, harness.currentModelModel, "set");

    assert.equal(runtime.pendingAbortResume, null, "activation drops the staged marker");
    assert.equal(
      roleEntries(harness, "done").length,
      0,
      "no done(aborted) banner may be fabricated by the activation",
    );
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "activate");
  } finally {
    harness.dispose();
  }
});
