/**
 * Layer 2 — Executor Guardrail dual-path (design §3.2, §8 C-06).
 *
 * Stable hosts keep the 0.2.1 `turn_end` Guardrail byte-for-byte; durable
 * hosts discard `turn_end` return values and never persist their drafts, so
 * there `turn_end` returns nothing at all (only the streaming-off append)
 * and the `agent_before_settle` executor branch carries the shared
 * `executorGuardrail` decision.
 *
 * Acceptance items:
 *
 *   I-G1  durable failure threshold: turn_end returns undefined (nothing
 *         staged), settle writes `tool-failures` + continue;
 *   I-G2  durable step cap: settle writes `progress`;
 *   I-G3  `executorStepCap === 0` means unlimited: 40 steps never trip it;
 *   I-G4  durable turn_end returns no entries for ANY outcome; under
 *         `turnEndMemoryOnly` a `restartFromPersisted()` rebuild leaves
 *         exactly the settle-written role entry, no duplicate;
 *   I-G5  the turn_end off branch clears `pendingOff` before settle and the
 *         appended off entry survives a rebuild;
 *   I-H1  `orchestrator_handoff` appends its entry BEFORE the steer message,
 *         with `deliverAs: "steer"` and no `triggerTurn`.
 *
 * Durable is simulated through `PI_DURABLE_SESSION_ID` (the same env signal
 * `isDurableHost` reads in the real pi-durable-tui host) plus the harness's
 * durable-semantics switches. I-H1 wires the real composition root because
 * the handoff tool is registered there, not by `registerOrchestratorHooks`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { createOrchestratorExtension } from "../../index.ts";
import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { ENTRY_ROLE, MSG_NOTICE } from "../../src/core/types.ts";
import { registerOrchestratorHooks } from "../../src/runtime/hooks.ts";
import { PI_DURABLE_SESSION_ID_ENV } from "../../src/runtime/continuation-budget.ts";
import type { SessionRuntime } from "../../src/runtime/session-runtime.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";
import { isVirtualModel, registerInitialVirtualModel, switchToVirtualModel } from "../../src/runtime/virtual-model.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";
import { createMockPiHarness, type MockPiHarness, type MockSessionEntry } from "./harness.ts";

const PLAN = "# Plan\n## Goal\nShip it.\n## Steps\n1. do the work\n## Verification\n- tests green";

/** Read through a function so assertion narrowing cannot type this as `null`. */
function pendingOff(runtime: SessionRuntime): boolean {
  return runtime.pendingOff;
}

function roleEntries(harness: MockPiHarness, reason?: string): MockSessionEntry[] {
  return harness.getBranch().filter(
    (entry) =>
      entry.customType === ENTRY_ROLE &&
      (reason === undefined || (entry.data as { reason?: string } | undefined)?.reason === reason),
  );
}

function entryData(entry: MockSessionEntry | undefined): {
  role?: unknown;
  reason?: unknown;
  prev?: unknown;
  reviewRound?: unknown;
} {
  assert.ok(entry !== undefined, "expected a role entry to exist");
  return (entry.data ?? {}) as Record<string, unknown>;
}

/** Turn the durable-host signal on/off (fresh read on every hook call). */
function setDurable(on: boolean): void {
  if (on) process.env[PI_DURABLE_SESSION_ID_ENV] = "guardrail-test-session";
  else delete process.env[PI_DURABLE_SESSION_ID_ENV];
}

// ---------------------------------------------------------------------------
// Real-hooks setup (own runtime: run flags and pendingOff are observable)
// ---------------------------------------------------------------------------

interface Setup {
  readonly harness: MockPiHarness;
  readonly runtime: SessionRuntime;
}

