/**
 * Layer 2 — `stepRole` Guardrail isolation, nested/inactive tool gates,
 * failure/step thresholds and activation preconditions (architecture §4.2 /
 * §4.3 / §5.4, WP-08b).
 *
 * Every test owns one harness and disposes it in `finally`.
 *
 * NOTE: `MockPiHarness.dispatchToolCall()` reads `result.blocked`, while the
 * public Pi `ToolCallEventResult` field (and this extension) is `result.block`.
 * The harness therefore always reports `blocked: false`. Rather than change the
 * harness (out of scope for WP-15b), these tests capture the real handler
 * result through a `pi.on` wrapper installed before the extension factory runs.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createOrchestratorExtension } from "../../index.ts";
import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { ENTRY_ROLE, MSG_NOTICE } from "../../src/core/types.ts";
import { tailStateOf } from "./tail-state-helpers.ts";
import { createMockPiHarness, type MockSessionEntry, type MockPiHarness } from "./harness.ts";

const PLAN = "# Plan\n## Goal\nDeliver the Layer 2 suite.\n## Steps\n1. Wire the Guardrails.\n## Verification\n- Green integration tests.";

interface BlockResult {
  readonly block?: boolean;
  readonly reason?: string;
}

interface SetupResult {
  readonly harness: MockPiHarness;
  /** Actual results returned by the `tool_call` handler, in dispatch order. */
  readonly toolCallResults: BlockResult[];
}

function setup(): SetupResult {
  const harness = createMockPiHarness();
  const toolCallResults: BlockResult[] = [];
  const originalOn = harness.pi.on;
  const api = harness.pi as unknown as {
    on: (event: string, handler: (...args: unknown[]) => unknown) => () => void;
  };
  api.on = (event, handler): (() => void) => {
    const wrapped = async (...args: unknown[]): Promise<unknown> => {
      const result = await handler(...args);
      if (event === "tool_call") {
        toolCallResults.push(
          typeof result === "object" && result !== null && !Array.isArray(result)
            ? (result as BlockResult)
            : {},
        );
      }
      return result;
    };
    return (originalOn as (name: string, value: (...args: unknown[]) => unknown) => () => void)(
      event,
      event === "tool_call" ? wrapped : handler,
    );
  };
  createOrchestratorExtension({ configPath: harness.configPath })(harness.pi);
  return { harness, toolCallResults };
}

function lastBlock(results: readonly BlockResult[]): BlockResult {
  const result = results.at(-1);
  assert.ok(result !== undefined, "tool_call handler must have produced a result");
  return result;
}

function patchConfig(harness: MockPiHarness, patch: Partial<OrchestratorConfigFile>): void {
  const current = JSON.parse(readFileSync(harness.configPath, "utf8")) as OrchestratorConfigFile;
  harness.writeConfig({ ...current, ...patch });
}

function roleData(
  reason: string,
  role: "planner" | "executor" | null,
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: 1,
    role,
    reason,
    plan: null,
    notes: null,
    reviewRound: 0,
    prev: null,
    selection: null,
    ...patch,
  };
}

