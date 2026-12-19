/**
 * Layer 2 — continuation budget wiring (design §3.3, §8 C-07).
 *
 * On pi-durable-tui one user input may continue at most 5 times, and every
 * executor→review transition costs one continuation. The orchestrator closes
 * its own chains: the 5th review is the FINAL review (handoff hard-gated),
 * its done boundary writes the role entry directly via `pi.appendEntry` and
 * requests no continuation, so the host's `continuation limit reached (5)`
 * can never fire. Stable hosts (`isDurableHost()` false) keep the 0.2.1
 * behaviour verbatim: the budget is `Infinity` and the final-review branch is
 * unreachable.
 *
 * Acceptance items:
 *
 *   I-C1  durable 6-round chain: 4 ordinary reviews, 5th is the final review
 *         (warning once, handoff blocked), then the done boundary with no
 *         continuation request;
 *   I-C2  stable 6-round chain identical to the 0.2.1 baseline;
 *   I-C3  (v4.1 rule 6b) a host-held queue keeps the reserve across the
 *         settle edge until the input is delivered into the continued
 *         context; a settle edge with no host queue zeroes the reserve and
 *         the final review stays at round 5;
 *   I-C4  `finalReview` is cleared by a user turn, off, settled and
 *         `session_start`;
 *   I-C5  every continue:true passes through `isFinalReview`; the done
 *         boundary after the final review requests no continuation;
 *   I-C6  an input sent during the final review: the done entry is written
 *         via `appendEntry`, the late-input warning fires once and the
 *         rule 6a chain-end notice does not repeat it.
 *
 * Durable is simulated through `PI_DURABLE_SESSION_ID` (the env signal
 * `isDurableHost` reads in the real pi-durable-tui host).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { ENTRY_ROLE, MSG_NOTICE } from "../../src/core/types.ts";
import { NOTICES, renderRoleSystemSection } from "../../src/core/prompts.ts";
import { registerOrchestratorHooks } from "../../src/runtime/hooks.ts";
import {
  HOST_CONTINUATION_HARD_MAX,
  PI_DURABLE_SESSION_ID_ENV,
  isDurableHost,
  isFinalReview,
} from "../../src/runtime/continuation-budget.ts";
import type { SessionRuntime } from "../../src/runtime/session-runtime.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";
import { isVirtualModel, registerInitialVirtualModel, switchToVirtualModel } from "../../src/runtime/virtual-model.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";
import { createMockPiHarness, type MockPiHarness, type MockSessionEntry } from "./harness.ts";

const PLAN = "# Plan\n## Goal\nShip it.\n## Steps\n1. do the work\n## Verification\n- tests green";

/** Turn the durable-host signal on/off (fresh read on every hook call). */
function setDurable(on: boolean): void {
  if (on) process.env[PI_DURABLE_SESSION_ID_ENV] = "continuation-budget-test-session";
  else delete process.env[PI_DURABLE_SESSION_ID_ENV];
}

function roleEntries(harness: MockPiHarness, reason?: string): MockSessionEntry[] {
  return harness.getBranch().filter(
    (entry) =>
      entry.customType === ENTRY_ROLE &&
      (reason === undefined || (entry.data as { reason?: string } | undefined)?.reason === reason),
  );
}

function entryData(entry: MockSessionEntry | undefined): Record<string, unknown> {
  assert.ok(entry !== undefined, "expected a role entry to exist");
  return (entry.data ?? {}) as Record<string, unknown>;
}

function noticeOf(settle: { entries: MockSessionEntry[] }): MockSessionEntry {
  const notice = settle.entries[1];
  assert.ok(notice !== undefined && notice.customType === MSG_NOTICE, "expected the hidden boundary notice");
  return notice;
}

// ---------------------------------------------------------------------------
// Real-hooks setup (same shape as dual-host-guardrail.test.ts)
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

