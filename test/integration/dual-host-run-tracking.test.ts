/**
 * Layer 2 — run-chain tracking and busy-time input observation (design §2 /
 * §3.1 rules 1-2, §8 C-05a) plus the run-start compensation path (design
 * §3.1 rules 3-6, §8 C-05b).
 *
 * C-05a acceptance items:
 *
 *   I-R1  the stable start path writes exactly ONE `user` entry per turn;
 *   I-R6  `source: "extension"` input and idle input record no marker;
 *   I-R7  input arriving while an off is pending records no marker;
 *   I-R12 after a user-turn transition `userTurnInRun` is true and
 *         `agent_settled` clears it (pending input moves to `carriedRunInput`).
 *
 * C-05b acceptance items:
 *
 *   I-R2  a stable continuation segment compensates: zero new entries and
 *         `isRunning` true;
 *   I-R3  a durable queued-input run writes exactly one `user` entry
 *         (`prev: executor`) and classifies the text once;
 *   I-R4  a restart-style resume compensates without writing any entry;
 *   I-R5  under both A-1 orders the queued-input run's FIRST request is
 *         already the compensated planner first pass;
 *   I-R8  a continuation after a busy-time steer writes no `user` entry;
 *   I-R9  after a settle the host restarts on the queued input: request-first
 *         does NOT compensate, the following `agent_start` does;
 *   I-R10 the `turn_start` compensation precedes the `stepRole` lock, so the
 *         queued-input run's first step is the planner;
 *   I-R11 with `agentEndPerSegment=false` (A-3 false) the next segment is
 *         still compensated.
 *
 * These tests wire the REAL hooks (`registerOrchestratorHooks`) with a real
 * `SessionRuntime` the test owns, so the new run-level flags are directly
 * observable: the composition root keeps its runtime private and must not
 * grow a test seam (C-05a file list), and the harness cannot reach it either.
 * Activation drives the real `switchToVirtualModel` and the same entry
 * sequence `/orchestrator on` uses, against the mock host.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { DecisionCallerDeps, DecisionRegistryLike } from "../../src/core/decision/caller.ts";
import { decisionCaller } from "../../src/core/decision/caller.ts";
import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { ENTRY_ROLE } from "../../src/core/types.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";
import { registerOrchestratorHooks } from "../../src/runtime/hooks.ts";
import {
  createSessionRuntime,
  type SessionRuntime,
} from "../../src/runtime/session-runtime.ts";
import {
  isVirtualModel,
  registerInitialVirtualModel,
  switchToVirtualModel,
} from "../../src/runtime/virtual-model.ts";
import { createMockPiHarness, type MockPiHarness, type MockSessionEntry } from "./harness.ts";

const PLAN = "# Plan\n## Goal\nShip the change.\n## Steps\n1. implement\n## Verification\n- tests green";

interface Setup {
  readonly harness: MockPiHarness;
  readonly runtime: SessionRuntime;
  /** Mutation counter wired to the classifier mock when `decision: true`. */
  readonly classifyCalls: { count: number };
}

interface SetupOptions {
  readonly config?: Partial<OrchestratorConfigFile>;
  /** Wire the real decision caller so `classifyUserTurn` reaches the mock. */
  readonly decision?: boolean;
  readonly runOrder?: "start-first" | "request-first";
  readonly agentEndPerSegment?: boolean;
}

