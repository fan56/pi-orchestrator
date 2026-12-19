/**
 * Layer 2 — WP-14a configured planner extra tools (design §5 WP-14a
 * behavior 4, §4.4).
 *
 * `effectivePlannerExtraTools(config.plannerExtraTools)` is recomputed on
 * EVERY request/tool call from the live config: non-empty extras render the
 * persistent `Extra allowed tools (configured): …` line in the planner tail
 * (phase-stable, no one-shot fingerprint), and `plannerDenialReason` receives
 * them so a configured name bypasses the allowlist. Built-in names listed in
 * the config are filtered — they are allowed anyway and must not appear
 * twice. The static system section stays byte-identical.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { isVirtualModel, registerInitialVirtualModel } from "../../src/runtime/virtual-model.ts";
import { registerOrchestratorCommands } from "../../src/runtime/commands.ts";
import { registerOrchestratorHooks } from "../../src/runtime/hooks.ts";
import {
  createSessionRuntime,
  type SessionRuntime,
} from "../../src/runtime/session-runtime.ts";
import { staticOrchestratorPrompt } from "../../src/core/prompts.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";
import { createHandoffTool } from "../../src/tools/handoff.ts";
import { registerLoadTimeTools } from "../../src/tools/registry.ts";
import { createMockPiHarness, type MockPiHarness } from "./harness.ts";
import { rolePromptOf, tailStateOf } from "./tail-state-helpers.ts";

const PLAN = "# Plan\n## Goal\nShip it.\n## Steps\n1. implement\n## Verification\n- tests green";

const ASSISTANT_REPLY = {
  role: "assistant",
  content: [{ type: "text", text: "Implemented and verified." }],
  stopReason: "stop",
  timestamp: 20,
};

interface SetupOptions {
  readonly plannerExtraTools?: readonly string[];
}

interface Setup {
  readonly harness: MockPiHarness;
  readonly runtime: SessionRuntime;
}

/** Real hooks + own runtime (run-tracking precedent), optional extra tools. */
async function setup(options: SetupOptions = {}): Promise<Setup> {
  const harness = createMockPiHarness();
  if (options.plannerExtraTools !== undefined) {
    const base = JSON.parse(harness.readConfigForTest()) as OrchestratorConfigFile;
    harness.writeConfig({ ...base, plannerExtraTools: [...options.plannerExtraTools] });
  }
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
  return execute("extra-tools-handoff", params, undefined, undefined, harness.getToolContext());
}

/** Drive planner first-pass -> Executor -> planner review (settle boundary). */
async function driveToReview(harness: MockPiHarness): Promise<void> {
  await activate(harness);
  await harness.dispatchBeforeAgentStart("user", "long task");
  const result = await executeHandoff(harness);
  assert.notEqual(result.isError, true);
  await harness.dispatchTurnStart();
  await harness.dispatchMessageEnd(ASSISTANT_REPLY);
  const review = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
  assert.equal(review.continue, true);
}

const EXTRA_LINE = "Extra allowed tools (configured): ctx7.";

test("the extra line rides every planner request while the system section stays byte-identical", async () => {
  const { harness } = await setup({ plannerExtraTools: ["ctx7", "read"] });
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "build the thing");

    // First pass: the line is present, built-ins are not duplicated.
    assert.equal(await rolePromptOf(harness), staticOrchestratorPrompt());
    const firstPass = await tailStateOf(harness);
    assert.ok(firstPass.includes(EXTRA_LINE), "the first-pass tail carries the extra line");
    assert.ok(
      !/Extra allowed tools \(configured\): .*read/.test(firstPass),
      "a built-in name is filtered out of the extra line",
    );

    // Review pass: recomputed per request, still present.
    await driveToReview(harness);
    const review = await tailStateOf(harness);
    assert.match(review, /<orchestrator-state role="planner" mode="review">/);
    assert.ok(review.includes(EXTRA_LINE), "the review tail carries the extra line");

    // A second request in the SAME phase: phase-stable byte-for-byte.
    const reviewAgain = await tailStateOf(harness);
    assert.equal(reviewAgain, review);
  } finally {
    harness.dispose();
  }
});

test("configured extras bypass the planner allowlist; foreign tools stay denied", async () => {
  const { harness } = await setup({ plannerExtraTools: ["ctx7", "read"] });
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "build the thing");

    const extra = await harness.dispatchToolCall({
      toolCallId: "ctx7-1",
      toolName: "ctx7",
      input: { query: "docs" },
    });
    assert.equal(extra.blocked, false, "a configured extra tool bypasses the allowlist");

    const foreign = await harness.dispatchToolCall({
      toolCallId: "bash-1",
      toolName: "bash",
      input: { command: "ls" },
    });
    assert.equal(foreign.blocked, true, "a non-configured tool stays denied");
    assert.match(foreign.reason, /does not run the work/);

    const builtin = await harness.dispatchToolCall({
      toolCallId: "read-1",
      toolName: "read",
      input: { path: "README.md" },
    });
    assert.equal(builtin.blocked, false, "a built-in name stays allowed");
  } finally {
    harness.dispose();
  }
});

test("without configured extras the tail carries no extra line", async () => {
  const { harness } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "build the thing");

    const tail = await tailStateOf(harness);
    assert.ok(!tail.includes("Extra allowed tools"), "no extra line without configuration");

    const foreign = await harness.dispatchToolCall({
      toolCallId: "ctx7-1",
      toolName: "ctx7",
      input: {},
    });
    assert.equal(foreign.blocked, true, "an unconfigured name stays denied");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Phase-persistent decision hint slots (review B-2, design §4.2)
// ---------------------------------------------------------------------------

test("decision hint slots persist within their phase: consecutive requests render byte-identical tails and the slots stay parked", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "plan the thing");

    // Planner first pass: park both decision slots, as if the async
    // classify/goal calls had resolved after the phase's first request.
    runtime.decisionClassifyNotice = "Decision layer classified this message: choice.";
    runtime.decisionGoalHint = "Decision layer goal check: matches the session goal.";

    const first = await tailStateOf(harness);
    assert.ok(first.includes("Decision layer classified this message"));
    assert.ok(first.includes("Decision layer goal check"));
    // B-2: the same-phase follow-up request renders the SAME bytes — reading
    // the slots must not clear them (the one-shot consume was the rejected
    // alternative).
    const second = await tailStateOf(harness);
    assert.equal(second, first, "two same-phase tails must be byte-identical");
    assert.equal(runtime.decisionClassifyNotice, "Decision layer classified this message: choice.");
    assert.equal(runtime.decisionGoalHint, "Decision layer goal check: matches the session goal.");

    // Review phase: the parked review hint persists across review requests
    // until the next prefetchReviewHint cycle resets it.
    await driveToReview(harness);
    runtime.decisionReviewHint = "Decision layer reviewed the executor's report: send back.";
    const reviewFirst = await tailStateOf(harness);
    assert.ok(reviewFirst.includes("Decision layer reviewed the executor's report"));
    assert.equal(await tailStateOf(harness), reviewFirst, "two same-phase review tails must be byte-identical");
    assert.equal(
      runtime.decisionReviewHint,
      "Decision layer reviewed the executor's report: send back.",
    );
  } finally {
    harness.dispose();
  }
});
