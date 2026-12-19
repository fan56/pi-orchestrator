/**
 * Integration tests for the 0.2.0 features over `MockPiHarness`:
 *
 * 1. A named combo (`/orchestrator on glm`) registers the
 *    `orchestrator-glm` virtual model, switches to it, and the router
 *    resolves the combo's routes while the role entry records the combo's
 *    planner selection.
 * 2. The decision layer defaults to OFF: a full planner→executor→review
 *    round performs ZERO classify calls even when the host registry would
 *    answer.
 * 3. (B8 regression) With the layer ON, a classify result that resolves
 *    AFTER the planner's first request must still be delivered on the next
 *    planner-planning request, and must never leak into the executor phase.
 *    A review hint that lands late is consumed on the review request and
 *    expires on the next user turn.
 */

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The decision-layer telemetry log resolves its home once per process: pin
// it to a temp dir BEFORE importing the extension so tests never touch the
// real `~/.pi/agent/orchestrator/decisions.jsonl`.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-orch-decision-it-"));

import { ENTRY_ROLE } from "../../src/core/types.ts";
import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { createOrchestratorExtension } from "../../index.ts";
import { staticOrchestratorPrompt } from "../../src/core/prompts.ts";
import { decisionStyleQuestion } from "../../src/core/decision-style.ts";
import { rolePromptOf as staticSectionOf, tailStateOf } from "./tail-state-helpers.ts";
import {
  createMockPiHarness,
  DEFAULT_EXECUTOR_MODEL,
  DEFAULT_PLANNER_MODEL,
  type MockPiHarness,
} from "./harness.ts";

const disposables: MockPiHarness[] = [];

function harnessWithConfig(config: Partial<OrchestratorConfigFile>): MockPiHarness {
  const harness = createMockPiHarness({ cwd: "/repo" });
  disposables.push(harness);
  const base = JSON.parse(harness.readConfigForTest()) as OrchestratorConfigFile;
  harness.writeConfig({ ...base, ...config });
  harness.loadExtensionForTest();
  return harness;
}

after(() => {
  for (const harness of disposables) harness.dispose();
  disposables.length = 0;
  // Best-effort cleanup of the telemetry temp home.
  try {
    rmSync(process.env.PI_CODING_AGENT_DIR ?? "", { recursive: true, force: true });
  } catch {
    // Non-fatal.
  }
});

/**
 * Observe the live WP-13a tail `<orchestrator-state>` notice exactly as a
 * real request would receive it. The system section is the byte-invariant
 * static prompt; decision-layer hints and the role ride the tail (§4.2).
 */
async function rolePromptOf(harness: MockPiHarness): Promise<string> {
  return await tailStateOf(harness);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function roleEntries(harness: MockPiHarness): { role: unknown; reason: unknown; selection: unknown }[] {
  return harness
    .getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === ENTRY_ROLE)
    .map((entry) => {
      const data = entry.data as Record<string, unknown> | undefined;
      return {
        role: data?.role,
        reason: data?.reason,
        selection: data?.selection,
      };
    });
}

describe("named combos end to end", () => {
  test("/orchestrator on glm switches to the combo virtual model and routes by it", async () => {
    const harness = harnessWithConfig({
      combos: {
        glm: {
          planner: { provider: DEFAULT_PLANNER_MODEL.provider, model: DEFAULT_PLANNER_MODEL.id, effort: "high" },
          executor: { provider: DEFAULT_EXECUTOR_MODEL.provider, model: DEFAULT_EXECUTOR_MODEL.id, effort: "low" },
        },
      },
    });

    await harness.dispatchSessionStart();

    // The combo virtual model is registered after the capacity sync.
    assert.equal(
      harness.findModel("orchestrator", "orchestrator-glm")?.virtual,
      true,
      "orchestrator-glm must be registered as a virtual model",
    );

    await harness.runCommand("orchestrator", "on glm");
    assert.equal(harness.currentModelModel?.id, "orchestrator-glm");

    // The role entry records the combo's planner selection.
    const activate = roleEntries(harness).at(-1);
    assert.equal(activate?.role, "planner");
    assert.equal(activate?.reason, "activate");
    assert.deepEqual(activate?.selection, {
      provider: DEFAULT_PLANNER_MODEL.provider,
      model: DEFAULT_PLANNER_MODEL.id,
      effort: "high",
    });

    // The router resolves the combo routes per target role.
    const request = {
      model: harness.findModel("orchestrator", "orchestrator-glm"),
      thinkingLevel: "medium",
      reason: "user",
      messages: [],
    };
    const route = (await harness.routeVirtualModelForTest(request)) as
      | { model: { id: string }; thinkingLevel: string }
      | undefined;
    assert.equal(route?.model.id, DEFAULT_PLANNER_MODEL.id);
    assert.equal(route?.thinkingLevel, "high");

    // An unknown combo reports the usable names instead of switching.
    await harness.runCommand("orchestrator", "on nope");
    assert.ok(
      harness.notifications.some((n) => n.message.includes("Unknown combination") && n.message.includes("glm")),
    );
    assert.equal(harness.currentModelModel?.id, "orchestrator-glm");
  });
});