async function setup(options: { config?: Partial<OrchestratorConfigFile> } = {}): Promise<Setup> {
  const harness = createMockPiHarness();
  if (options.config !== undefined) {
    const base = JSON.parse(harness.readConfigForTest()) as OrchestratorConfigFile;
    harness.writeConfig({ ...base, ...options.config });
  }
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

/** Append the persisted handoff entry the real handoff tool would write. */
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

/** Two executor-step bash failures: the default toolFailThreshold is 2. */
async function runTwoExecutorFailures(harness: MockPiHarness): Promise<void> {
  await harness.dispatchTurnStart(); // stepRole = executor
  for (let index = 0; index < 2; index += 1) {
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
}

/** One valid executor assistant step (stopReason "stop" folds as a step). */
async function runExecutorStep(harness: MockPiHarness, index: number): Promise<void> {
  await harness.dispatchMessageEnd({
    role: "assistant",
    content: [{ type: "text", text: `executor step ${index}` }],
    stopReason: "stop",
    timestamp: 2_000 + index,
  });
}

// ---------------------------------------------------------------------------
// I-G1: durable failure threshold — turn_end silent, settle hands back
// ---------------------------------------------------------------------------

test("I-G1 durable: failures at threshold leave turn_end silent and settle writes tool-failures + continue", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "run the plan");
    becomeExecutor(harness, runtime);
    await runTwoExecutorFailures(harness);

    const turnEnd = await harness.dispatchTurnEnd(
      { outcome: "completed", turnIndex: 0 },
      { turnEndMemoryOnly: true },
    );
    assert.equal(turnEnd.entries.length, 0, "durable turn_end must return no entries");
    assert.equal(turnEnd.continue, false, "durable turn_end must not continue");
    assert.equal(runtime.getState().role, "executor", "durable turn_end must not stage a transition");

    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, true, "settle is the durable Guardrail path");
    assert.equal(settle.entries.length, 2);
    const data = entryData(settle.entries[0]) as { role?: string; reason?: string; prev?: string };
    assert.equal(data.role, "planner");
    assert.equal(data.reason, "tool-failures");
    assert.equal(data.prev, "executor");
    assert.equal(settle.entries[1]?.customType, MSG_NOTICE);
    assert.equal(settle.entries[1]?.display, false);
    const details = settle.entries[1]?.details as { kind?: string; failures?: number } | undefined;
    assert.equal(details?.kind, "tool-failures");
    assert.equal(details?.failures, 2);
    assert.equal(runtime.getState().role, "planner", "settle staged the handback");
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-G2: durable step cap — settle writes progress
// ---------------------------------------------------------------------------

test("I-G2 durable: step cap reached leaves turn_end silent and settle writes progress", async () => {
  const { harness, runtime } = await setup({ config: { executorStepCap: 5 } });
  try {
    setDurable(true);
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "run the plan");
    becomeExecutor(harness, runtime);
    for (let index = 0; index < 5; index += 1) await runExecutorStep(harness, index);

    const turnEnd = await harness.dispatchTurnEnd(
      { outcome: "completed", turnIndex: 0 },
      { turnEndMemoryOnly: true },
    );
    assert.equal(turnEnd.entries.length, 0, "durable turn_end must return no entries");
    assert.equal(turnEnd.continue, false);
    assert.equal(runtime.getState().role, "executor");

    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, true);
    const data = entryData(settle.entries[0]) as { role?: string; reason?: string };
    assert.equal(data.role, "planner");
    assert.equal(data.reason, "progress");
    assert.equal(settle.entries[1]?.customType, MSG_NOTICE);
    const details = settle.entries[1]?.details as { kind?: string; steps?: number } | undefined;
    assert.equal(details?.kind, "progress");
    assert.equal(details?.steps, 5);
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-G3: cap=0 means unlimited (runtime-injected; the config schema rejects 0)
// ---------------------------------------------------------------------------

test("I-G3 durable: executorStepCap=0 (runtime-injected) never trips the progress guardrail in 40 steps", async () => {
  const { harness, runtime } = await setup();
  try {
    // The config schema rejects 0, so the injection goes straight into the
    // runtime's effective-config read, exactly the seam hooks.ts consumes.
    const baseConfig = runtime.getEffectiveConfig.bind(runtime);
    type EffectiveConfig = ReturnType<SessionRuntime["getEffectiveConfig"]>;
    (runtime as unknown as { getEffectiveConfig: (cwd: string) => EffectiveConfig }).getEffectiveConfig =
      (cwd: string) => ({ ...baseConfig(cwd), executorStepCap: 0 });

    setDurable(true);
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "long executor run");
    becomeExecutor(harness, runtime);
    for (let index = 0; index < 40; index += 1) await runExecutorStep(harness, index);

    const turnEnd = await harness.dispatchTurnEnd(
      { outcome: "completed", turnIndex: 0 },
      { turnEndMemoryOnly: true },
    );
    assert.equal(turnEnd.entries.length, 0);
    assert.equal(turnEnd.continue, false);

    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, true, "cap=0 must not block the ordinary review continuation");
    const data = entryData(settle.entries[0]) as { reason?: string };
    assert.equal(data.reason, "review", "no guardrail reason with cap=0");
    const details = settle.entries[1]?.details as { kind?: string } | undefined;
    assert.equal(details?.kind, "review");
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-G4: durable turn_end never returns entries; the rebuild keeps exactly the
// settle-written role entry
// ---------------------------------------------------------------------------

test("I-G4 durable: turn_end returns no entries for any outcome; after restart only the settle entry remains", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "run the plan");
    becomeExecutor(harness, runtime);
    await runTwoExecutorFailures(harness);

    for (const outcome of ["completed", "aborted", "error"] as const) {
      const turnEnd = await harness.dispatchTurnEnd(
        { outcome, turnIndex: 0 },
        { turnEndMemoryOnly: true },
      );
      assert.equal(turnEnd.entries.length, 0, `outcome ${outcome}: no entries on durable`);
      assert.equal(turnEnd.continue, false, `outcome ${outcome}: no continue on durable`);
    }
    assert.equal(runtime.getState().role, "executor", "no outcome staged a transition");
    assert.equal(roleEntries(harness, "tool-failures").length, 0, "nothing was appended at turn_end");

    const settle = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(settle.continue, true);
    assert.equal(roleEntries(harness, "tool-failures").length, 1);
    const rolesBefore = roleEntries(harness).length;

    // Durable rebuild: memory-only drafts vanish, persisted entries stay.
    harness.restartFromPersisted();
    await harness.dispatchSessionStart();

    const failures = roleEntries(harness, "tool-failures");
    assert.equal(failures.length, 1, "exactly one settle-written tool-failures entry, no duplicate");
    const data = entryData(failures[0]) as { role?: string; reason?: string; prev?: string };
    assert.equal(data.role, "planner");
    assert.equal(data.prev, "executor");
    assert.equal(roleEntries(harness).length, rolesBefore, "restart must not add or drop role entries");
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-G5: the turn_end off branch — pendingOff cleared before settle, the
// directly-appended off entry survives a rebuild
// ---------------------------------------------------------------------------

test("I-G5 off at turn_end: pendingOff cleared before settle and the off entry survives restartFromPersisted", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await activate(harness, runtime);
    await harness.dispatchBeforeAgentStart("user", "start work");
    runtime.pendingOff = true; // a streaming `/orchestrator off` was accepted

    const turnEnd = await harness.dispatchTurnEnd(
      { outcome: "completed", turnIndex: 0 },
      { turnEndMemoryOnly: true },
    );
    assert.equal(turnEnd.entries.length, 0, "the off entry is appended directly, never returned");
    assert.equal(turnEnd.continue, false);
    assert.equal(pendingOff(runtime), false, "pendingOff must be cleared before the settle boundary");

    const offs = roleEntries(harness, "off");
    assert.equal(offs.length, 1, "the off entry is already in the branch");
    const data = entryData(offs[0]) as { role?: string | null; reason?: string; prev?: string };
    assert.equal(data.role, null);
    assert.equal(data.reason, "off");
    assert.equal(data.prev, "planner");

    harness.restartFromPersisted();
    await harness.dispatchSessionStart();
    assert.equal(roleEntries(harness, "off").length, 1, "the off entry survives a rebuild");
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-H1: handoff appends the entry before the steer message, no triggerTurn
// ---------------------------------------------------------------------------

test("I-H1 handoff appends its entry before the steer message with deliverAs steer and no triggerTurn", async () => {
  const harness = createMockPiHarness();
  try {
    const order: ("appendEntry" | "sendMessage")[] = [];
    createOrchestratorExtension({ configPath: harness.configPath })(harness.pi);
    const pi = harness.pi as unknown as {
      appendEntry: (customType: string, data?: unknown) => void;
      sendMessage: (message: Record<string, unknown>, options?: Record<string, unknown>) => void;
    };
    const originalAppend = pi.appendEntry.bind(pi);
    const originalSend = pi.sendMessage.bind(pi);
    pi.appendEntry = (customType, data) => {
      order.push("appendEntry");
      return originalAppend(customType, data);
    };
    pi.sendMessage = (message, options) => {
      order.push("sendMessage");
      return originalSend(message, options);
    };

    await harness.dispatchSessionStart();
    await harness.runCommand("orchestrator", "on");
    assert.equal(harness.currentModelModel?.provider, "orchestrator");
    await harness.dispatchTurnStart(); // stepRole = planner
    order.length = 0;

    const tool = harness.getRegisteredTool("orchestrator_handoff");
    assert.ok(tool !== undefined);
    const execute = tool.definition.execute as (
      toolCallId: string,
      params: unknown,
      signal: unknown,
      onUpdate: unknown,
      ctx: unknown,
    ) => Promise<{ isError?: boolean }>;
    const result = await execute("handoff-1", { plan: PLAN }, undefined, undefined, harness.getToolContext());
    assert.notEqual(result.isError, true);

    assert.deepEqual(order, ["appendEntry", "sendMessage"], "the entry must land before the steer message");
    assert.equal(harness.sentMessages.length, 1);
    const sent = harness.sentMessages[0];
    assert.equal(sent.message.customType, MSG_NOTICE);
    assert.equal(sent.options?.deliverAs, "steer");
    assert.equal("triggerTurn" in (sent.options ?? {}), false, "no triggerTurn in the steer options");
    const handoffEntry = roleEntries(harness, "handoff").at(-1);
    assert.equal(entryData(handoffEntry).role, "executor");
  } finally {
    harness.dispose();
  }
});