/** Real hooks + own runtime, so run-tracking flags are observable. */
async function setup(options: SetupOptions = {}): Promise<Setup> {
  const harness = createMockPiHarness({
    ...(options.runOrder !== undefined ? { runOrder: options.runOrder } : {}),
    ...(options.agentEndPerSegment !== undefined
      ? { agentEndPerSegment: options.agentEndPerSegment }
      : {}),
  });
  if (options.config !== undefined) {
    const base = JSON.parse(harness.readConfigForTest()) as OrchestratorConfigFile;
    harness.writeConfig({ ...base, ...options.config });
  }
  const runtime = createSessionRuntime({ configStore: new ConfigStore(harness.configPath) });
  const classifyCalls = { count: 0 };
  // Mirrors index.ts: the caller reads the config lazily and grabs the host
  // registry once. The harness registry literal reads `classifierMock` at
  // call time, so injecting the mock afterwards still lands.
  const callerDeps: DecisionCallerDeps = {
    config: () => {
      const cfg = runtime.getEffectiveConfig(harness.cwd);
      return {
        decisionEnabled: cfg.decisionEnabled,
        decisionClassify: cfg.decisionClassify,
        decisionReview: cfg.decisionReview,
        decisionGoal: cfg.decisionGoal,
        decisionBackend: cfg.decisionBackend,
        decisionModel: cfg.decisionModel,
        decisionTimeoutMs: cfg.decisionTimeoutMs,
      };
    },
    registry: harness.getContext().modelRegistry as unknown as DecisionRegistryLike,
  };
  const caller = decisionCaller(callerDeps);
  if (options.decision === true) {
    harness.injectClassifierForTest({
      findOfType: () => ({ id: "jev-latest", provider: "typesafe" }) as never,
      classify: async () => {
        classifyCalls.count += 1;
        return {
          api: "typesafe-system-one",
          provider: "typesafe",
          model: "jev-latest",
          answers: { kind: { type: "choice", choice: "request", confidence: 0.9 } },
          stopReason: "stop",
          timestamp: 0,
        } as never;
      },
    });
  }
  registerInitialVirtualModel(harness.pi, runtime);
  registerOrchestratorHooks(harness.pi, runtime, {
    probeOptionalTools: () => {},
    syncVirtualModelCapacity: () => {},
    ensureDockMounted: () => {},
    validateActivationPreconditions: () => true,
    switchToPhysicalFallback: () => true,
    switchToVirtualModel: async () => true,
    isVirtualModel,
    ...(options.decision === true ? { decisionCaller: () => caller } : {}),
  });
  await harness.dispatchSessionStart();
  return { harness, runtime, classifyCalls };
}

/** Same commit sequence as `/orchestrator on` (commands.ts): model first. */
async function activate(harness: MockPiHarness, runtime: SessionRuntime): Promise<void> {
  const switched = await switchToVirtualModel(harness.pi, runtime, harness.getContext());
  assert.equal(switched, true, "mock host must accept the virtual model");
  harness.pi.appendEntry(ENTRY_ROLE, {
    v: 1,
    role: "planner",
    reason: "activate",
    plan: null,
    notes: null,
    reviewRound: 0,
    prev: null,
    selection: { provider: "orchestrator", model: "orchestrator" },
  });
  runtime.applyCommittedEntry(harness.getBranch().at(-1));
}

function roleEntries(harness: MockPiHarness, reason?: string): MockSessionEntry[] {
  return harness.getBranch().filter(
    (entry) =>
      entry.customType === ENTRY_ROLE &&
      (reason === undefined || (entry.data as { reason?: string } | undefined)?.reason === reason),
  );
}

/** Read through a function so assertion narrowing cannot type this as `null`. */
function pendingInput(runtime: SessionRuntime): SessionRuntime["pendingRunInput"] {
  return runtime.pendingRunInput;
}

// ---------------------------------------------------------------------------
// I-R1: stable start path writes exactly one `user` entry per turn
// ---------------------------------------------------------------------------

test("I-R1 stable start path writes exactly one user entry per turn", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);

    // First user turn: the normal stable path (before_agent_start).
    await harness.dispatchBeforeAgentStart("user", "build the feature");
    assert.equal(roleEntries(harness, "user").length, 1);
    assert.equal(runtime.userTurnInRun, true);

    // Busy-time queued input observed, then its run starts the normal way —
    // the transition runs once for this prompt, never once per observation.
    await harness.dispatchInput({ text: "second turn", source: "interactive" });
    assert.ok(runtime.pendingRunInput !== null, "busy input must be observed");
    assert.equal(runtime.queuedInputsInChain, 1);
    await harness.dispatchBeforeAgentStart("user", "second turn");
    assert.equal(roleEntries(harness, "user").length, 2);
    assert.equal(runtime.pendingRunInput, null);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R6: extension-issued and idle input are not run inputs