describe("decision layer off = zero outbound calls", () => {
  test("a full planner→executor→review round makes zero classify calls by default", async () => {
    const harness = harnessWithConfig({});
    let classifyCalls = 0;
    // The mock registry would answer every classify; with the layer off it
    // must never be reached through the extension's caller.
    harness.injectClassifierForTest({
      findOfType: () => ({ id: "jev-latest", provider: "typesafe" }) as never,
      classify: async () => {
        classifyCalls += 1;
        return {
          api: "typesafe-system-one",
          provider: "typesafe",
          model: "jev-latest",
          answers: {
            kind: { type: "choice", choice: "request", confidence: 0.9 },
          },
          stopReason: "stop",
          timestamp: 0,
        } as never;
      },
    });

    await harness.dispatchSessionStart();
    await harness.runCommand("orchestrator", "on");

    // Planner first pass over a user turn.
    await harness.dispatchBeforeAgentStart("user", "fix the bug");
    await harness.dispatchAgentStart();
    await harness.dispatchTurnStart();

    // Handoff: the planner hands the plan to the executor.
    const handoffTool = harness.getRegisteredTool("orchestrator_handoff");
    assert.ok(handoffTool, "the handoff tool must be registered");
    const execute = handoffTool.definition.execute as (
      toolCallId: string,
      params: unknown,
      signal: unknown,
      onUpdate: unknown,
      ctx: unknown,
    ) => Promise<unknown>;
    assert.equal(typeof execute, "function");
    await execute(
      "handoff-1",
      { plan: "# Plan\n## Goal\nx\n## Steps\n1. do\n## Acceptance criteria\n- ok\n## Proof\nnone" },
      undefined,
      undefined,
      harness.getToolContext(),
    );

    // Executor phase: steps and a final report.
    await harness.dispatchTurnEnd({ outcome: "completed", turnIndex: 0 });
    await harness.dispatchAgentStart();
    await harness.dispatchTurnStart();
    await harness.dispatchMessageEnd({
      role: "assistant",
      stopReason: "stop",
      timestamp: new Date().toISOString(),
      content: [{ type: "text", text: "Done: fixed and verified." }],
    });

    // Executor -> review boundary.
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    await harness.dispatchAgentSettled();

    assert.equal(
      classifyCalls,
      0,
      "decision layer OFF must make zero outbound classify calls",
    );

    // Status reports the off decision line.
    await harness.runCommand("orchestrator", "status");
    assert.ok(
      harness.notifications.some((n) => n.message.includes("decision: off")),
      "the status must show `decision: off` when the layer is off",
    );
  });
});

// ---------------------------------------------------------------------------
// B8 regression: decision layer ON — hint delivery through the race window
// ---------------------------------------------------------------------------

/** A classify/goal/review answer set shaped like pi-ai's classify() output. */
function decisionResult(answers: Record<string, unknown>): unknown {
  return {
    api: "typesafe-system-one",
    provider: "typesafe",
    model: "jev-latest",
    answers,
    stopReason: "stop",
    timestamp: 0,
  };
}

/** Inject a classifier whose classify() resolves after `delayMs`. */
function injectDelayedClassifier(
  harness: MockPiHarness,
  delayMs: number,
  gate: { resolve: () => void },
): void {
  harness.injectClassifierForTest({
    findOfType: () => ({ id: "jev-latest", provider: "typesafe" }) as never,
    classify: async () => {
      await sleep(delayMs);
      gate.resolve();
      return decisionResult({ kind: { type: "choice", choice: "request", confidence: 0.9 } });
    },
  });
}

