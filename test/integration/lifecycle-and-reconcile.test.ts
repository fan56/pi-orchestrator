/**
 * Layer 2 — boundary reconciliation outside the TUI, pendingOff plan A,
 * physical-model fallback chain, abort backfill, steer/follow-up and
 * factory isolation (architecture §3.2 / §4.2 / §9.3, WP-15b).
 *
 * Every test owns one or more harnesses and disposes all of them in `finally`.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createOrchestratorExtension } from "../../index.ts";
import { staticOrchestratorPrompt } from "../../src/core/prompts.ts";
import { rolePromptOf, tailStateOf } from "./tail-state-helpers.ts";
import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { ENTRY_ROLE } from "../../src/core/types.ts";
import {
  createMockPiHarness,
  DEFAULT_PLANNER_MODEL,
  type MockHarnessOptions,
  type MockModel,
  type MockPiHarness,
  type MockSessionEntry,
} from "./harness.ts";

const PLAN = "# Plan\n## Goal\nWire the lifecycle.\n## Steps\n1. Reconcile the tail.\n## Verification\n- Tests pass.";

function setup(options: MockHarnessOptions = {}): MockPiHarness {
  const harness = createMockPiHarness(options);
  createOrchestratorExtension({ configPath: harness.configPath })(harness.pi);
  return harness;
}

function patchConfig(harness: MockPiHarness, patch: Partial<OrchestratorConfigFile>): void {
  const current = JSON.parse(readFileSync(harness.configPath, "utf8")) as OrchestratorConfigFile;
  harness.writeConfig({ ...current, ...patch });
}

async function activate(harness: MockPiHarness): Promise<void> {
  await harness.runCommand("orchestrator", "on");
}

async function handoff(harness: MockPiHarness, plan = PLAN): Promise<void> {
  const tool = harness.getRegisteredTool("orchestrator_handoff");
  assert.ok(tool !== undefined);
  const execute = tool.definition.execute as (
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ isError?: boolean }>;
  const result = await execute("handoff-1", { plan }, undefined, undefined, harness.getToolContext());
  assert.notEqual(result.isError, true);
}

function roleEntries(harness: MockPiHarness): MockSessionEntry[] {
  return harness.getBranch().filter((entry) => entry.customType === ENTRY_ROLE);
}

function reasonOf(entry: MockSessionEntry | undefined): string | undefined {
  return (entry?.data as { reason?: string } | undefined)?.reason;
}

/**
 * Observe the live WP-13a tail `<orchestrator-state>` notice through the
 * request projection (no direct runtime access). The system section itself is
 * the byte-invariant static prompt; the role and every dynamic field ride the
 * tail. `""` while inactive.
 */
async function rolePrompt(harness: MockPiHarness): Promise<string> {
  return await tailStateOf(harness);
}

// ---------------------------------------------------------------------------
// Non-TUI (print / hasUI=false): no EntryRenderer, no entry_appended event
// ---------------------------------------------------------------------------

