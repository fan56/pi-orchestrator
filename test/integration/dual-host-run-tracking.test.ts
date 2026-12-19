/**
 * Layer 2 — run-chain tracking and busy-time input observation (design §2 /
 * §3.1 rules 1-2, §8 C-05a), the run-start compensation path (§3.1 rules 3-4,
 * §8 C-05b) and the v4 correction: the compensation never writes an entry and
 * busy-time inputs keep the current role on both hosts (§3.1 rules 3/6, F-3,
 * F-7, §8 C-05c).
 *
 * C-05a acceptance items:
 *
 *   I-R1  the stable start path writes exactly ONE `user` entry per turn;
 *   I-R6  `source: "extension"` input and idle input record no marker;
 *   I-R7  input arriving while an off is pending records no marker;
 *   I-R12 after a user-turn transition `userTurnInRun` is true and
 *         `agent_settled` clears it together with the pending marker.
 *
 * C-05b acceptance items:
 *
 *   I-R2  a stable continuation segment compensates: zero new entries and
 *         `isRunning` true (`agent_end` precedes the settle boundary, as in
 *         the real stable host — I-R20);
 *   I-R3  a durable queued-input run compensates with ZERO entries, keeps
 *         the executor role and classifies nothing (v4, F-8);
 *   I-R4  a restart-style resume compensates without writing any entry;
 *   I-R8  a continuation after a busy-time steer writes no `user` entry;
 *   I-R11 with `agentEndPerSegment=false` (A-3 false) the next segment is
 *         still compensated.
 *
 * C-05c acceptance items (v4):
 *
 *   I-R13 durable main path, `hasPendingMessages` true and false, one case
 *         each (v4.1: no own settle signal — the durable host silently drops
 *         busy-time inputs): both assert the compensation writes zero
 *         entries and the input mis-flips no role; the true case shows the
 *         host continuation keeping the role, the false case the ordinary
 *         review continuing, and the marker clears once the input reached a
 *         request context;
 *   I-R14 stable busy-time followUp: it enters the current run's context —
 *         no `user` entry, marker cleared, `userTurnInRun` false after settle;
 *   I-R15 (F-1) non-settle continuation with a not-yet-in-context input
 *         writes no entry; the marker clears when the input reaches a context;
 *   I-R16 (F-1) request-first × non-settle continuation × unentered input →
 *         no entry, marker kept;
 *   I-R17 (F-3) `agent_end` without `agent_start` closes the chain, drops
 *         the marker and the chain counters; the next idle input stays idle;
 *   I-R18 (F-7) ten requests in one segment compensate once and never
 *         double-reconcile;
 *   I-R19 idle input clears a stale marker; compensation under `pendingOff`
 *         or `role === null` never throws and writes nothing;
 *   I-R20 I-R2 uses the real stable order (agent_end → settle); the v4
 *         invalidated cases (I-R5, I-R9, I-R10 — carried-input / compensation-
 *         writes-entry scenarios) are deleted.
 *
 * C-05d acceptance items (v4.1):
 *
 *   I-R21 measured real-process scenario replay: a busy-time input that
 *         never enters a request context does not disturb the settle review;
 *         `agent_settled` fires the chain-end notice exactly once, carrying
 *         the original text, and the queue is empty afterwards;
 *   I-R22 several unprocessed busy-time inputs merge into ONE notice; more
 *         than 5 inputs list only the newest 5 (bounded queue, oldest drop);
 *   I-R23 budget decoupling (rule 6b): an input confirmed inside a request
 *         context refunds its reserve and never reaches the notice; the
 *         settle boundary with no host-queued input zeroes the reserve;
 *   I-R24 (A-8) a slash-prefixed input counts as delivered once a user
 *         message stamped no earlier than the input exists; no notice;
 *   I-R25 stable: a digested busy input never notifies; idle input and
 *         `before_agent_start` clear the queue.
 *
 * These tests wire the REAL hooks (`registerOrchestratorHooks`) with a real
 * `SessionRuntime` the test owns, so the new run-level flags are directly
 * observable: the composition root keeps its runtime private and must not
 * grow a test seam (C-05a file list), and the harness cannot reach it either.
 * Activation drives the real `switchToVirtualModel` and the same entry
 * sequence `/orchestrator on` uses, against the mock host. Durable is
 * simulated through `PI_DURABLE_SESSION_ID` (the env signal `isDurableHost`
 * reads in the real pi-durable-tui host).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { DecisionCallerDeps, DecisionRegistryLike } from "../../src/core/decision/caller.ts";
import { decisionCaller } from "../../src/core/decision/caller.ts";
import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { ENTRY_ROLE } from "../../src/core/types.ts";
import { PI_DURABLE_SESSION_ID_ENV } from "../../src/runtime/continuation-budget.ts";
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

/** Latest observed run input (C-05d: last element of the bounded queue). */
function pendingInput(
  runtime: SessionRuntime,
): SessionRuntime["undeliveredRunInputs"][number] | undefined {
  return runtime.undeliveredRunInputs.at(-1);
}