describe("decision layer on = hint delivery (B8)", () => {
  test("a classify result that lands AFTER the first planner request is delivered on the next planning request and never leaks to the executor", async () => {
    const harness = harnessWithConfig({
      decisionEnabled: true,
      decisionClassify: true,
      decisionTimeoutMs: 5000,
    });
    const gate = { resolve: () => {} };
    injectDelayedClassifier(harness, 80, gate);

    await harness.dispatchSessionStart();
    await harness.runCommand("orchestrator", "on");

    // Planner's FIRST request races ahead of the classify result.
    await harness.dispatchBeforeAgentStart("user", "fix the bug");
    await harness.dispatchAgentStart();
    await harness.dispatchTurnStart();
    assert.equal(await staticSectionOf(harness), staticOrchestratorPrompt(), "the system section is the static prompt");
    const earlyPrompt = await rolePromptOf(harness);
    assert.equal(earlyPrompt.includes("Decision layer classified this message"), false,
      "the hint must not appear before the classify result arrives");

    // The result lands 80ms later, while the role is still planner/planning.
    await sleep(120);

    // The NEXT planner-planning request consumes the parked hint.
    const latePrompt = await rolePromptOf(harness);
    assert.ok(
      latePrompt.includes("Decision layer classified this message"),
      "a late classify hint must still be delivered to the planner (A2 fix)",
    );
    // Phase-persistent: a further planning request in the same phase (no new
    // user turn) must still carry it, so the tail stays byte-stable.
    const againPrompt = await rolePromptOf(harness);
    assert.ok(againPrompt.includes("Decision layer classified this message"),
      "the hint persists across planning requests within the same phase");

    // Executor phase must never see the classify hint.
    const tool = harness.getRegisteredTool("orchestrator_handoff");
    assert.ok(tool, "the handoff tool must be registered");
    const execute = tool.definition.execute as (
      toolCallId: string,
      params: unknown,
      signal: unknown,
      onUpdate: unknown,
      ctx: unknown,
    ) => Promise<unknown>;
    await execute(
      "handoff-1",
      { plan: "# Plan\n## Goal\nx\n## Steps\n1. do\n## Acceptance criteria\n- ok\n## Proof\nrequired" },
      undefined,
      undefined,
      harness.getToolContext(),
    );
    const executorPrompt = await rolePromptOf(harness);
    assert.match(executorPrompt, /<orchestrator-state role="executor"/);
    assert.equal(executorPrompt.includes("Decision layer classified this message"), false,
      "the classify hint must never leak into the executor phase");
  });

  test("a review hint that lands after the review request starts persists across review requests and expires on the next user turn", async () => {
    const harness = harnessWithConfig({
      decisionEnabled: true,
      decisionReview: true,
      decisionTimeoutMs: 5000,
    });
    harness.injectClassifierForTest({
      findOfType: () => ({ id: "jev-latest", provider: "typesafe" }) as never,
      classify: async () =>
        decisionResult({ verdict: { type: "choice", choice: "send_back", confidence: 0.8 } }),
    });

    await harness.dispatchSessionStart();
    await harness.runCommand("orchestrator", "on");

    // Planner plans, hands off.
    await harness.dispatchBeforeAgentStart("user", "build it");
    await harness.dispatchAgentStart();
    await harness.dispatchTurnStart();
    const tool = harness.getRegisteredTool("orchestrator_handoff");
    assert.ok(tool);
    const execute = tool.definition.execute as (
      toolCallId: string,
      params: unknown,
      signal: unknown,
      onUpdate: unknown,
      ctx: unknown,
    ) => Promise<unknown>;
    await execute(
      "handoff-1",
      { plan: "# Plan\n## Goal\ny\n## Steps\n1. do\n## Acceptance criteria\n- ok\n## Proof\nrequired" },
      undefined,
      undefined,
      harness.getToolContext(),
    );

    // Executor report + review boundary fires the fire-and-forget review call.
    await harness.dispatchTurnEnd({ outcome: "completed", turnIndex: 0 });
    await harness.dispatchAgentStart();
    await harness.dispatchTurnStart();
    await harness.dispatchMessageEnd({
      role: "assistant",
      stopReason: "stop",
      timestamp: new Date().toISOString(),
      content: [{ type: "text", text: "Done: built and verified." }],
    });
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" });

    // The review call resolves asynchronously; the FIRST review request may
    // legitimately miss it, but the hint must then PARK (not be dropped by a
    // non-review reader) and be consumed on the next review request.
    await sleep(120);
    const reviewPrompt = await rolePromptOf(harness);
    assert.match(reviewPrompt, /<orchestrator-state role="planner"/);
    assert.ok(
      reviewPrompt.includes("Decision layer reviewed the executor's report"),
      "a late review hint must be consumed during the review phase (A2 fix)",
    );
    assert.equal(reviewPrompt.includes("Decision layer classified this message"), false);

    // Phase-persistent: a further review request in the same review phase
    // must still carry it, so the tail stays byte-stable.
    const repeatPrompt = await rolePromptOf(harness);
    assert.ok(repeatPrompt.includes("Decision layer reviewed the executor's report"),
      "the review hint persists across review requests within the same phase");

    // A NEW user turn expires any unconsumed decision slots.
    await harness.dispatchBeforeAgentStart("user", "next request entirely unrelated");
    const newTurnPrompt = await rolePromptOf(harness);
    assert.equal(newTurnPrompt.includes("Decision layer reviewed the executor's report"), false,
      "an old review hint must never leak into a later user turn");
  });
});