// ---------------------------------------------------------------------------

test("I-R6 extension-source and idle input record no run marker", async () => {
  const { harness, runtime } = await setup();
  try {
    // Idle: no chain is active, so nothing is recorded.
    const idleResult = await harness.dispatchInput({ text: "idle hello", source: "interactive" });
    assert.equal(idleResult, undefined);
    assert.equal(runtime.pendingRunInput, null);
    assert.equal(runtime.queuedInputsInChain, 0);

    // Active chain, but the input is extension-issued (tool-internal).
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "start");
    const extensionResult = await harness.dispatchInput({ text: "tool noise", source: "extension" });
    assert.equal(extensionResult, undefined);
    assert.equal(runtime.pendingRunInput, null);
    assert.equal(runtime.queuedInputsInChain, 0);

    // Control: a real busy-time user input IS recorded, single slot.
    await harness.dispatchInput({ text: "real user input", source: "interactive" });
    const marker = pendingInput(runtime);
    assert.equal(marker?.text, "real user input");
    assert.equal(marker?.source, "interactive");
    assert.equal(runtime.queuedInputsInChain, 1);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R7: no marker while an off is pending
// ---------------------------------------------------------------------------

test("I-R7 input during a pending off records no run marker", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "start");
    runtime.pendingOff = true;

    const result = await harness.dispatchInput({
      text: "queued during off",
      source: "interactive",
    });
    assert.equal(result, undefined);
    assert.equal(runtime.pendingRunInput, null);
    assert.equal(runtime.queuedInputsInChain, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R12: userTurnInRun lifecycle across the user-turn transition and settle
// ---------------------------------------------------------------------------

test("I-R12 user turn sets userTurnInRun; agent_settled clears it and carries input", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    assert.equal(runtime.userTurnInRun, false);

    // The user-turn transition path sets the flag at its entry.
    await harness.dispatchBeforeAgentStart("user", "do it");
    assert.equal(runtime.userTurnInRun, true);
    assert.equal(runtime.chainActive, true);
    assert.equal(runtime.runStarted, true);

    // A busy-time input still pending at settle time moves to carriedRunInput.
    await harness.dispatchInput({ text: "for the next run", source: "interactive" });
    await harness.dispatchAgentSettled(false);
    assert.equal(runtime.userTurnInRun, false);
    assert.equal(runtime.chainActive, false);
    assert.equal(runtime.runStarted, false);
    assert.equal(runtime.pendingRunInput, null);
    assert.equal(runtime.carriedRunInput?.text, "for the next run");
    assert.equal(runtime.chainContinues, 0);
    assert.equal(runtime.queuedInputsInChain, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Session lifecycle events reset all run tracking (design §2 resetRunTracking)
// ---------------------------------------------------------------------------

test("session_start and session_tree reset run tracking, keeping carried input gone", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "start");
    await harness.dispatchInput({ text: "busy input", source: "interactive" });
    assert.equal(runtime.chainActive, true);
    assert.ok(runtime.pendingRunInput !== null);

    await harness.dispatchSessionTree("leaf-2", "leaf-1");
    assert.equal(runtime.chainActive, false);
    assert.equal(runtime.runStarted, false);
    assert.equal(runtime.pendingRunInput, null);
    assert.equal(runtime.carriedRunInput, null);
    assert.equal(runtime.userTurnInRun, false);
    assert.equal(runtime.chainContinues, 0);
    assert.equal(runtime.queuedInputsInChain, 0);
    assert.equal(runtime.finalReview, false);

    // Flags set again are cleared the same way on session_start.
    runtime.chainActive = true;
    runtime.ownContinuationPending = true;
    runtime.toolRendererEngaged = true;
    await harness.dispatchSessionStart();
    assert.equal(runtime.chainActive, false);
    assert.equal(runtime.ownContinuationPending, false);
    assert.equal(runtime.toolRendererEngaged, false);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// C-05b helpers
// ---------------------------------------------------------------------------

/** Commit an executor role entry, like a planner handoff just landed. */
function becomeExecutor(harness: MockPiHarness, runtime: SessionRuntime): void {
  harness.pi.appendEntry(ENTRY_ROLE, {
    v: 1,
    role: "executor",
    reason: "handoff",
    plan: PLAN,
    notes: null,
    reviewRound: 0,
    prev: "planner",
    selection: null,
  });
  runtime.applyCommittedEntry(harness.getBranch().at(-1));
}

function lastUserData(entry: MockSessionEntry | undefined): {
  role?: unknown;
  reason?: unknown;
  prev?: unknown;
} {
  assert.ok(entry !== undefined, "expected at least one matching role entry");
  return (entry.data ?? {}) as { role?: unknown; reason?: unknown; prev?: unknown };
}

// ---------------------------------------------------------------------------
// I-R2: a stable continuation segment compensates without writing any entry
// ---------------------------------------------------------------------------

test("I-R2 stable continuation segment compensates: zero new entries, isRunning true", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "build it");
    becomeExecutor(harness, runtime);

    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, true, "executor settle must request the review continuation");
    assert.equal(runtime.chainContinues, 1);
    await harness.dispatchAgentEnd(); // stable A-3: per-segment agent_end
    const branchLength = harness.getBranch().length;

    // The continuation run starts WITHOUT `before_agent_start` (both hosts).
    await harness.startRunWithoutBeforeAgentStart();

    assert.equal(harness.getBranch().length, branchLength, "a continuation must write no entry");
    assert.equal(roleEntries(harness, "user").length, 1);
    assert.equal(runtime.isRunning, true, "the continuation segment must be running");
    assert.equal(runtime.runStarted, true);
    assert.equal(runtime.chainActive, true);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R3: durable queued-input run writes exactly one user entry and classifies once
// ---------------------------------------------------------------------------

test("I-R3 durable queued-input run writes one user entry (prev executor) and classifies once", async () => {
  const { harness, runtime, classifyCalls } = await setup({
    config: { decisionEnabled: true, decisionClassify: true, decisionTimeoutMs: 5000 },
    decision: true,
  });
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "first task");
    const baselineClassifies = classifyCalls.count;
    assert.equal(baselineClassifies, 1, "the first user turn is classified once");
    becomeExecutor(harness, runtime);

    // Busy-time input queues while the executor run is still going.
    await harness.dispatchInput({ text: "/skill:deploy now", source: "interactive" });
    assert.ok(runtime.pendingRunInput !== null);
    assert.equal(runtime.queuedInputsInChain, 1);

    // The chain closes with the input still pending: it moves to carried.
    await harness.dispatchAgentSettled(false);
    assert.equal(runtime.carriedRunInput?.text, "/skill:deploy now");
    const usersBefore = roleEntries(harness, "user").length;

    // Durable starts the queued-input run WITHOUT `before_agent_start`.
    await harness.startRunWithoutBeforeAgentStart();

    const users = roleEntries(harness, "user");
    assert.equal(users.length, usersBefore + 1, "the compensation writes exactly one user entry");
    const data = lastUserData(users.at(-1));
    assert.equal(data.role, "planner");
    assert.equal(data.prev, "executor");
    assert.equal(runtime.carriedRunInput, null);
    assert.equal(runtime.isRunning, true);
    assert.equal(runtime.runStarted, true);
    assert.equal(
      classifyCalls.count - baselineClassifies,
      1,
      "the compensated text must be classified exactly once",
    );
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R4: a restart-style resume compensates without writing any entry
// ---------------------------------------------------------------------------

test("I-R4 restart-style resume compensates with no entry and no user turn", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "long task");
    becomeExecutor(harness, runtime);
    await harness.dispatchAgentSettled(true); // interrupted; role entries persist

    // Restart: the session rebuilds from the branch, then durable resumes the
    // unfinished run with `agent_start` only (no `before_agent_start`).
    await harness.dispatchSessionStart();
    assert.equal(runtime.getState().role, "executor");
    const branchLength = harness.getBranch().length;

    await harness.startRunWithoutBeforeAgentStart();

    assert.equal(harness.getBranch().length, branchLength, "a resume without input writes no entry");
    assert.equal(runtime.isRunning, true);
    assert.equal(runtime.runStarted, true);
    assert.equal(runtime.chainActive, true);
    assert.equal(runtime.userTurnInRun, false, "no user turn without a usable input");
    assert.equal(runtime.carriedRunInput, null);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R5: both A-1 orders — the queued-input run's first request is already the
// compensated planner first pass
// ---------------------------------------------------------------------------

for (const order of ["start-first", "request-first"] as const) {
  test(`I-R5 ${order}: the queued-input run's first request is the planner first pass`, async () => {
    const { harness, runtime } = await setup({ runOrder: order });
    try {
      await activate(harness, runtime);
      await harness.dispatchBeforeAgentStart("user", "task one");
      becomeExecutor(harness, runtime);

      // Executor -> review continuation: the chain stays ACTIVE (durable
      // keeps the run going without settling when inputs are queued).
      const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
      assert.equal(settle.continue, true);
      await harness.startRunWithoutBeforeAgentStart();
      assert.equal(runtime.ownContinuationPending, false);

      // The user queues a message during the review segment.
      await harness.dispatchInput({ text: "change the approach", source: "interactive" });
      assert.ok(runtime.pendingRunInput !== null);

      // The review settles as done (continue:false); the host then starts the
      // queued-input run WITHOUT settling the chain or firing agent_settled.
      const done = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
      assert.equal(done.continue, false);
      assert.equal(runtime.chainActive, true, "no agent_settled: the chain carries over");
      assert.equal(runtime.runStarted, false, "the settle finally cleared the segment");
      assert.ok(runtime.pendingRunInput !== null, "no settle: the marker is NOT carried");
      const usersBefore = roleEntries(harness, "user").length;

      const messages = await harness.dispatchFirstRunRequest([
        { role: "system", content: "base", sections: {}, timestamp: 0 },
        { role: "user", content: [{ type: "text", text: "change the approach" }] },
      ]);

      // Compensation ran at the run start of THIS segment, before or during
      // the first request: exactly one user entry, planner first pass.
      const users = roleEntries(harness, "user");
      assert.equal(users.length, usersBefore + 1);
      const data = lastUserData(users.at(-1));
      assert.equal(data.role, "planner");
      assert.equal(data.reason, "user");
      assert.equal(runtime.getState().role, "planner");
      assert.equal(runtime.getState().reason, "user");
      assert.equal(runtime.runStarted, true);
      assert.equal(runtime.pendingRunInput, null);
      const events = harness.emittedEvents;
      const requestIndex = events.lastIndexOf("context_with_system");
      const startIndex = events.lastIndexOf("agent_start");
      assert.ok(requestIndex !== -1 && startIndex !== -1);
      if (order === "start-first") {
        assert.ok(startIndex < requestIndex, "agent_start precedes the request");
      } else {
        assert.ok(requestIndex < startIndex, "request-first: the request compensates first");
      }
      // The request the host built carries the role prompt section.
      const sections = (messages[0] as { sections?: Record<string, unknown> } | undefined)?.sections;
      assert.equal(typeof sections?.orchestrator_role, "string");
    } finally {
      harness.dispose();
    }
  });
}

// ---------------------------------------------------------------------------
// I-R8: a continuation after a busy-time steer writes no user entry (rule 6)
// ---------------------------------------------------------------------------

test("I-R8 busy-time steer digested by the run: the continuation writes no user entry", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "build it");
    becomeExecutor(harness, runtime);

    // A busy-time steer is consumed by the CURRENT run (its next generation
    // step), so its marker is a leftover once the settle continues.
    await harness.dispatchInput({ text: "also add tests", source: "interactive" });
    assert.ok(runtime.pendingRunInput !== null);

    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, true);
    assert.equal(runtime.ownContinuationPending, true, "the chain continues by our own request");

    await harness.startRunWithoutBeforeAgentStart();

    assert.equal(roleEntries(harness, "user").length, 1, "the steer must NOT become a user entry");
    assert.equal(runtime.pendingRunInput, null, "the leftover marker is dropped");
    assert.equal(runtime.ownContinuationPending, false);
    assert.equal(runtime.chainContinues, 1);
    assert.equal(runtime.isRunning, true);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R9: settle, then the host restarts on the queued input — request-first
// does not compensate, the following agent_start does
// ---------------------------------------------------------------------------

test("I-R9 request-first after a settle does not compensate; agent_start writes the user entry", async () => {
  const { harness, runtime } = await setup({ runOrder: "request-first" });
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "task one");
    becomeExecutor(harness, runtime);
    await harness.dispatchInput({ text: "next please", source: "interactive" });
    // The chain closes (agent_settled): the queued input moves to carried.
    await harness.dispatchAgentSettled(false);
    assert.equal(runtime.carriedRunInput?.text, "next please");
    const usersBefore = roleEntries(harness, "user").length;

    // A-1 request-first: the first request arrives BEFORE agent_start.
    const messages = await harness.emitContextWithSystem([
      { role: "user", content: [{ type: "text", text: "next please" }] },
    ]);
    assert.equal(
      roleEntries(harness, "user").length,
      usersBefore,
      "carried input is agent_start/turn_start-only: the request must not compensate",
    );
    assert.ok(runtime.carriedRunInput !== null);

    await harness.dispatchAgentStart();

    const users = roleEntries(harness, "user");
    assert.equal(users.length, usersBefore + 1, "agent_start writes the user entry");
    const data = lastUserData(users.at(-1));
    assert.equal(data.role, "planner");
    assert.equal(data.prev, "executor");
    assert.equal(runtime.carriedRunInput, null);
    assert.equal(runtime.isRunning, true);
    assert.equal(runtime.getState().reason, "user");
    // The FIRST request (built before agent_start) is the uncompensated one;
    // the role prompt only exists again through the compensation's state.
    assert.equal(typeof (messages as unknown[]).length, "number");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R10: the turn_start compensation precedes the stepRole lock
// ---------------------------------------------------------------------------

test("I-R10 turn_start compensation precedes the stepRole lock: first step is planner", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "task one");
    becomeExecutor(harness, runtime);
    await harness.dispatchInput({ text: "queued question", source: "interactive" });
    await harness.dispatchAgentSettled(false);
    assert.equal(runtime.stepRole, null, "agent_settled left no step role behind");
    const usersBefore = roleEntries(harness, "user").length;

    // The queued-input run's first step starts WITHOUT any agent_start:
    // `turn_start` must compensate BEFORE locking the step role.
    await harness.dispatchTurnStart();

    assert.equal(runtime.stepRole, "planner", "the lock must see the compensated planner role");
    const users = roleEntries(harness, "user");
    assert.equal(users.length, usersBefore + 1, "the compensation wrote the user entry");
    assert.equal(lastUserData(users.at(-1)).prev, "executor");
    assert.equal(runtime.isRunning, true);
    assert.equal(runtime.runStarted, true);
    assert.equal(runtime.chainActive, true);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R11: agentEndPerSegment=false (A-3 false) — the next segment is still
// compensated through the settle finally
// ---------------------------------------------------------------------------

test("I-R11 without per-segment agent_end the next segment is still compensated", async () => {
  const { harness, runtime } = await setup({ agentEndPerSegment: false });
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "build it");
    becomeExecutor(harness, runtime);

    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, true);
    assert.equal(runtime.runStarted, false, "the settle finally cleared the segment");

    // A-3 false: no agent_end fires between the segments.
    await harness.dispatchAgentEnd();
    assert.ok(!harness.emittedEvents.includes("agent_end"), "the switch suppresses agent_end");
    assert.equal(runtime.isRunning, true, "the host stayed busy across the boundary");
    const branchLength = harness.getBranch().length;

    await harness.startRunWithoutBeforeAgentStart();

    assert.equal(harness.getBranch().length, branchLength, "no entry for the inputless segment");
    assert.equal(runtime.runStarted, true);
    assert.equal(runtime.isRunning, true);
    assert.equal(runtime.chainActive, true);
    assert.equal(runtime.ownContinuationPending, false);
    assert.equal(runtime.chainContinues, 1);
  } finally {
    harness.dispose();
  }
});