test("print mode runs Planner -> Handoff -> Executor -> Review -> Done with only branch reconciliation", async () => {
  const harness = setup({ mode: "print" });
  try {
    assert.equal(harness.getContext().hasUI, false);
    await harness.dispatchSessionStart();
    await activate(harness);
    assert.match(await rolePrompt(harness), /<orchestrator-state role="planner"/);
    assert.equal(await rolePromptOf(harness), staticOrchestratorPrompt(), "the system section is the static prompt");

    await harness.dispatchTurnStart();
    await harness.dispatchMessageEnd({
      role: "assistant",
      content: [{ type: "text", text: "I will plan the change." }],
      stopReason: "stop",
      timestamp: 10,
    });
    await handoff(harness);
    assert.match(await rolePrompt(harness), /<orchestrator-state role="executor"/);

    await harness.dispatchTurnStart();
    await harness.dispatchMessageEnd({
      role: "assistant",
      content: [{ type: "text", text: "Implemented and verified." }],
      stopReason: "stop",
      timestamp: 20,
    });

    const review = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(review.valid, true);
    assert.equal(review.continue, true);
    assert.equal(reasonOf(review.entries[0]), "review");

    // `pendingBoundarySync` tail reconciliation happens on the next request.
    const reviewPrompt = await rolePrompt(harness);
    assert.match(reviewPrompt, /<orchestrator-state role="planner"/);
    assert.match(reviewPrompt, /Review round/);

    await harness.dispatchTurnStart();
    await harness.dispatchMessageEnd({
      role: "assistant",
      content: [{ type: "text", text: "Final answer for the user." }],
      stopReason: "stop",
      timestamp: 30,
    });
    const done = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(done.continue, false);
    assert.equal(reasonOf(done.entries[0]), "done");
    assert.equal((done.entries[0]?.data as { aborted?: boolean })?.aborted, false);

    await harness.dispatchAgentSettled(false);
    assert.equal(reasonOf(roleEntries(harness).at(-1)), "done");

    assert.equal(harness.entryRendererCalls.length, 0, "print mode must never call EntryRenderer");
    assert.equal(harness.emittedEvents.includes("entry_appended"), false);
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Discarded boundary drafts (runner valid === false)
// ---------------------------------------------------------------------------

test("discarded boundary drafts roll memory back to the real branch tail", async () => {
  const harness = setup({ mode: "print" });
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    assert.match(await rolePrompt(harness), /<orchestrator-state role="executor"/);

    const result = await harness.dispatchAgentBeforeSettle(
      { outcome: "completed" },
      { discardBoundaryDrafts: true },
    );
    assert.equal(result.valid, false);
    assert.equal(result.entries.length, 0);
    assert.equal(roleEntries(harness).length, 2, "no review entry may reach the branch");

    // Memory was staged to Planner/review; the next turn_start must refold.
    await harness.dispatchTurnStart();
    assert.match(await rolePrompt(harness), /<orchestrator-state role="executor"/);
    assert.equal(reasonOf(roleEntries(harness).at(-1)), "handoff");
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// P0-4 scheme A: streaming /orchestrator off
// ---------------------------------------------------------------------------

test("streaming off is consumed by turn_end without continue:true and restores model/label", async () => {
  const harness = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    assert.equal(harness.hiddenThinkingLabelHistory.at(-1), "");

    await harness.dispatchBeforeAgentStart("user", "work");
    await harness.runCommand("orchestrator", "off");
    assert.ok(
      harness.notifications.some(
        (notice) => notice.type === "info" && /after the current step/.test(notice.message),
      ),
    );

    const boundary = await harness.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(boundary.valid, true);
    assert.equal(boundary.continue, false, "scheme A must not force agent.continue()");
    assert.equal(boundary.entries.length, 1);
    assert.equal((boundary.entries[0]?.data as { role?: string })?.role, null);
    assert.equal(reasonOf(boundary.entries[0]), "off");

    assert.equal(harness.currentModelModel?.provider, DEFAULT_PLANNER_MODEL.provider);
    assert.equal(harness.hiddenThinkingLabelHistory.at(-1), undefined);
    assert.equal(await rolePrompt(harness), "");
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

test("streaming off with no turn_end is consumed by agent_settled as an absolute fallback", async () => {
  const harness = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "work");
    await harness.runCommand("orchestrator", "off");
    assert.notEqual(reasonOf(roleEntries(harness).at(-1)), "off");

    // Abort/error skipped turn_end entirely.
    await harness.dispatchAgentSettled(true);

    assert.equal(reasonOf(roleEntries(harness).at(-1)), "off");
    assert.equal(harness.currentModelModel?.provider, DEFAULT_PLANNER_MODEL.provider);
    assert.equal(harness.hiddenThinkingLabelHistory.at(-1), undefined);
    assert.equal(await rolePrompt(harness), "");
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// P2-5: pi.setModel() false fallback chain + try/finally
// ---------------------------------------------------------------------------

test("setModel false walks previousModel -> Planner -> first available and warns once", async () => {
  const harness = setup();
  try {
    const carry: MockModel = {
      provider: "carry-prov",
      id: "carry-model",
      name: "Carry Model",
      api: "openai-completions",
      contextWindow: 64_000,
      maxTokens: 2_000,
      thinking: false,
      hasAuth: true,
      virtual: false,
    };
    harness.registerModel(carry);
    await harness.pi.setModel(carry as unknown as Parameters<typeof harness.pi.setModel>[0]);
    await harness.dispatchSessionStart();
    await activate(harness); // remembers carry as previousModel

    const marker = harness.setModelCalls.length;
    harness.setModelResultQueue = [false, false, false];
    await harness.runCommand("orchestrator", "off");

    const attempts = harness.setModelCalls.slice(marker);
    assert.deepEqual(
      attempts.map((call) => `${call.provider}/${call.id}`),
      ["carry-prov/carry-model", "planner-prov/planner-model-1", "executor-prov/executor-model-1"],
    );
    assert.ok(
      harness.notifications.some(
        (notice) => notice.type === "warning" && /could not restore a physical model/i.test(notice.message),
      ),
    );

    // try/finally cleared internalModelSwitch: a genuine model_select must be
    // processed again and write a fresh activate entry.
    const before = roleEntries(harness).length;
    const virtual = harness.findModel("orchestrator", "orchestrator");
    assert.ok(virtual !== undefined);
    await harness.dispatchModelSelect(virtual, harness.currentModelModel, "set");
    assert.equal(roleEntries(harness).length, before + 1);
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

test("an exception from setModel still resets internalModelSwitch via try/finally", async () => {
  const harness = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);

    const original = harness.pi.setModel;
    type SetModelFn = typeof original;
    const api = harness.pi as unknown as { setModel: SetModelFn };
    let thrown = false;
    api.setModel = (async (model: Parameters<SetModelFn>[0]): Promise<boolean> => {
      if (!thrown) {
        thrown = true;
        throw new Error("injected setModel failure");
      }
      return original(model);
    }) as SetModelFn;

    await assert.rejects(() => harness.runCommand("orchestrator", "off"), /injected setModel failure/);
    api.setModel = original;

    const before = roleEntries(harness).length;
    const virtual = harness.findModel("orchestrator", "orchestrator");
    assert.ok(virtual !== undefined);
    await harness.dispatchModelSelect(virtual, harness.currentModelModel, "set");
    assert.equal(roleEntries(harness).length, before + 1, "internalModelSwitch must be false again");
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Abort backfill for all three review states
// ---------------------------------------------------------------------------

for (const reviewState of ["review", "progress", "tool-failures"] as const) {
  // WP-14a: the Stop no longer backfills the banner at settle — it stages
  // `pendingAbortResume`, and the banner lands when the user's next turn
  // opens, BEFORE the `user` entry (behavior 1 + 2).
  test(`agent_settled(aborted) defers the Completion Banner to the user's next turn from ${reviewState}`, async () => {
    const harness = setup();
    try {
      if (reviewState === "progress") patchConfig(harness, { executorStepCap: 5 });
      if (reviewState === "tool-failures") patchConfig(harness, { toolFailThreshold: 1 });

      await harness.dispatchSessionStart();
      await activate(harness);
      await handoff(harness);
      await harness.dispatchTurnStart();

      if (reviewState === "review") {
        const boundary = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
        assert.equal(reasonOf(boundary.entries[0]), "review");
      } else if (reviewState === "progress") {
        for (let index = 0; index < 5; index += 1) {
          await harness.dispatchMessageEnd({
            role: "assistant",
            content: [{ type: "text", text: `step ${index}` }],
            stopReason: "stop",
            timestamp: 100 + index,
          });
        }
        const boundary = await harness.dispatchTurnEnd({ outcome: "completed" });
        assert.equal(reasonOf(boundary.entries[0]), "progress");
      } else {
        await harness.dispatchToolExecutionEnd({
          toolCallId: "fatal",
          toolName: "bash",
          result: { content: [{ type: "text", text: "Command exited with code 3" }], structuredContent: { exit_code: 3 } },
          isError: false,
        });
        const boundary = await harness.dispatchTurnEnd({ outcome: "completed" });
        assert.equal(reasonOf(boundary.entries[0]), "tool-failures");
      }

      // The user presses Esc during the Planner review step: no banner yet,
      // the transition entry stays the last one on the branch.
      await harness.dispatchAgentSettled(true);
      assert.equal(reasonOf(roleEntries(harness).at(-1)), reviewState);
      assert.equal(
        roleEntries(harness).filter((entry) => reasonOf(entry) === "done").length,
        0,
      );

      // The user's next turn writes done(aborted) FIRST, then the user entry.
      await harness.dispatchBeforeAgentStart("user", "how far did it get?");

      const entries = roleEntries(harness);
      const done = entries.at(-2);
      assert.equal(reasonOf(done), "done", "an aborted review still produces a banner entry");
      assert.equal((done?.data as { aborted?: boolean })?.aborted, true);
      const summary = (done?.data as { summary?: string })?.summary ?? "";
      assert.match(summary, /Planner's final reply was interrupted during review/);
      assert.equal(reasonOf(entries.at(-1)), "user");
      assert.equal(harness.setActiveToolsCallCount, 0);
    } finally {
      harness.dispose();
    }
  });
}

// ---------------------------------------------------------------------------
// Streamed steer / follow-up and invalid configuration
// ---------------------------------------------------------------------------

test("streaming steer keeps the Executor role; an idle user message goes through before_agent_start", async () => {
  const harness = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchTurnStart();
    const before = roleEntries(harness).length;

    await harness.dispatchMessageEnd({
      role: "user",
      content: [{ type: "text", text: "change course mid-execution" }],
      timestamp: 5,
    });
    assert.match(await rolePrompt(harness), /<orchestrator-state role="executor"/);
    assert.equal(roleEntries(harness).length, before, "steer must not write a role entry");

    await harness.dispatchBeforeAgentStart("user", "new task");
    assert.equal(reasonOf(roleEntries(harness).at(-1)), "user");
    assert.equal((roleEntries(harness).at(-1)?.data as { prev?: string })?.prev, "executor");
    assert.match(await rolePrompt(harness), /interrupted the Executor/);
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

test("invalid config in before_agent_start warns only and never returns a dirty message", async () => {
  const harness = setup({ skipDefaultConfig: true });
  try {
    await harness.dispatchSessionStart();
    const virtual = harness.findModel("orchestrator", "orchestrator");
    assert.ok(virtual !== undefined);

    // Selecting the virtual model with an invalid config warns but leaves the
    // session inactive; ctx.model is nonetheless virtual for this probe.
    await harness.pi.setModel(virtual as unknown as Parameters<typeof harness.pi.setModel>[0]);
    const warningsBefore = harness.notifications.filter((notice) => notice.type === "warning").length;

    await harness.dispatchBeforeAgentStart("custom", "hello");
    assert.ok(
      harness.notifications.filter((notice) => notice.type === "warning").length > warningsBefore,
      "an actionable warning must be emitted",
    );
    assert.equal(harness.sentMessages.length, 0, "no dirty custom message may be returned");
    assert.equal(roleEntries(harness).length, 0);
    assert.equal(await rolePrompt(harness), "");
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Factory isolation and branch rebuild
// ---------------------------------------------------------------------------

test("two factory instances never share state", async () => {
  const first = setup();
  const second = setup();
  try {
    await first.dispatchSessionStart();
    await second.dispatchSessionStart();
    await activate(first);
    assert.match(await rolePrompt(first), /<orchestrator-state role="planner"/);
    assert.equal(await rolePrompt(second), "");

    await activate(second);
    await handoff(second);
    assert.match(await rolePrompt(first), /<orchestrator-state role="planner"/, "first instance must be untouched");
    assert.match(await rolePrompt(second), /<orchestrator-state role="executor"/);

    assert.equal(first.setActiveToolsCallCount, 0);
    assert.equal(second.setActiveToolsCallCount, 0);
  } finally {
    first.dispose();
    second.dispose();
  }
});

test("/tree switching and compaction rebuild the same deterministic state", async () => {
  const harness = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    const activateEntry = roleEntries(harness).at(-1);
    assert.ok(activateEntry !== undefined);
    await handoff(harness);
    const handoffEntry = roleEntries(harness).at(-1);
    assert.ok(handoffEntry !== undefined);
    assert.match(await rolePrompt(harness), /<orchestrator-state role="executor"/);

    await harness.dispatchSessionCompact();
    assert.match(await rolePrompt(harness), /<orchestrator-state role="executor"/, "compaction must not reset state");

    harness.switchBranch(activateEntry.id);
    await harness.dispatchSessionTree(activateEntry.id, handoffEntry.id);
    assert.match(await rolePrompt(harness), /<orchestrator-state role="planner"/);

    harness.switchBranch(handoffEntry.id);
    await harness.dispatchSessionTree(handoffEntry.id, activateEntry.id);
    assert.match(await rolePrompt(harness), /<orchestrator-state role="executor"/);
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// N2(a): a re-presented prompt (de-dup hit) must still expire the previous
// turn's decision hint slots
// ---------------------------------------------------------------------------

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("a re-presented prompt (same message id) still expires the previous turn's classify hint", async () => {
  const harness = setup({ cwd: "/repo" });
  // Pin the decision telemetry home to a temp dir for this test only (the
  // log resolves its home lazily, once per process).
  const decisionHome = mkdtempSync(join(tmpdir(), "pi-orch-lifecycle-decision-"));
  const previousDecisionHome = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = decisionHome;
  try {
    patchConfig(harness, {
      decisionEnabled: true,
      decisionClassify: true,
      decisionTimeoutMs: 5000,
    });
    harness.injectClassifierForTest({
      findOfType: () => ({ id: "jev-latest", provider: "typesafe" }) as never,
      classify: async () => ({
        api: "typesafe-system-one",
        provider: "typesafe",
        model: "jev-latest",
        answers: { kind: { type: "choice", choice: "request", confidence: 0.9 } },
        stopReason: "stop",
        timestamp: 0,
      }),
    });

    await harness.dispatchSessionStart();
    await activate(harness);

    // Turn 1 parks the classify notice in the slot.
    await harness.dispatchBeforeAgentStart("user", "identical text");
    await sleepMs(120);
    const tail1 = await tailStateOf(harness);
    assert.ok(
      tail1.includes("Decision layer classified this message"),
      "sanity: turn 1 parked the classify notice in the planning tail",
    );

    // Turn 2 re-presents the SAME text: the message id is a de-dup hit, but
    // the new user turn must still expire the previous turn's hint before
    // the early return skips re-classification.
    await harness.dispatchBeforeAgentStart("user", "identical text");
    const tail2 = await tailStateOf(harness);
    assert.equal(
      tail2.includes("Decision layer classified this message"),
      false,
      "a de-dup-skipped user turn must still clear the stale classify hint",
    );
  } finally {
    process.env.PI_CODING_AGENT_DIR = previousDecisionHome;
    try {
      rmSync(decisionHome, { recursive: true, force: true });
    } catch {
      // Non-fatal.
    }
    harness.dispose();
  }
});