// ---------------------------------------------------------------------------
// WP-15: composition root wiring — the decision-style first ask rides
// `orchestrator_handoff`'s `beforeFirstHandoff` hook, `orchestrator_task_update`
// registers at load time, and `/orchestrator status` gains the
// `Decision style:` / `Planner extra tools:` lines (sync-v2 §4.8 / WP-15).
// ---------------------------------------------------------------------------

/** Drive one planner first pass up to the point where a handoff may execute. */
async function plannerFirstPass(harness: MockPiHarness): Promise<void> {
  await harness.dispatchSessionStart();
  await harness.runCommand("orchestrator", "on");
  await harness.dispatchBeforeAgentStart("user", "fix the bug");
  await harness.dispatchAgentStart();
  await harness.dispatchTurnStart();
}

/** Execute `orchestrator_handoff` through the composition-root registration. */
async function executeHandoff(
  harness: MockPiHarness,
): Promise<{ isError?: boolean; details?: { error?: string; reviewRound?: number } }> {
  const tool = harness.getRegisteredTool("orchestrator_handoff");
  assert.ok(tool, "the handoff tool must be registered");
  const execute = tool.definition.execute as (
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ isError?: boolean; details?: { error?: string; reviewRound?: number } }>;
  return await execute(
    "handoff-wp15",
    { plan: "# Plan\n## Goal\nx\n## Steps\n1. do\n## Acceptance criteria\n- ok\n## Proof\nnone" },
    undefined,
    undefined,
    harness.getToolContext(),
  );
}