async function activate(harness: MockPiHarness): Promise<void> {
  await harness.runCommand("orchestrator", "on");
  assert.equal(harness.currentModelModel?.provider, "orchestrator");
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

// ---------------------------------------------------------------------------
// P0-3: same-step [handoff, write] with pre-existing Review Round 1 history
// ---------------------------------------------------------------------------

test("same-step handoff resets counters; denied write stays Planner and cannot trip the Executor Guardrail", async () => {
  const { harness, toolCallResults } = setup();
  try {
    patchConfig(harness, { toolFailThreshold: 1 });
    const plan = "# Plan R2\n## Steps\n1. Finish the work.\n## Verification\n- Done.";

    harness.appendCustomEntry(ENTRY_ROLE, roleData("activate", "planner"));
    harness.appendCustomEntry(
      ENTRY_ROLE,
      roleData("handoff", "executor", { plan, reviewRound: 0, prev: "planner" }),
    );
    // Four Executor steps: two successes then two failures => reviewRound 1
    // starts with executorSteps=4 and consecutiveFailures=2.
    for (let index = 0; index < 4; index += 1) {
      const id = `seed-bash-${index}`;
      harness.appendAssistantMessage({
        role: "assistant",
        content: [{ type: "toolCall", id, name: "bash", arguments: "{}" }],
        stopReason: "stop",
        timestamp: 1_000 + index,
      });
      harness.appendToolResultMessage({
        toolCallId: id,
        toolName: "bash",
        content: [{ type: "text", text: index >= 2 ? "Command exited with code 2" : "ok" }],
        isError: false,
        structuredContent: { exit_code: index >= 2 ? 2 : 0 },
      });
    }
    harness.appendCustomEntry(
      ENTRY_ROLE,
      roleData("review", "planner", { plan, reviewRound: 1, prev: "executor" }),
    );

    await harness.dispatchSessionStart();
    await harness.dispatchTurnStart(); // stepRole = planner

    await harness.dispatchToolCall({
      toolCallId: "handoff-1",
      toolName: "orchestrator_handoff",
      input: { plan },
    });
    assert.equal(lastBlock(toolCallResults).block, undefined, "Planner may hand off");
    await handoff(harness, plan);

    // The handoff just changed state.role to executor, but stepRole is still
    // planner for this whole step.
    await harness.dispatchToolCall({
      toolCallId: "write-1",
      toolName: "write",
      input: { file_path: "/tmp/forbidden.ts", content: "bad" },
    });
    const denied = lastBlock(toolCallResults);
    assert.equal(denied.block, true);
    assert.ok((denied.reason ?? "").length > 0);

    const roles = roleEntries(harness);
    assert.equal(roles.at(-1)?.customType, ENTRY_ROLE);
    assert.equal((roles.at(-1)?.data as { role?: string })?.role, "executor");

    // A denied write in the same batch must not pollute Executor failures.
    await harness.dispatchToolExecutionEnd({
      toolCallId: "write-1",
      toolName: "write",
      result: { content: [{ type: "text", text: "denied" }] },
      isError: true,
    });
    const plannerTurn = await harness.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(plannerTurn.entries.length, 0, "stepRole=planner must not evaluate Executor Guardrails");
    assert.equal(plannerTurn.continue, false);

    // Status confirms handoff forced executorSteps back to zero even though
    // the previous Executor phase had four steps.
    await harness.runCommand("orchestrator", "status");
    const statusText = harness.notifications.at(-1)?.message ?? "";
    assert.ok(statusText.includes("Steps: executor 0,"), statusText);

    await harness.dispatchTurnStart(); // stepRole = executor
    await harness.dispatchToolCall({
      toolCallId: "write-2",
      toolName: "write",
      input: { file_path: "/tmp/allowed.ts", content: "ok" },
    });
    assert.equal(lastBlock(toolCallResults).block, undefined, "Executor is allowed to write after turn_start");

    // threshold=1: if the denied same-batch write had been counted, this very
    // turn_end would have produced a tool-failures handback.
    const cleanTurn = await harness.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(cleanTurn.entries.length, 0, "consecutiveFailures must still be zero");

    // A genuine Executor failure still trips the Guardrail.
    await harness.dispatchToolExecutionEnd({
      toolCallId: "real-fail",
      toolName: "bash",
      result: { content: [{ type: "text", text: "Command exited with code 2" }], structuredContent: { exit_code: 2 } },
      isError: false,
    });
    const failingTurn = await harness.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(failingTurn.entries.length, 2);
    assert.equal((failingTurn.entries[0]?.data as { reason?: string })?.reason, "tool-failures");
    assert.equal(failingTurn.continue, true);

    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Nested and inactive gates
// ---------------------------------------------------------------------------

test("nested tool calls with parentToolCallId are blocked by the Planner allowlist", async () => {
  const { harness, toolCallResults } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await harness.dispatchTurnStart();

    await harness.dispatchToolCall({
      toolCallId: "nested-bash",
      parentToolCallId: "parent-1",
      toolName: "bash",
      input: { command: "npm run build" },
    });
    const first = lastBlock(toolCallResults);
    await harness.dispatchToolCall({
      toolCallId: "nested-write",
      parentToolCallId: "parent-1",
      toolName: "write",
      input: { file_path: "/tmp/x", content: "x" },
    });
    const second = lastBlock(toolCallResults);
    assert.equal(first.block, true);
    assert.equal(second.block, true);
    assert.ok((first.reason ?? "").length > 0 && (second.reason ?? "").length > 0);

    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

test("inactive phase blocks hallucinated self-owned tools but not foreign tools", async () => {
  const { harness, toolCallResults } = setup();
  try {
    await harness.dispatchSessionStart();

    await harness.dispatchToolCall({
      toolCallId: "hallucination-1",
      toolName: "orchestrator_handoff",
      input: { plan: PLAN },
    });
    const blocked = lastBlock(toolCallResults);
    assert.equal(blocked.block, true);
    assert.match(blocked.reason ?? "", /only available while Orchestration is active/i);

    await harness.dispatchToolCall({
      toolCallId: "foreign-1",
      toolName: "read",
      input: { path: "/tmp/x" },
    });
    assert.equal(lastBlock(toolCallResults).block, undefined);
    assert.equal(toolCallResults.filter((result) => result.block === true).length, 1);
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

test("Executor is forbidden from calling orchestrator_handoff", async () => {
  const { harness, toolCallResults } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchTurnStart();

    await harness.dispatchToolCall({
      toolCallId: "exec-handoff",
      toolName: "orchestrator_handoff",
      input: { plan: PLAN },
    });
    const denied = lastBlock(toolCallResults);
    assert.equal(denied.block, true);
    assert.match(denied.reason ?? "", /Planner/i);
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Failure / step Guardrails
// ---------------------------------------------------------------------------

test("bash nonzero exit code reaches toolFailThreshold and returns a hidden notice with continue", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchTurnStart();

    for (let index = 0; index < 2; index += 1) {
      await harness.dispatchToolExecutionStart({
        toolCallId: `fail-${index}`,
        toolName: "bash",
        args: { command: "false" },
      });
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
    assert.equal(boundary.continue, true);
    assert.equal(boundary.entries.length, 2);
    assert.equal((boundary.entries[0]?.data as { reason?: string })?.reason, "tool-failures");
    assert.equal((boundary.entries[0]?.data as { role?: string })?.role, "planner");
    assert.equal(boundary.entries[1]?.customType, MSG_NOTICE);
    assert.equal(boundary.entries[1]?.display, false);
    const details = boundary.entries[1]?.details as { kind?: string; failures?: number } | undefined;
    assert.equal(details?.kind, "tool-failures");
    assert.equal(details?.failures, 2);

    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

test("Command aborted is exempt from consecutiveFailures", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchTurnStart();

    // P1-6/P1-8: a real host interruption reports `isError: true` together
    // with the anchored `Command aborted` text. `isExecutorFailure()` exempts
    // it before it ever looks at `isError`, both live and in the full fold.
    for (let index = 0; index < 3; index += 1) {
      await harness.dispatchToolExecutionEnd({
        toolCallId: `aborted-${index}`,
        toolName: "bash",
        result: { content: [{ type: "text", text: "Command aborted" }] },
        isError: true,
      });
    }

    const boundary = await harness.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(
      boundary.entries.length,
      0,
      "cancelled/aborted tools must never count toward toolFailThreshold",
    );
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

test("executorStepCap returns control to Planner with a progress notice", async () => {
  const { harness } = setup();
  try {
    patchConfig(harness, { executorStepCap: 5 });
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchTurnStart();

    for (let index = 0; index < 5; index += 1) {
      await harness.dispatchMessageEnd({
        role: "assistant",
        content: [{ type: "text", text: `executor step ${index}` }],
        stopReason: "stop",
        timestamp: 2_000 + index,
      });
    }

    const boundary = await harness.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(boundary.continue, true);
    assert.equal(boundary.entries.length, 2);
    assert.equal((boundary.entries[0]?.data as { reason?: string })?.reason, "progress");
    assert.equal(boundary.entries[1]?.customType, MSG_NOTICE);
    assert.equal(boundary.entries[1]?.display, false);
    const details = boundary.entries[1]?.details as { kind?: string; steps?: number } | undefined;
    assert.equal(details?.kind, "progress");
    assert.equal(details?.steps, 5);

    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// N2(b): a stale review hint must not reach the next plan's Guardrail review
// ---------------------------------------------------------------------------

const PLAN_B =
  "# Plan B\n## Goal\nSecond, unrelated work.\n## Steps\n1. Do the other work.\n## Verification\n- Green.";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A classify/goal/review answer set shaped like pi-ai's classify() output. */
function decisionAnswer(answers: Record<string, unknown>): unknown {
  return {
    api: "typesafe-system-one",
    provider: "typesafe",
    model: "jev-latest",
    answers,
    stopReason: "stop",
    timestamp: 0,
  };
}

test("a stale review hint from the previous plan never reaches the next plan's Guardrail review (non-durable turn_end)", async () => {
  const { harness } = setup();
  // Pin the decision telemetry home to a temp dir for this test only (the
  // log resolves its home lazily, once per process).
  const decisionHome = mkdtempSync(join(tmpdir(), "pi-orch-guard-decision-"));
  const previousDecisionHome = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = decisionHome;
  try {
    patchConfig(harness, {
      toolFailThreshold: 1,
      decisionEnabled: true,
      decisionReview: true,
      decisionTimeoutMs: 5000,
    });
    harness.injectClassifierForTest({
      findOfType: () => ({ id: "jev-latest", provider: "typesafe" }) as never,
      classify: async () =>
        decisionAnswer({ verdict: { type: "choice", choice: "send_back", confidence: 0.8 } }),
    });

    await harness.dispatchSessionStart();
    await activate(harness);

    // Plan A: a full round whose settle-path review parks a hint in the slot.
    await harness.dispatchBeforeAgentStart("user", "first plan please");
    await harness.dispatchAgentStart();
    await harness.dispatchTurnStart();
    await handoff(harness);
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
    await sleep(120);
    const planATail = await tailStateOf(harness);
    assert.ok(
      planATail.includes("Decision layer reviewed the executor's report"),
      "sanity: plan A's review hint is parked in the review tail",
    );

    // Plan A ends; the next user turn opens plan B.
    await harness.dispatchBeforeAgentStart("user", "second, unrelated plan");
    await harness.dispatchAgentStart();
    await harness.dispatchTurnStart();
    await handoff(harness, PLAN_B);
    await harness.dispatchTurnEnd({ outcome: "completed", turnIndex: 1 });
    await harness.dispatchAgentStart();
    await harness.dispatchTurnStart();
    // One executor failure trips toolFailThreshold=1 at turn_end: the
    // non-durable Guardrail handback opens the review phase WITHOUT the
    // settle path's prefetchReviewHint cycle.
    await harness.dispatchToolExecutionEnd({
      toolCallId: "fail-b-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "boom" }] },
      isError: true,
    });
    const handback = await harness.dispatchTurnEnd({ outcome: "completed", turnIndex: 1 });
    assert.equal((handback.entries[0]?.data as { reason?: string } | undefined)?.reason, "tool-failures");
    assert.equal(handback.continue, true);

    const planBTail = await tailStateOf(harness);
    assert.equal(
      planBTail.includes("Decision layer reviewed the executor's report"),
      false,
      "plan A's review hint must not leak into plan B's guardrail review tail",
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

// ---------------------------------------------------------------------------
// Activation precondition (--tools / --exclude-tools / --no-tools)
// ---------------------------------------------------------------------------

test("missing orchestrator_handoff in getActiveTools() refuses activation with a warning", async () => {
  const { harness } = setup();
  try {
    harness.activeToolsFilter = (names) => names.filter((name) => name !== "orchestrator_handoff");
    await harness.dispatchSessionStart();

    await harness.runCommand("orchestrator", "on");

    const warning = harness.notifications.find(
      (notice) => notice.type === "warning" && notice.message.includes("orchestrator_handoff"),
    );
    assert.ok(warning !== undefined, "a CLI-tool-filter warning must be emitted");
    assert.match(warning.message, /--tools|--exclude-tools|--no-tools/);
    assert.equal(roleEntries(harness).length, 0, "no dirty activate entry may be written");
    assert.notEqual(harness.currentModelModel?.provider, "orchestrator");
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});