/** Start a user task and put the chain into the executor's first run. */
async function startExecutorChain(harness: MockPiHarness, runtime: SessionRuntime): Promise<void> {
  await activate(harness, runtime);
  await harness.dispatchBeforeAgentStart("user", "run the plan");
  becomeExecutor(harness, runtime);
}

/** One executor→review settle boundary (the chain's only continue:true point). */
async function executorSettle(harness: MockPiHarness): Promise<{
  entries: MockSessionEntry[];
  continue: boolean;
  valid: boolean;
}> {
  return harness.dispatchAgentBeforeSettle({ outcome: "completed" });
}

/** Toggle the host-side pending-message queue the settle guard reads. */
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

/**
 * The planner sends the work back. The continued segment starts with
 * `turn_start`, whose reconciliation folds the committed review boundary
 * before the handoff entry lands — the same event order as the real host.
 */
async function sendBack(harness: MockPiHarness, runtime: SessionRuntime): Promise<void> {
  await harness.dispatchTurnStart();
  becomeExecutor(harness, runtime);
}

/** A continued (review) segment opens: reconcile + lock the planner role. */
async function reviewSegmentStart(harness: MockPiHarness): Promise<void> {
  await harness.dispatchTurnStart();
}

// ---------------------------------------------------------------------------
// I-C1: durable 6-round chain — final review, blocked handoff, done
// ---------------------------------------------------------------------------

