/**
 * Layer 2 — run-chain tracking and busy-time input observation (design §2 /
 * §3.1 rules 1-2, §8 C-05a). Acceptance items: I-R1, I-R6, I-R7, I-R12.
 *
 *   I-R1  the stable start path writes exactly ONE `user` entry per turn;
 *   I-R6  `source: "extension"` input and idle input record no marker;
 *   I-R7  input arriving while an off is pending records no marker;
 *   I-R12 after a user-turn transition `userTurnInRun` is true and
 *         `agent_settled` clears it (pending input moves to `carriedRunInput`).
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

interface Setup {
  readonly harness: MockPiHarness;
  readonly runtime: SessionRuntime;
}

/** Real hooks + own runtime, so run-tracking flags are observable. */
async function setup(): Promise<Setup> {
  const harness = createMockPiHarness();
  const runtime = createSessionRuntime({ configStore: new ConfigStore(harness.configPath) });
  registerInitialVirtualModel(harness.pi, runtime);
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