/** Turn the durable-host signal on/off (fresh read on every hook call). */
function setDurable(on: boolean): void {
  if (on) process.env[PI_DURABLE_SESSION_ID_ENV] = "run-tracking-test-session";
  else delete process.env[PI_DURABLE_SESSION_ID_ENV];
}

/** The harness exposes `ctx.setPendingMessages` — the A-2 stand-in on the mock. */
function setPendingMessages(harness: MockPiHarness, value: boolean): void {
  (harness.getContext() as unknown as { setPendingMessages(value: boolean): void }).setPendingMessages(
    value,
  );
}

/** One request context carrying a system message plus one user text. */
function contextWithUserText(text: string): unknown[] {
  return [
    { role: "system", content: "base", sections: {}, timestamp: 0 },
    { role: "user", content: [{ type: "text", text }] },
  ];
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
    assert.ok(runtime.undeliveredRunInputs.length > 0, "busy input must be observed");
    assert.equal(runtime.queuedInputsInChain, 1);
    await harness.dispatchBeforeAgentStart("user", "second turn");
    assert.equal(roleEntries(harness, "user").length, 2);
    assert.equal(runtime.undeliveredRunInputs.length, 0);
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
    assert.equal(runtime.undeliveredRunInputs.length, 0);
    assert.equal(runtime.queuedInputsInChain, 0);

    // Active chain, but the input is extension-issued (tool-internal).
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "start");
    const extensionResult = await harness.dispatchInput({ text: "tool noise", source: "extension" });
    assert.equal(extensionResult, undefined);
    assert.equal(runtime.undeliveredRunInputs.length, 0);
    assert.equal(runtime.queuedInputsInChain, 0);

    // Control: a real busy-time user input IS recorded (last slot of the queue).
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
    assert.equal(runtime.undeliveredRunInputs.length, 0);
    assert.equal(runtime.queuedInputsInChain, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R12: userTurnInRun lifecycle across the user-turn transition and settle
// ---------------------------------------------------------------------------

test("I-R12 user turn sets userTurnInRun; agent_settled clears it and drops the marker", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    assert.equal(runtime.userTurnInRun, false);

    // The user-turn transition path sets the flag at its entry.
    await harness.dispatchBeforeAgentStart("user", "do it");
    assert.equal(runtime.userTurnInRun, true);
    assert.equal(runtime.chainActive, true);
    assert.equal(runtime.runStarted, true);

    // A busy-time input still pending at settle time is dropped with the
    // chain (v4: there is no carried slot).
    await harness.dispatchInput({ text: "for the next run", source: "interactive" });
    await harness.dispatchAgentSettled(false);
    assert.equal(runtime.userTurnInRun, false);
    assert.equal(runtime.chainActive, false);
    assert.equal(runtime.runStarted, false);
    assert.equal(runtime.undeliveredRunInputs.length, 0);
    assert.equal(runtime.chainContinues, 0);
    assert.equal(runtime.queuedInputsInChain, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Session lifecycle events reset all run tracking (design §2 resetRunTracking)
// ---------------------------------------------------------------------------

test("session_start and session_tree reset all run tracking flags", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "start");
    await harness.dispatchInput({ text: "busy input", source: "interactive" });
    assert.equal(runtime.chainActive, true);
    assert.ok(runtime.undeliveredRunInputs.length > 0);

    await harness.dispatchSessionTree("leaf-2", "leaf-1");
    assert.equal(runtime.chainActive, false);
    assert.equal(runtime.runStarted, false);
    assert.equal(runtime.undeliveredRunInputs.length, 0);
    assert.equal(runtime.segmentAnnounced, false);
    assert.equal(runtime.userTurnInRun, false);
    assert.equal(runtime.chainContinues, 0);
    assert.equal(runtime.queuedInputsInChain, 0);
    assert.equal(runtime.finalReview, false);

    // Flags set again are cleared the same way on session_start.
    runtime.chainActive = true;
    runtime.segmentAnnounced = true;
    runtime.toolRendererEngaged = true;
    await harness.dispatchSessionStart();
    assert.equal(runtime.chainActive, false);
    assert.equal(runtime.segmentAnnounced, false);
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

// ---------------------------------------------------------------------------
// I-R2 (I-R20): a stable continuation segment compensates without writing
// any entry — with the real stable order agent_end → settle
// ---------------------------------------------------------------------------

test("I-R2 stable continuation segment compensates: zero new entries, isRunning true", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "build it");
    await harness.dispatchAgentStart(); // real stable order: agent_start follows the start event
    becomeExecutor(harness, runtime);

    // Real stable order (I-R20): the per-segment agent_end precedes the
    // settle boundary (agent-session.js `_handlePostAgentRun` then the
    // boundary).
    await harness.dispatchAgentEnd();
    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, true, "executor settle must request the review continuation");
    assert.equal(runtime.chainContinues, 1);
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
// I-R3 (v4): a durable queued-input run compensates with ZERO entries — the
// executor role is kept and the busy text is never classified (F-8)
// ---------------------------------------------------------------------------

test("I-R3 durable queued-input run compensates with zero entries and classifies nothing", async () => {
  const { harness, runtime, classifyCalls } = await setup({
    config: { decisionEnabled: true, decisionClassify: true, decisionTimeoutMs: 5000 },
    decision: true,
  });
  try {
    await activate(harness, runtime);
    becomeExecutor(harness, runtime);
    // A resumed executor run: the segment started WITHOUT before_agent_start
    // (restart/continuation flavour), so no user turn ever ran in this chain
    // and `userTurnInRun` is still false.
    runtime.chainActive = true;
    runtime.runStarted = true;
    await harness.dispatchTurnStart(); // announce the segment (F-3 bookkeeping)
    assert.equal(classifyCalls.count, 0, "no user turn ran, so nothing was classified");

    // Busy-time input queues while the executor run is still going.
    await harness.dispatchInput({ text: "deploy now please", source: "interactive" });
    assert.ok(runtime.undeliveredRunInputs.length > 0);
    assert.equal(runtime.queuedInputsInChain, 1);
    const usersBefore = roleEntries(harness, "user").length;

    // The run segment ends and the host starts the queued-input run WITHOUT
    // `before_agent_start`: the compensation must keep the executor role —
    // zero entries, no classification (v4, F-8).
    await harness.dispatchAgentEnd();
    await harness.startRunWithoutBeforeAgentStart();

    assert.equal(
      roleEntries(harness, "user").length,
      usersBefore,
      "the busy-time input writes no user entry on either host",
    );
    assert.equal(runtime.getState().role, "executor", "the queued-input run keeps the current role");
    assert.equal(runtime.isRunning, true);
    assert.equal(runtime.runStarted, true);
    assert.equal(runtime.userTurnInRun, false, "the compensation is not a user-turn transition");
    assert.equal(classifyCalls.count, 0, "the busy-time text must not be classified");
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
    assert.equal(runtime.undeliveredRunInputs.length, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R8: a continuation after a busy-time steer writes no user entry
// ---------------------------------------------------------------------------

test("I-R8 busy-time steer digested by the run: the continuation writes no user entry", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    becomeExecutor(harness, runtime);
    // A resumed executor run: the segment started WITHOUT before_agent_start,
    // so no user turn ever ran in this chain (`userTurnInRun` stays false).
    runtime.chainActive = true;
    runtime.runStarted = true;
    await harness.dispatchTurnStart(); // announce the segment (F-3 bookkeeping)

    // A busy-time steer is consumed by the CURRENT run (its next generation
    // step). Under v4 its marker is simply not consumed by the compensation;
    // it clears when the text reaches a request context or the chain ends.
    await harness.dispatchInput({ text: "also add tests", source: "interactive" });
    assert.ok(runtime.undeliveredRunInputs.length > 0);
    const usersBefore = roleEntries(harness, "user").length;

    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, true);
    assert.equal(runtime.chainContinues, 1);

    await harness.startRunWithoutBeforeAgentStart();

    assert.equal(
      roleEntries(harness, "user").length,
      usersBefore,
      "the steer must NOT become a user entry",
    );
    assert.ok(runtime.undeliveredRunInputs.length > 0, "the compensation leaves the marker alone");
    assert.equal(runtime.userTurnInRun, false, "the compensation is not a user turn");
    assert.equal(runtime.chainContinues, 1);
    assert.equal(runtime.isRunning, true);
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
    assert.equal(runtime.chainContinues, 1);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R13 (v4.1): durable main path — hasPendingMessages true and false, one
// case each; both only assert that the compensation writes zero entries and
// the role is not mis-flipped by the busy-time input (no own signal: the
// durable host silently drops busy-time inputs, A-2 measured false)
// ---------------------------------------------------------------------------

test("I-R13 durable, hasPendingMessages true: settle early-exits and the host continuation keeps the role", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "task one");
    await harness.dispatchAgentStart();
    becomeExecutor(harness, runtime);

    await harness.dispatchInput({ text: "switch to the fallback", source: "interactive" });
    await harness.dispatchAgentEnd();
    setPendingMessages(harness, true);

    // The settle sees the host's pending messages and must NOT request the
    // review continuation.
    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, false, "queued input: the continuation belongs to the host");
    assert.equal(settle.entries.length, 0);
    assert.equal(runtime.chainContinues, 0);
    assert.equal(runtime.getState().role, "executor");

    // The host continues the run on its queue: agent_start only, no
    // before_agent_start, and the orchestrator writes nothing.
    await harness.startRunWithoutBeforeAgentStart();
    assert.equal(roleEntries(harness, "user").length, 1, "no user entry for the queued input");
    assert.equal(runtime.getState().role, "executor", "the role is kept");
    assert.equal(runtime.isRunning, true);

    // The input reaches the request context of the continued segment: the
    // marker clears (C-05c's inputReachedContext; the C-05d aftermath —
    // notification / budget refund — is out of this package).
    await harness.emitContextWithSystem(contextWithUserText("switch to the fallback"));
    assert.equal(runtime.undeliveredRunInputs.length, 0, "the marker clears once the input entered the context");
    setPendingMessages(harness, false);
    const review = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(review.continue, true, "with the input consumed the settle reviews normally");
    assert.equal(runtime.chainContinues, 1);
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

test("I-R13 durable, hasPendingMessages false: the settle reviews normally and the input flips no role", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "task one");
    await harness.dispatchAgentStart();
    becomeExecutor(harness, runtime);

    // A-2 measured false: the host holds (or drops) the input silently, so
    // `hasPendingMessages()` stays false and the settle must proceed with the
    // ordinary review continuation — the marker must not interfere.
    await harness.dispatchInput({ text: "switch to the fallback", source: "interactive" });
    await harness.dispatchAgentEnd();
    setPendingMessages(harness, false);

    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, true, "no host queue: the ordinary review continues");
    assert.equal(runtime.chainContinues, 1);
    const usersBefore = roleEntries(harness, "user").length;
    const branchLength = harness.getBranch().length;

    // The review continuation segment starts WITHOUT before_agent_start: the
    // compensation writes zero entries and the input flips no role — the
    // reason is the boundary's review, never a user turn.
    await harness.startRunWithoutBeforeAgentStart();
    assert.equal(harness.getBranch().length, branchLength, "the compensation writes no entry");
    assert.equal(roleEntries(harness, "user").length, usersBefore);
    assert.equal(runtime.getState().role, "planner", "the boundary's own review handback");
    assert.equal(
      runtime.getState().reason,
      "review",
      "the input must not turn the transition into a user turn",
    );
    assert.equal(runtime.isRunning, true);
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R14 (v4): stable busy-time followUp — consumed inside the current run
// ---------------------------------------------------------------------------

test("I-R14 stable busy-time followUp enters the current run's context: no entry, marker cleared", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "build it");
    await harness.dispatchAgentStart();
    const usersBefore = roleEntries(harness, "user").length;

    // A follow-up queued while busy is consumed by the CURRENT run's next
    // request — no before_agent_start ever fires for it (F-8).
    await harness.dispatchInput({ text: "follow-up detail", source: "interactive" });
    assert.ok(runtime.undeliveredRunInputs.length > 0);

    await harness.emitContextWithSystem(contextWithUserText("follow-up detail"));

    assert.equal(
      roleEntries(harness, "user").length,
      usersBefore,
      "no user entry for the busy-time followUp",
    );
    assert.equal(runtime.undeliveredRunInputs.length, 0, "the marker clears once the input reached the context");

    // The run settles as usual: the followUp never turned into a user turn.
    await harness.dispatchAgentSettled(false);
    assert.equal(runtime.userTurnInRun, false, "agent_settled clears the flag of the initial turn");
    assert.equal(roleEntries(harness, "user").length, usersBefore);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R15 (F-1): non-settle continuation with a not-yet-in-context input
// ---------------------------------------------------------------------------

test("I-R15 non-settle continuation with an unentered input writes no entry; the marker clears later", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "task one");
    await harness.dispatchAgentStart();
    becomeExecutor(harness, runtime);

    // Busy-time input queues; the segment then ends and the host continues
    // WITHOUT going through the settle boundary (stable retry/overflow
    // continuation, `_handlePostAgentRun`).
    await harness.dispatchInput({ text: "meanwhile also do X", source: "interactive" });
    await harness.dispatchAgentEnd();
    const usersBefore = roleEntries(harness, "user").length;
    const branchLength = harness.getBranch().length;

    await harness.startRunWithoutBeforeAgentStart();

    assert.equal(harness.getBranch().length, branchLength, "a non-settle continuation writes no entry");
    assert.equal(roleEntries(harness, "user").length, usersBefore);
    assert.ok(runtime.undeliveredRunInputs.length > 0, "the marker waits: the input has not entered a context");

    // Later the input reaches the request context: the marker clears.
    await harness.emitContextWithSystem(contextWithUserText("meanwhile also do X"));
    assert.equal(runtime.undeliveredRunInputs.length, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R16 (F-1): request-first × non-settle continuation × unentered input
// ---------------------------------------------------------------------------

test("I-R16 request-first non-settle continuation with an unentered input writes no entry", async () => {
  const { harness, runtime } = await setup({ runOrder: "request-first" });
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "task one");
    await harness.dispatchAgentStart();
    becomeExecutor(harness, runtime);
    await harness.dispatchInput({ text: "and the footer", source: "interactive" });
    await harness.dispatchAgentEnd();
    const usersBefore = roleEntries(harness, "user").length;

    // A-1 request-first: the first request arrives before agent_start and
    // does NOT contain the queued input's text.
    const messages = await harness.dispatchFirstRunRequest([
      { role: "system", content: "base", sections: {}, timestamp: 0 },
      { role: "user", content: [{ type: "text", text: "unrelated retry context" }] },
    ]);

    assert.equal(roleEntries(harness, "user").length, usersBefore, "no user entry (F-1)");
    assert.ok(runtime.undeliveredRunInputs.length > 0, "the text never matched: the marker stays");
    assert.equal(runtime.getState().role, "executor", "the role is kept across the continuation");
    assert.ok(Array.isArray(messages));
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R17 (F-3): agent_end without agent_start closes the chain
// ---------------------------------------------------------------------------

test("I-R17 agent_end without agent_start closes the chain; the next idle input stays idle", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "doomed run");
    await harness.dispatchInput({ text: "queued into the void", source: "interactive" });
    assert.ok(runtime.undeliveredRunInputs.length > 0);
    assert.equal(runtime.queuedInputsInChain, 1);

    // `_prepareRun()` throws: agent_end fires but agent_settled never will,
    // and this segment never reached agent_start.
    await harness.dispatchAgentEnd();

    assert.equal(runtime.chainActive, false, "the chain is closed at agent_end (F-3)");
    assert.equal(runtime.undeliveredRunInputs.length, 0, "the stale marker is dropped");
    assert.equal(runtime.chainContinues, 0);
    assert.equal(runtime.queuedInputsInChain, 0, "the budget is not charged for a dead chain");
    assert.equal(runtime.isRunning, false);
    assert.equal(runtime.segmentAnnounced, false);

    // The next idle input starts fresh: no marker, no budget charge.
    await harness.dispatchInput({ text: "fresh start", source: "interactive" });
    assert.equal(runtime.undeliveredRunInputs.length, 0);
    assert.equal(runtime.queuedInputsInChain, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R18 (F-7): one compensation per segment, no double reconcile
// ---------------------------------------------------------------------------

test("I-R18 ten requests in one segment compensate once and never double-reconcile", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness, runtime);
    becomeExecutor(harness, runtime);

    // A run started without before_agent_start (durable-style): the segment's
    // first request must compensate, exactly once.
    runtime.chainActive = true;
    runtime.runStarted = false;
    const branchLength = harness.getBranch().length;
    const reconcileCalls: number[] = [];
    const originalReconcile = runtime.reconcilePendingBoundary.bind(runtime);
    runtime.reconcilePendingBoundary = ((entries: readonly unknown[], skip?: (entry: unknown) => boolean) => {
      reconcileCalls.push(1);
      return originalReconcile(entries, skip);
    }) as typeof runtime.reconcilePendingBoundary;

    for (let request = 0; request < 10; request += 1) {
      await harness.emitContextWithSystem([{ role: "system", content: "base", sections: {}, timestamp: 0 }]);
    }

    assert.equal(
      reconcileCalls.length,
      10,
      "one fold per request: the compensated first request does not fold twice",
    );
    assert.equal(harness.getBranch().length, branchLength, "no entry for the inputless segment");
    assert.equal(runtime.runStarted, true, "the first request compensated the segment");
    assert.equal(runtime.isRunning, true);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-R19: idle input clears a stale marker; guarded compensations stay safe
// ---------------------------------------------------------------------------

test("I-R19 idle input clears a stale marker; compensation under pendingOff or role null never throws", async () => {
  const { harness, runtime } = await setup();
  try {
    // A marker left over from a chain that ended abnormally is dropped by
    // the next idle input (the user started fresh).
    runtime.undeliveredRunInputs = [{ text: "stale", source: "interactive", at: 0 }];
    await harness.dispatchInput({ text: "fresh", source: "interactive" });
    assert.equal(runtime.undeliveredRunInputs.length, 0);

    // Compensation while an off is pending: no throw, no entry.
    runtime.chainActive = true;
    runtime.runStarted = false;
    runtime.pendingOff = true;
    const branchLength = harness.getBranch().length;
    await harness.dispatchAgentStart();
    assert.equal(harness.getBranch().length, branchLength, "no entry under pendingOff");
    assert.equal(runtime.isRunning, true);

    // Compensation with no role at all: no throw, no entry.
    runtime.runStarted = false;
    runtime.pendingOff = false;
    await harness.dispatchAgentStart();
    assert.equal(harness.getBranch().length, branchLength, "no entry without a role");
    assert.equal(runtime.isRunning, true);
    assert.equal(runtime.userTurnInRun, false);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// C-05d (v4.1): chain-end notice for dropped busy-time inputs (rule 6a),
// budget decoupling (rule 6b) and the A-8 timestamp detection
// ---------------------------------------------------------------------------

/** The lead line every chain-end "not processed" notice starts with. */
function undeliveredNotices(harness: MockPiHarness): { message: string; type: string }[] {
  return harness.notifications.filter(
    (notification) =>
      notification.type === "warning" &&
      notification.message.includes("were not processed by the host"),
  );
}

/** One executor run in progress: activated, first turn started, executor role committed. */
async function startExecutorRun(
  harness: MockPiHarness,
  runtime: SessionRuntime,
): Promise<void> {
  await activate(harness, runtime);
  await harness.dispatchBeforeAgentStart("user", "task one");
  await harness.dispatchAgentStart();
  becomeExecutor(harness, runtime);
}

// I-R21 (v4.1): the measured real-process scenario — a busy-time input the
// host never delivers into any request context. The settle must still run the
// ordinary review (no early exit), and the chain end must tell the user once,
// with the original text, that the input was not processed (rule 6a).

test("I-R21 durable: an input that never enters a context does not disturb the review and is reported once at the chain end", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await startExecutorRun(harness, runtime);

    // The measured scenario: sent via RPC while the executor was running, it
    // never appears in any request context (the host silently drops it).
    await harness.dispatchInput({ text: "switch to the fallback", source: "rpc" });
    assert.equal(runtime.undeliveredRunInputs.length, 1, "the input is queued for the notice");
    await harness.dispatchAgentEnd();
    setPendingMessages(harness, false);

    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, true, "no host queue: the settle review happens normally");
    assert.equal(runtime.chainContinues, 1, "the review continuation is requested");

    const warningsBefore = harness.notifications.length;
    await harness.dispatchAgentSettled(false);
    const notices = undeliveredNotices(harness).slice();
    assert.equal(notices.length, 1, "exactly one chain-end notice");
    assert.match(notices[0].message, /1 message\(s\)/);
    assert.match(notices[0].message, /switch to the fallback/, "the original text is quoted");
    assert.equal(
      harness.notifications.length - warningsBefore,
      notices.length,
      "no other warning joins the notice",
    );
    assert.equal(runtime.undeliveredRunInputs.length, 0, "the queue clears after the notice");
    assert.equal(runtime.queuedInputsInChain, 0);
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// I-R22 (v4.1): several unprocessed busy-time inputs merge into ONE notice;
// the bounded queue (max 5, oldest dropped) lists only the newest 5.

test("I-R22 durable: three unprocessed inputs merge into one notice; more than five list only the newest five", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await startExecutorRun(harness, runtime);

    for (const text of ["first ask", "second ask", "third ask"]) {
      await harness.dispatchInput({ text, source: "interactive" });
    }
    assert.equal(runtime.undeliveredRunInputs.length, 3);
    await harness.dispatchAgentEnd();
    setPendingMessages(harness, false);
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    await harness.dispatchAgentSettled(false);

    const notices = undeliveredNotices(harness);
    assert.equal(notices.length, 1, "ONE merged notice, not one per input");
    assert.match(notices[0].message, /3 message\(s\)/);
    assert.match(notices[0].message, /first ask/);
    assert.match(notices[0].message, /second ask/);
    assert.match(notices[0].message, /third ask/);

    // Over the bound: six busy-time inputs keep only the newest five.
    await startExecutorRun(harness, runtime);
    for (const text of ["m1", "m2", "m3", "m4", "m5", "m6"]) {
      await harness.dispatchInput({ text, source: "interactive" });
    }
    assert.equal(
      runtime.undeliveredRunInputs.length,
      5,
      "the bounded queue keeps the newest five",
    );
    assert.equal(runtime.undeliveredRunInputs[0].text, "m2", "the oldest was dropped");
    await harness.dispatchAgentEnd();
    await harness.dispatchAgentSettled(false);
    const boundedNotices = undeliveredNotices(harness).slice(1);
    assert.equal(boundedNotices.length, 1);
    assert.match(boundedNotices[0].message, /5 message\(s\)/);
    assert.doesNotMatch(boundedNotices[0].message, /\bm1\b/, "the oldest input is gone");
    for (const text of ["m2", "m3", "m4", "m5", "m6"]) {
      assert.match(boundedNotices[0].message, new RegExp(`\\b${text}\\b`));
    }
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// I-R23 (v4.1 rule 6b): budget decoupling — an input confirmed inside a
// request context refunds its continuation reserve and never reaches the
// notice; the settle boundary without host-queued input zeroes the reserve.

test("I-R23 entering the context refunds the reserve; the settle boundary without a host queue zeroes it", async () => {
  const { harness, runtime } = await setup();
  try {
    await startExecutorRun(harness, runtime);

    // Refund site 1: the input enters the request context.
    await harness.dispatchInput({ text: "digested detail", source: "interactive" });
    assert.equal(runtime.queuedInputsInChain, 1);
    await harness.emitContextWithSystem(contextWithUserText("digested detail"));
    assert.equal(runtime.queuedInputsInChain, 0, "delivered: the reserve is refunded");
    assert.equal(runtime.undeliveredRunInputs.length, 0, "delivered: out of the notice queue");

    await harness.dispatchAgentSettled(false);
    assert.equal(undeliveredNotices(harness).length, 0, "a delivered input never notifies");

    // Refund site 2 (rule 6b): the settle edge ITSELF — with no host-queued
    // input the boundary zeroes the reserve of inputs the host dropped,
    // BEFORE `agent_settled`'s plain chain-end reset; the notice queue
    // survives until after the notice fires.
    await startExecutorRun(harness, runtime);
    await harness.dispatchInput({ text: "doomed input", source: "interactive" });
    assert.equal(runtime.queuedInputsInChain, 1);
    assert.equal(runtime.undeliveredRunInputs.length, 1);
    await harness.dispatchAgentEnd();
    setPendingMessages(harness, false);
    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(
      runtime.queuedInputsInChain,
      0,
      "the settle edge (agent_before_settle) zeroes the dropped inputs' reserve",
    );
    assert.equal(settle.continue, true, "the review continuation is not tightened by dropped inputs");
    await harness.dispatchAgentSettled(false);
    assert.equal(runtime.queuedInputsInChain, 0);
    const notices = undeliveredNotices(harness);
    assert.equal(notices.length, 1);
    assert.match(notices[0].message, /doomed input/);
    assert.doesNotMatch(notices[0].message, /digested detail/, "delivered inputs are not listed");
  } finally {
    harness.dispose();
  }
});

// I-R24 (v4.1, A-8): a slash-prefixed input is expanded by the host, so it
// counts as delivered once a user message stamped no earlier than the input
// event exists; no chain-end notice for it.

test("I-R24 slash-prefixed input is judged by message timestamp, not text equality", async () => {
  const { harness, runtime } = await setup();
  try {
    await startExecutorRun(harness, runtime);

    await harness.dispatchInput({ text: "/compact now", source: "interactive" });
    const inputAt = runtime.undeliveredRunInputs[0].at;

    // A context whose user message predates the input must NOT count.
    await harness.emitContextWithSystem([
      { role: "system", content: "base", sections: {}, timestamp: 0 },
      { role: "user", content: [{ type: "text", text: "expanded slash output" }], timestamp: 0 },
    ]);
    assert.equal(
      runtime.undeliveredRunInputs.length,
      1,
      "an older user message does not prove delivery",
    );

    // A user message stamped at/after the input does (A-8).
    await harness.emitContextWithSystem([
      { role: "system", content: "base", sections: {}, timestamp: 0 },
      {
        role: "user",
        content: [{ type: "text", text: "expanded slash output" }],
        timestamp: inputAt + 1,
      },
    ]);
    assert.equal(runtime.undeliveredRunInputs.length, 0, "delivered by timestamp");
    assert.equal(runtime.queuedInputsInChain, 0, "the reserve is refunded too");

    await harness.dispatchAgentSettled(false);
    assert.equal(undeliveredNotices(harness).length, 0, "no notice for a slash input");
  } finally {
    harness.dispose();
  }
});

// I-R25 (v4.1): stable hosts digest busy-time inputs inside the current run,
// so they reach a request context and never notify; idle input and
// `before_agent_start` clear a leftover queue.

test("I-R25 stable: a digested busy input never notifies; idle input and before_agent_start clear the queue", async () => {
  const { harness, runtime } = await setup();
  try {
    await startExecutorRun(harness, runtime);

    await harness.dispatchInput({ text: "digested detail", source: "interactive" });
    assert.equal(runtime.undeliveredRunInputs.length, 1);
    await harness.emitContextWithSystem(contextWithUserText("digested detail"));
    assert.equal(runtime.undeliveredRunInputs.length, 0);

    await harness.dispatchAgentSettled(false);
    assert.equal(
      undeliveredNotices(harness).length,
      0,
      "stable: the digested input must not produce the notice (I-R25)",
    );

    // `before_agent_start` drops any leftover queue — this run's prompt IS
    // the input, so nothing can be unprocessed.
    runtime.undeliveredRunInputs = [{ text: "leftover", source: "rpc", at: Date.now() }];
    await harness.dispatchBeforeAgentStart("user", "next task");
    assert.equal(runtime.undeliveredRunInputs.length, 0, "before_agent_start clears the queue");

    // An idle input (no chain) drops a stale queue too.
    await harness.dispatchAgentSettled(false);
    runtime.undeliveredRunInputs = [{ text: "stale", source: "rpc", at: Date.now() }];
    await harness.dispatchInput({ text: "fresh", source: "interactive" });
    assert.equal(runtime.undeliveredRunInputs.length, 0, "idle input clears the queue");
  } finally {
    harness.dispose();
  }
});