test("I-C1 durable: 4 ordinary reviews, the 5th is the final review with handoff blocked, then done without a continuation", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await startExecutorChain(harness, runtime);

    // Rounds 1-4: ordinary review continuations.
    for (let round = 1; round <= HOST_CONTINUATION_HARD_MAX - 1; round += 1) {
      const settle = await executorSettle(harness);
      assert.equal(settle.continue, true, `round ${round}: ordinary review must continue`);
      assert.equal(runtime.finalReview, false, `round ${round}: not the final review yet`);
      assert.equal(runtime.chainContinues, round, `round ${round}: continuation counted`);
      const notice = noticeOf(settle);
      assert.equal((notice.details as { kind?: string } | undefined)?.kind, "review");
      assert.equal(notice.content, NOTICES.review);
      // The planner sends the work back (the persisted handoff entry).
      await sendBack(harness, runtime);
    }
    assert.equal(harness.notifications.length, 0, "no warning before the budget is spent");

    // Round 5: the final review — still a continuation, but the last one.
    const finalSettle = await executorSettle(harness);
    assert.equal(finalSettle.continue, true, "the final review itself is the 5th continuation");
    assert.equal(runtime.finalReview, true);
    assert.equal(runtime.chainContinues, HOST_CONTINUATION_HARD_MAX);
    assert.equal(noticeOf(finalSettle).content, NOTICES.finalReview);

    const warnings = harness.notifications.filter((n) =>
      n.message.startsWith("Orchestrator: host continuation limit reached. Starting the final review round"),
    );
    assert.equal(warnings.length, 1, "the final-review warning fires exactly once");
    assert.equal(warnings[0]?.type, "warning");

    // The final review segment opens (locks stepRole to the planner).
    await reviewSegmentStart(harness);
    // The planner tries to hand off during the final review: blocked.
    const blocked = await harness.dispatchToolCall({
      toolCallId: "handoff-final",
      toolName: "orchestrator_handoff",
      input: { plan: PLAN },
    });
    assert.equal(blocked.blocked, true, "handoff is hard-gated during the final review");
    assert.equal(blocked.reason, "Review round limit reached (host continuation limit); report the outcome to the user.");

    // The planner's closing reply settles into the done boundary: no
    // continuation, and the role entry is written directly.
    const done = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(done.continue, false, "the chain never requests another continuation");
    assert.equal(done.entries.length, 0, "no boundary drafts — the done entry went through pi.appendEntry");
    const dones = roleEntries(harness, "done");
    assert.equal(dones.length, 1, "the done role entry is already in the branch");
    assert.equal(entryData(dones[0]).reason, "done");
    assert.equal(entryData(dones[0]).prev, "planner");
    assert.equal(
      harness.notifications.filter((n) =>
        n.message.startsWith("Orchestrator: host continuation limit reached. Starting the final review round"),
      ).length,
      1,
      "still exactly one final-review warning",
    );
    assert.equal(runtime.finalReview, false, "the done boundary clears the final-review flag");
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-C2: stable 6-round chain identical to the 0.2.1 baseline
// ---------------------------------------------------------------------------

test("I-C2 stable: the same 6-round chain matches the 0.2.1 baseline exactly", async () => {
  const { harness, runtime } = await setup();
  try {
    assert.equal(isDurableHost(process.env), false, "durable signal must be off");
    await startExecutorChain(harness, runtime);

    for (let round = 1; round <= HOST_CONTINUATION_HARD_MAX; round += 1) {
      const settle = await executorSettle(harness);
      assert.equal(settle.continue, true, `round ${round}: stable keeps continuing past any budget`);
      assert.equal(runtime.finalReview, false, `round ${round}: the final review is unreachable on stable`);
      assert.equal(runtime.chainContinues, round);
      const notice = noticeOf(settle);
      assert.equal(notice.content, NOTICES.review, `round ${round}: the ordinary review notice`);
      assert.equal((notice.details as { kind?: string } | undefined)?.kind, "review");
      if (round < HOST_CONTINUATION_HARD_MAX) await sendBack(harness, runtime);
    }
    assert.equal(harness.notifications.length, 0, "no orchestrator warning on stable");

    await reviewSegmentStart(harness);
    const done = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(done.continue, false);
    assert.equal(done.entries.length, 1, "the done entry is returned as an ordinary boundary draft");
    assert.equal(entryData(done.entries[0]).reason, "done");
    assert.equal(roleEntries(harness, "done").length, 1);
    assert.equal(harness.notifications.length, 0, "still no warning on stable");
    assert.equal(runtime.finalReview, false);
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-C3 (v4.1 rule 6b): the reserve only survives a settle edge while the
// host actually holds queued inputs — the zeroing point is the settle edge
// itself, not the chain end
// ---------------------------------------------------------------------------

test("I-C3a durable: with the host holding the queue the settle edge keeps the reserve; delivery into the continued context refunds it", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await startExecutorChain(harness, runtime);

    // The host really holds two busy-time inputs (A-2 true branch, harness
    // simulation): the settle guard early-exits — no boundary drafts, no
    // continuation request — and the reserve must NOT be zeroed at the edge.
    setPendingMessages(harness, true);
    await harness.dispatchInput({ text: "also tweak the header", source: "interactive" });
    await harness.dispatchInput({ text: "and the footer", source: "interactive" });
    assert.equal(runtime.queuedInputsInChain, 2, "both busy-time inputs are counted");
    const settle = await executorSettle(harness);
    assert.equal(settle.continue, false, "queued input: the continuation belongs to the host");
    assert.equal(settle.entries.length, 0, "the guard early-exit stages nothing");
    assert.equal(
      runtime.queuedInputsInChain,
      2,
      "the settle edge must not zero the reserve while the host holds the inputs",
    );

    // The host continues the run on its queue; the first input reaches the
    // continued segment's request context and refunds its reserve.
    await harness.emitContextWithSystem(contextWithUserText("also tweak the header"));
    assert.equal(runtime.queuedInputsInChain, 1, "delivered: the reserve is refunded");
    assert.equal(runtime.undeliveredRunInputs.length, 1, "delivered: out of the notice queue");

    // With the host queue drained the settle reviews normally again.
    setPendingMessages(harness, false);
    const review = await executorSettle(harness);
    assert.equal(review.continue, true, "with the queue drained the ordinary review continues");
    assert.equal(runtime.queuedInputsInChain, 0, "the edge zeroed the drained reserve");
    assert.equal(runtime.finalReview, false, "round 1 is not the final review");
    assert.equal(runtime.chainContinues, 1);
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

test("I-C3b durable: with an empty host queue the settle edge zeroes the reserve and the final review stays at round 5", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await startExecutorChain(harness, runtime);

    // A-2 measured false: the host silently drops the busy-time input, so
    // `hasPendingMessages()` is false at the settle edge. The reserve is
    // observable right up to the boundary…
    setPendingMessages(harness, false);
    await harness.dispatchInput({ text: "doomed input", source: "interactive" });
    assert.equal(runtime.queuedInputsInChain, 1, "the dropped input still holds a reserve before the settle");
    // …and the edge zeroes it BEFORE the final-review decision reads it, so
    // the dropped input never tightens the budget.
    const settle = await executorSettle(harness);
    assert.equal(settle.continue, true);
    assert.equal(
      runtime.queuedInputsInChain,
      0,
      "the settle edge with an empty host queue zeroes the dropped inputs' reserve",
    );
    assert.equal(runtime.finalReview, false, "round 1: the dropped input must not pull the final review forward");

    // Rounds 2-4 stay ordinary and the final review is round 5, exactly like
    // the no-input chain (I-C1).
    for (let round = 2; round <= HOST_CONTINUATION_HARD_MAX - 1; round += 1) {
      await sendBack(harness, runtime);
      const ordinary = await executorSettle(harness);
      assert.equal(ordinary.continue, true, `round ${round}: budget not yet spent`);
      assert.equal(runtime.finalReview, false, `round ${round}: not the final review yet`);
    }
    await sendBack(harness, runtime);
    const finalSettle = await executorSettle(harness);
    assert.equal(finalSettle.continue, true);
    assert.equal(
      runtime.finalReview,
      true,
      `round ${HOST_CONTINUATION_HARD_MAX}: the final review is NOT pulled forward by dropped inputs`,
    );
    assert.equal(noticeOf(finalSettle).content, NOTICES.finalReview);
    assert.equal(runtime.chainContinues, HOST_CONTINUATION_HARD_MAX);
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-C4: finalReview is cleared by user turn / off / settled / session_start
// ---------------------------------------------------------------------------

test("I-C4: finalReview is cleared by a user turn, off, settled and session_start", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await activate(harness, runtime);

    // 1. a new user turn reopens handoff.
    runtime.finalReview = true;
    await harness.dispatchBeforeAgentStart("user", "next request");
    assert.equal(runtime.finalReview, false, "a user turn clears the final-review flag");

    // 2. a streaming `/orchestrator off` clears it at turn_end.
    runtime.finalReview = true;
    runtime.pendingOff = true;
    await harness.dispatchTurnEnd({ outcome: "completed", turnIndex: 0 }, { turnEndMemoryOnly: true });
    assert.equal(runtime.pendingOff, false);
    assert.equal(runtime.finalReview, false, "the off boundary clears the final-review flag");

    // 3. agent_settled ends the chain.
    runtime.finalReview = true;
    await harness.dispatchAgentSettled();
    assert.equal(runtime.finalReview, false, "settling clears the final-review flag");

    // 4. session_start resets the run tracking.
    runtime.finalReview = true;
    await harness.dispatchSessionStart();
    assert.equal(runtime.finalReview, false, "session_start clears the final-review flag");
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-C5: every continue:true passes through isFinalReview; the done boundary
// after the final review requests no continuation
// ---------------------------------------------------------------------------

test("I-C5 durable: every settle continuation matches isFinalReview and the done boundary spends nothing", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await startExecutorChain(harness, runtime);

    for (let round = 1; round <= HOST_CONTINUATION_HARD_MAX; round += 1) {
      const usedBefore = runtime.chainContinues;
      const expectedFinal = isFinalReview({
        used: usedBefore,
        queuedInputs: runtime.queuedInputsInChain,
        durable: true,
      });
      const settle = await executorSettle(harness);
      assert.equal(settle.continue, true, `round ${round}: the boundary continues`);
      assert.equal(
        runtime.finalReview,
        expectedFinal,
        `round ${round}: the final-review decision comes from isFinalReview`,
      );
      if (expectedFinal) {
        assert.equal(noticeOf(settle).content, NOTICES.finalReview);
      } else {
        assert.equal(noticeOf(settle).content, NOTICES.review);
      }
      if (round < HOST_CONTINUATION_HARD_MAX) await sendBack(harness, runtime);
    }

    // The final review's done boundary: no continuation is requested and the
    // counter does not move.
    await reviewSegmentStart(harness);
    const usedAfterFinal = runtime.chainContinues;
    const done = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(done.continue, false, "the done boundary requests no continuation");
    assert.equal(done.entries.length, 0, "the done entry is written directly at the spent budget");
    assert.equal(runtime.chainContinues, usedAfterFinal, "the done boundary spends no continuation");
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// I-C6: an input sent during the final review — entry survives, warns once
// ---------------------------------------------------------------------------

test("I-C6 durable: an input sent during the final review warns once and the done entry lands via appendEntry", async () => {
  const { harness, runtime } = await setup();
  try {
    setDurable(true);
    await startExecutorChain(harness, runtime);

    for (let round = 1; round < HOST_CONTINUATION_HARD_MAX; round += 1) {
      await executorSettle(harness);
      await sendBack(harness, runtime);
    }
    const finalSettle = await executorSettle(harness);
    assert.equal(runtime.finalReview, true);

    // The user sends a message while the final review is running.
    await harness.dispatchInput({ text: "one more thing please", source: "interactive" });
    assert.equal(runtime.queuedInputsInChain, 1, "the late input is counted like any busy-time input");

    await reviewSegmentStart(harness);
    const done = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(done.continue, false);
    assert.equal(done.entries.length, 0, "the boundary returns no drafts the host could drop");
    assert.equal(roleEntries(harness, "done").length, 1, "the done entry was written via pi.appendEntry");
    const late = harness.notifications.filter((n) =>
      n.message.startsWith("Orchestrator: host continuation limit reached. The message sent during the final review"),
    );
    assert.equal(late.length, 1, "the late-input warning fires exactly once");
    assert.equal(late[0]?.type, "warning");

    // R-2: the chain still settles after the done boundary — and the rule 6a
    // chain-end notice must NOT report the late input a second time (the
    // late-input warning above already covered it).
    await harness.dispatchAgentSettled(false);
    const lateAfterSettled = harness.notifications.filter((n) =>
      n.message.startsWith("Orchestrator: host continuation limit reached. The message sent during the final review"),
    );
    assert.equal(lateAfterSettled.length, 1, "still exactly one late-input warning after the settle");
    const rule6a = harness.notifications.filter(
      (n) => n.type === "warning" && n.message.includes("were not processed by the host"),
    );
    assert.equal(rule6a.length, 0, "the chain-end notice does not repeat the late input");
  } finally {
    setDurable(false);
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Role prompt: the finalReview flag adds exactly one closing instruction and
// the default render stays byte-for-byte identical (design §3.3)
// ---------------------------------------------------------------------------

test("role prompt: finalReview adds one closing instruction; the default render is unchanged", () => {
  const limits = { executorStepCap: 30, toolFailThreshold: 2, maxReviewRounds: 10 };
  const base = { role: "planner" as const, reason: "review" as const, plan: PLAN, reviewRound: 1 };
  const withoutFlag = renderRoleSystemSection(base, limits);
  assert.equal(withoutFlag.includes("Final review"), false, "no closing instruction by default");

  const withFlag = renderRoleSystemSection({ ...base, finalReview: true }, limits);
  assert.ok(withFlag.startsWith(withoutFlag), "the flag only appends");
  assert.equal(withFlag.slice(withoutFlag.length).split("\n").filter((line) => line.trim() !== "").length, 1);
  assert.ok(withFlag.includes("Final review"), "the closing instruction mentions the final review");
  assert.ok(withFlag.includes("orchestrator_handoff` is closed"), "the closing instruction closes the handoff");
});