describe("composition root wiring (WP-15)", () => {
  test("loading index.ts registers the handoff and task update tools without throwing", () => {
    const harness = harnessWithConfig({});
    assert.ok(
      harness.getRegisteredTool("orchestrator_handoff"),
      "orchestrator_handoff must be registered",
    );
    assert.ok(
      harness.getRegisteredTool("orchestrator_task_update"),
      "orchestrator_task_update must be registered by the composition root",
    );
  });

  test("unconfigured askStyle: the first handoff asks once and the answer persists to the global config file", async () => {
    const harness = harnessWithConfig({});
    await plannerFirstPass(harness);

    // The ask overlay resolves with the user's multi-select answer.
    harness.uiCustomResultQueue.push({
      cancelled: false,
      answers: [
        {
          id: "1",
          question: decisionStyleQuestion().question,
          selected: ["Technical decisions"],
          custom: "",
        },
      ],
    });

    const result = await executeHandoff(harness);
    assert.notEqual(result.isError, true, "the handoff must proceed after the answer");

    const file = JSON.parse(harness.readConfigForTest()) as { askStyle?: string };
    assert.equal(file.askStyle, "Technical decisions", "the answer must land in the global config file");
  });

  test("configured askStyle: no first ask pops and the handoff proceeds", async () => {
    const harness = harnessWithConfig({ askStyle: "none" });
    await plannerFirstPass(harness);

    // Direct "did the panel open" probe: ui.custom consumes from this queue.
    // A sentinel left unconsumed after the handoff proves the panel never
    // popped (under cancel = skip-and-continue, an aborted handoff can no
    // longer serve as the not-asked signal).
    const sentinel = { cancelled: false, answers: [] };
    harness.uiCustomResultQueue.push(sentinel);

    const result = await executeHandoff(harness);
    assert.notEqual(result.isError, true, "a configured askStyle must skip the ask");
    assert.equal(harness.uiCustomResultQueue.length, 1, "the panel must not open");
    assert.equal(harness.uiCustomResultQueue[0], sentinel, "the sentinel must stay unconsumed");

    const file = JSON.parse(harness.readConfigForTest()) as { askStyle?: string };
    assert.equal(file.askStyle, "none", "the configured value must stay untouched");
  });

  test("a cancelled first ask skips the ask and the handoff continues with no config write", async () => {
    const harness = harnessWithConfig({});
    await plannerFirstPass(harness);

    harness.uiCustomResultQueue.push({ cancelled: true, answers: [] });

    const result = await executeHandoff(harness);
    assert.notEqual(result.isError, true, "a cancelled ask must not abort the handoff (skip)");

    const file = JSON.parse(harness.readConfigForTest()) as { askStyle?: string };
    assert.equal(file.askStyle ?? "", "", "a cancelled ask must not persist askStyle");

    // Same session: the second handoff attempt must not pop the panel again.
    // A NEW user turn clears the plan (`applyUserTurnTransition`), so the next
    // handoff is a REAL first handoff and the hook actually runs — the
    // unanswered session style alone must keep the panel closed.
    await harness.dispatchBeforeAgentStart("user", "next request in the same session");
    const sentinel = { cancelled: false, answers: [] };
    harness.uiCustomResultQueue.push(sentinel);
    const second = await executeHandoff(harness);
    assert.notEqual(second.isError, true, "the second first-handoff must proceed");
    assert.equal(harness.uiCustomResultQueue.length, 1, "no second ask in this session");
    assert.equal(harness.uiCustomResultQueue[0], sentinel, "the sentinel must stay unconsumed");
  });

  test("status: no configured style reads as not set (asks once), extras read as none", async () => {
    const harness = harnessWithConfig({});
    await harness.dispatchSessionStart();
    await harness.runCommand("orchestrator", "status");
    assert.ok(
      harness.notifications.some((n) => n.message.includes("Decision style: not set (asks once)")),
      "an unconfigured style must read as `not set (asks once)`",
    );
    assert.ok(
      harness.notifications.some((n) => n.message.includes("Planner extra tools: none")),
      "empty planner extra tools must read as `none`",
    );
  });

  test("status: configured categories and planner extra tools are shown", async () => {
    const harness = harnessWithConfig({
      askStyle: "Technical decisions、Scope changes",
      plannerExtraTools: ["ctx7", "read"],
    });
    await harness.dispatchSessionStart();
    await harness.runCommand("orchestrator", "status");
    assert.ok(
      harness.notifications.some((n) =>
        n.message.includes("Decision style: Technical decisions, Scope changes"),
      ),
      "a configured category list must render as its categories",
    );
    assert.ok(
      harness.notifications.some((n) => /^Planner extra tools: ctx7$/m.test(n.message)),
      "the effective planner extra tools must be listed as the full line (no `read`)",
    );
  });

  test("status: a configured askStyle of 'none' reads as none", async () => {
    const harness = harnessWithConfig({ askStyle: "none" });
    await harness.dispatchSessionStart();
    await harness.runCommand("orchestrator", "status");
    assert.ok(
      harness.notifications.some((n) => n.message.includes("Decision style: none")),
      "the configured `none` must pass through as-is",
    );
  });

  test("status: an unanswered first ask is distinct from an explicit none", async () => {
    const harness = harnessWithConfig({});
    await plannerFirstPass(harness);

    harness.uiCustomResultQueue.push({ cancelled: true, answers: [] });
    await executeHandoff(harness);

    await harness.runCommand("orchestrator", "status");
    assert.ok(
      harness.notifications.some((n) =>
        n.message.includes("Decision style: not answered (no more asks this session)"),
      ),
      "a cancelled ask must read as `not answered (no more asks this session)`",
    );
    assert.ok(
      !harness.notifications.some((n) => /Decision style: none\b/m.test(n.message)),
      "an unanswered ask must NOT render as a bare `none` (cancel writes no config)",
    );
  });

  test("status runs without throwing in non-TUI (rpc) mode", async () => {
    const harness = harnessWithConfig({});
    await harness.dispatchSessionStart();
    harness.setMode("rpc");
    await harness.runCommand("orchestrator", "status");
    assert.ok(
      harness.notifications.some((n) => n.message.includes("Decision style: not set (asks once)")),
      "status must render the decision-style line without a TUI",
    );
  });
});
