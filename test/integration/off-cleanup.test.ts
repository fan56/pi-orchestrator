/**
 * WP-13b — unified off cleanup, decision-layer gating and the "user closed"
 * judgement (sync-v2 §4.9 / §5 WP-13b, review H3 + M8).
 *
 * Covered here:
 *   - H3 regression: a fresh, never-activated session with the virtual model
 *     still auto-activates (`userClosed()` must not misjudge the fold's
 *     initial `reason: "off"` as a user off).
 *   - A user-closed session does not re-activate on the next user message,
 *     while an explicit `/orchestrator on` (pendingActivate) still does.
 *   - `/resume` of an off session is judged closed (handoff refusal message).
 *   - While an off is pending, handoff and every orchestration-owned tool
 *     call are refused.
 *   - The four off landing points all run `resetSessionScopedState()`
 *     (commands immediate off, turn_end, before_agent_start, agent_settled),
 *     observed through a prototype spy; the field-clearing itself is pinned
 *     against a direct SessionRuntime (the harness does not expose the
 *     extension's runtime instance).
 *   - The de-dup maps (`classifiedMessageIds` / `goalAskedMessageIds`)
 *     survive an off: a re-presented prompt is not re-billed, and a
 *     user-closed session bills zero new classify/goal calls.
 *   - Continuation-segment off (isRunning === true, contract (f)) takes the
 *     pendingOff streaming path and lands the same cleanup.
 *   - Role gates: executor cannot call ask_user_question; planner cannot
 *     call orchestrator_task_update.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { createOrchestratorExtension } from "../../index.ts";
import { ENTRY_ROLE } from "../../src/core/types.ts";
import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { startTaskRun } from "../../src/core/task-ledger.ts";
import { createSessionRuntime, SessionRuntime } from "../../src/runtime/session-runtime.ts";
import {
  createMockPiHarness,
  DEFAULT_EXECUTOR_MODEL,
  DEFAULT_PLANNER_MODEL,
  type MockHarnessOptions,
  type MockPiHarness,
  type MockSessionEntry,
} from "./harness.ts";

const PLAN = "# Plan\n## Goal\nClose it out.\n## Steps\n1. Do the work.\n## Verification\n- Done.";

function setup(options: MockHarnessOptions = {}): MockPiHarness {
  const harness = createMockPiHarness(options);
  createOrchestratorExtension({ configPath: harness.configPath })(harness.pi);
  return harness;
}

function validConfig(): OrchestratorConfigFile {
  return {
    version: 1,
    enabled: true,
    workspaceScoped: true,
    planner: {
      provider: DEFAULT_PLANNER_MODEL.provider,
      model: DEFAULT_PLANNER_MODEL.id,
      effort: "high",
    },
    executor: {
      provider: DEFAULT_EXECUTOR_MODEL.provider,
      model: DEFAULT_EXECUTOR_MODEL.id,
      effort: "low",
    },
    executorStepCap: 30,
    toolFailThreshold: 2,
    maxReviewRounds: 2,
    workspaces: {},
  };
}

function patchConfig(harness: MockPiHarness, patch: Partial<OrchestratorConfigFile>): void {
  const current = JSON.parse(readFileSync(harness.configPath, "utf8")) as OrchestratorConfigFile;
  harness.writeConfig({ ...current, ...patch });
}

function roleEntries(harness: MockPiHarness): MockSessionEntry[] {
  return harness.getBranch().filter((entry) => entry.customType === ENTRY_ROLE);
}

function reasonOf(entry: MockSessionEntry | undefined): string | undefined {
  return (entry?.data as { reason?: string } | undefined)?.reason;
}

function roleOf(entry: MockSessionEntry | undefined): string | null | undefined {
  return (entry?.data as { role?: string | null } | undefined)?.role;
}

async function activate(harness: MockPiHarness): Promise<void> {
  await harness.runCommand("orchestrator", "on");
}

interface HandoffToolResult {
  isError?: boolean;
  content?: { text?: string }[];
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
  return execute("off-cleanup-handoff", params, undefined, undefined, harness.getToolContext());
}

/**
 * Count `resetSessionScopedState()` calls across the process-wide prototype:
 * the extension builds its runtime inside the factory closure, so a
 * prototype spy is the only observation point for WHEN the off landings run
 * the unified clear. Tests assert DELTAS around each landing instead of
 * absolutes, so other activity in the same process cannot skew them.
 */
function spyResetSessionScopedState(): { calls: () => number; restore: () => void } {
  const prototype = SessionRuntime.prototype;
  const original = prototype.resetSessionScopedState;
  let count = 0;
  prototype.resetSessionScopedState = function (this: SessionRuntime): void {
    count += 1;
    original.call(this);
  };
  return {
    calls: () => count,
    restore: () => {
      prototype.resetSessionScopedState = original;
    },
  };
}

// ---------------------------------------------------------------------------
// userClosed() judgement (H3) — direct SessionRuntime semantics
// ---------------------------------------------------------------------------

describe("userClosed judgement (H3)", () => {
  test("a fresh or never-activated session is NOT user-closed", () => {
    const fresh = createSessionRuntime();
    assert.equal(fresh.userClosed(), false, "the initial fold state must not read as closed");

    const activated = createSessionRuntime();
    activated.rehydrateFromBranch([
      {
        type: "custom",
        customType: ENTRY_ROLE,
        id: "r1",
        timestamp: 1,
        data: { v: 1, role: "planner", reason: "activate", plan: null, notes: null, reviewRound: 0, prev: null, selection: null },
      },
    ]);
    assert.equal(activated.userClosed(), false);
  });

  test("off after an active role IS user-closed; re-activation clears it", () => {
    const runtime = createSessionRuntime();
    const entry = (id: string, data: Record<string, unknown>) => ({
      type: "custom",
      customType: ENTRY_ROLE,
      id,
      timestamp: 1,
      data: { v: 1, plan: null, notes: null, reviewRound: 0, selection: null, ...data },
    });
    runtime.rehydrateFromBranch([
      entry("r1", { role: "planner", reason: "activate", prev: null }),
      entry("r2", { role: null, reason: "off", prev: "planner" }),
    ]);
    assert.equal(runtime.userClosed(), true);

    runtime.rehydrateFromBranch([entry("r3", { role: "planner", reason: "activate", prev: null })]);
    assert.equal(runtime.userClosed(), false, "an activate entry must clear the closed judgement");
  });

  test("resetSessionScopedState clears every session-scoped field", () => {
    const runtime = createSessionRuntime();
    runtime.taskRun = startTaskRun(
      [
        {
          id: "a",
          title: "Task A",
          instruction: "Do it.",
          verify: "ls",
          dependsOn: [],
          writes: [],
        },
      ],
      ["a"],
      0,
    );
    runtime.decisionStyle = { asked: true, answered: true, categories: ["budget"] };
    runtime.pendingAbortResume = { kind: "executor" };
    runtime.resumePending = true;
    (runtime.scopeViolations as { taskId: string; path: string }[]).push({ taskId: "a", path: "x" });

    runtime.resetSessionScopedState();

    assert.equal(runtime.taskRun, null);
    assert.equal(runtime.decisionStyle, null);
    assert.equal(runtime.pendingAbortResume, null);
    assert.equal(runtime.resumePending, false);
    assert.deepEqual(runtime.scopeViolations, []);
  });
});

// ---------------------------------------------------------------------------
// Activation gating (H3 regression + closed sessions)
// ---------------------------------------------------------------------------

describe("activation gating", () => {
  test("fresh session + virtual model still auto-activates (H3 regression)", async () => {
    // No config file: selecting the virtual model fails its precheck and
    // leaves the session inactive (this is the exact scenario that a broken
    // userClosed() would break — the fold's initial state looks "off").
    const harness = setup({ skipDefaultConfig: true });
    try {
      await harness.dispatchSessionStart();
      const virtual = harness.findModel("orchestrator", "orchestrator");
      assert.ok(virtual !== undefined);
      await harness.pi.setModel(virtual as unknown as Parameters<typeof harness.pi.setModel>[0]);
      assert.equal(roleEntries(harness).length, 0, "the failed precheck must not activate");

      // The user fixes the config; the next user turn must auto-activate.
      harness.writeConfig(validConfig());
      await harness.dispatchBeforeAgentStart("user", "hello there");

      const entries = roleEntries(harness);
      assert.equal(reasonOf(entries.at(-1)), "activate", "a fresh session must auto-activate");
      assert.equal(roleOf(entries.at(-1)), "planner");
    } finally {
      harness.dispose();
    }
  });

  test("a user-closed session does not re-activate on the next user message; /orchestrator on still does", async () => {
    const harness = setup();
    try {
      await harness.dispatchSessionStart();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "work");
      assert.equal(reasonOf(roleEntries(harness).at(-1)), "user");

      // Streaming off with a FAILING physical fallback (every fallback
      // candidate refuses the switch): the virtual model stays selected,
      // which is exactly when a stale auto-activation would silently
      // re-activate.
      harness.setModelResultQueue = [false, false];
      await harness.runCommand("orchestrator", "off");
      const boundary = await harness.dispatchTurnEnd({ outcome: "completed" });
      assert.equal(reasonOf(boundary.entries.at(-1)), "off");
      assert.ok(harness.currentModelModel !== undefined && harness.currentModelModel.provider === "orchestrator");

      const entriesAfterOff = roleEntries(harness).length;
      await harness.dispatchBeforeAgentStart("user", "next message");

      const entries = roleEntries(harness);
      assert.equal(entries.length, entriesAfterOff, "no entry may be written for a closed session");
      assert.equal(reasonOf(entries.at(-1)), "off");
      assert.equal(roleOf(entries.at(-1)), null);

      // Exception: an explicit /orchestrator on (pendingActivate while
      // running) must still activate the closed session.
      await harness.runCommand("orchestrator", "on");
      assert.ok(
        harness.notifications.some((notice) => /after the current step/.test(notice.message)),
      );
      await harness.dispatchAgentSettled();
      await harness.dispatchBeforeAgentStart("user", "after on");

      assert.equal(reasonOf(roleEntries(harness).at(-1)), "activate");
    } finally {
      harness.dispose();
    }
  });

  test("/resume of an off session is judged user-closed (handoff refuses with the closed reason)", async () => {
    const harness = setup();
    try {
      await harness.dispatchSessionStart();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "work");
      await harness.dispatchAgentSettled();
      // Idle immediate off: writes the off entry synchronously.
      await harness.runCommand("orchestrator", "off");
      assert.equal(reasonOf(roleEntries(harness).at(-1)), "off");

      // The host re-runs the extension factory on /resume and rehydrates the
      // branch; session_tree exercises the same full rehydrate path.
      await harness.dispatchSessionTree();

      const result = await executeHandoff(harness);
      assert.equal(result.isError, true);
      assert.match(
        result.content?.[0]?.text ?? "",
        /closed by the user/,
        "the refusal must name the user-closed reason, not the generic inactive one",
      );
    } finally {
      harness.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// pendingOff refusals
// ---------------------------------------------------------------------------

describe("pendingOff refusals", () => {
  test("while an off is pending the handoff is refused and owned tool calls are blocked", async () => {
    const harness = setup();
    try {
      await harness.dispatchSessionStart();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "work");
      await harness.runCommand("orchestrator", "off");
      assert.ok(harness.notifications.some((notice) => /after the current step/.test(notice.message)));

      const handoff = await harness.dispatchToolCall({
        toolCallId: "c1",
        toolName: "orchestrator_handoff",
        input: { plan: PLAN },
      });
      assert.equal(handoff.blocked, true);
      assert.match(handoff.reason, /off is pending/);

      const ask = await harness.dispatchToolCall({
        toolCallId: "c2",
        toolName: "ask_user_question",
        input: { questions: [{ question: "q" }] },
      });
      assert.equal(ask.blocked, true, "owned tools are refused while an off is pending");

      const toolResult = await executeHandoff(harness);
      assert.equal(toolResult.isError, true);
    } finally {
      harness.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// Unified off cleanup (M8)
// ---------------------------------------------------------------------------

describe("unified off cleanup", () => {
  test("the commands.ts immediate off runs resetSessionScopedState", async () => {
    const spy = spyResetSessionScopedState();
    try {
      const harness = setup();
      await harness.dispatchSessionStart();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "work");
      await harness.dispatchAgentSettled();

      const before = spy.calls();
      await harness.runCommand("orchestrator", "off");
      assert.equal(reasonOf(roleEntries(harness).at(-1)), "off");
      assert.equal(spy.calls(), before + 1, "the immediate off must run the unified clear");
      harness.dispose();
    } finally {
      spy.restore();
    }
  });

  test("the turn_end pendingOff landing runs resetSessionScopedState", async () => {
    const spy = spyResetSessionScopedState();
    try {
      const harness = setup();
      await harness.dispatchSessionStart();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "work");
      await harness.runCommand("orchestrator", "off");

      const before = spy.calls();
      const boundary = await harness.dispatchTurnEnd({ outcome: "completed" });
      assert.equal(reasonOf(boundary.entries.at(-1)), "off");
      assert.equal(spy.calls(), before + 1, "the turn_end off landing must run the unified clear");
      harness.dispose();
    } finally {
      spy.restore();
    }
  });

  test("the before_agent_start pendingOff landing runs resetSessionScopedState", async () => {
    const spy = spyResetSessionScopedState();
    try {
      const harness = setup();
      await harness.dispatchSessionStart();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "work");
      await harness.runCommand("orchestrator", "off");
      // A host quirk starts the next run without a settle boundary; the
      // before_agent_start branch must consume the pending off.
      const before = spy.calls();
      await harness.dispatchBeforeAgentStart("user", "next run");

      assert.equal(reasonOf(roleEntries(harness).at(-1)), "off");
      assert.equal(spy.calls(), before + 1, "the before_agent_start off landing must run the unified clear");
      harness.dispose();
    } finally {
      spy.restore();
    }
  });

  test("the agent_settled fallback landing runs resetSessionScopedState", async () => {
    const spy = spyResetSessionScopedState();
    try {
      const harness = setup();
      await harness.dispatchSessionStart();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "work");
      await harness.runCommand("orchestrator", "off");
      // Abort/error may skip turn_end entirely.
      const before = spy.calls();
      await harness.dispatchAgentSettled(true);

      assert.equal(reasonOf(roleEntries(harness).at(-1)), "off");
      assert.equal(spy.calls(), before + 1, "the agent_settled fallback must run the unified clear");
      harness.dispose();
    } finally {
      spy.restore();
    }
  });

  test("continuation-segment off (isRunning === true) takes the pendingOff streaming path and cleans up", async () => {
    const spy = spyResetSessionScopedState();
    try {
      const harness = setup();
      await harness.dispatchSessionStart();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "work");
      const handoff = await executeHandoff(harness);
      assert.notEqual(handoff.isError, true);

      // Executor segment ends into the review continuation (isRunning stays
      // true — contract (f)).
      await harness.dispatchTurnEnd({ outcome: "completed", turnIndex: 0 });
      const review = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
      assert.equal(review.continue, true);
      assert.equal(reasonOf(review.entries[0]), "review");

      await harness.runCommand("orchestrator", "off");
      assert.ok(
        harness.notifications.some((notice) => /after the current step/.test(notice.message)),
        "an off during the continuation segment must take the streaming path",
      );

      const before = spy.calls();
      const boundary = await harness.dispatchTurnEnd({ outcome: "completed", turnIndex: 1 });
      assert.equal(reasonOf(boundary.entries.at(-1)), "off");
      assert.equal(boundary.continue, false);
      assert.equal(spy.calls(), before + 1, "the continuation-segment landing must run the unified clear");
      harness.dispose();
    } finally {
      spy.restore();
    }
  });
});

// ---------------------------------------------------------------------------
// Decision-layer gating + de-dup survival
// ---------------------------------------------------------------------------

describe("decision-layer gating", () => {
  interface ClassifierStub {
    findOfType(...args: unknown[]): unknown;
    classify(...args: unknown[]): Promise<unknown>;
  }

  function injectCountingClassifier(harness: MockPiHarness): { count: () => number } {
    let calls = 0;
    const stub: ClassifierStub = {
      findOfType: () => ({ id: "jev-latest", provider: "typesafe" }) as never,
      classify: async () => {
        calls += 1;
        return {
          api: "typesafe-system-one",
          provider: "typesafe",
          model: "jev-latest",
          answers: { kind: { type: "choice", choice: "request", confidence: 0.9 } },
          stopReason: "stop",
          timestamp: 0,
        } as never;
      },
    };
    harness.injectClassifierForTest(stub);
    return { count: () => calls };
  }

  function decisionConfig(): Partial<OrchestratorConfigFile> {
    return {
      decisionEnabled: true,
      decisionClassify: true,
      decisionGoal: true,
      decisionTimeoutMs: 5000,
    };
  }

  async function settleDecisionCalls(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  test("the de-dup maps survive an off: a re-presented prompt is not re-billed", async () => {
    const harness = setup();
    patchConfig(harness, decisionConfig());
    const counter = injectCountingClassifier(harness);
    try {
      await harness.dispatchSessionStart();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "same prompt text");
      await settleDecisionCalls();
      const billed = counter.count();
      assert.ok(billed > 0, "the first presentation must reach the decision layer");

      // Off while running, then re-activate and re-present the SAME prompt:
      // the surviving de-dup markers must suppress the re-bill.
      await harness.runCommand("orchestrator", "off");
      await harness.dispatchTurnEnd({ outcome: "completed" });
      await harness.dispatchAgentSettled();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "same prompt text");
      await settleDecisionCalls();

      assert.equal(counter.count(), billed, "a re-presented prompt must not be re-billed after an off");
    } finally {
      harness.dispose();
    }
  });

  test("a user-closed session bills zero new classify/goal calls", async () => {
    const harness = setup();
    patchConfig(harness, decisionConfig());
    const counter = injectCountingClassifier(harness);
    try {
      await harness.dispatchSessionStart();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "first turn");
      await settleDecisionCalls();
      const billed = counter.count();
      assert.ok(billed > 0);

      await harness.runCommand("orchestrator", "off");
      await harness.dispatchTurnEnd({ outcome: "completed" });
      await harness.dispatchAgentSettled();

      // The session is now user-closed; a new user turn must not bill the
      // decision layer at all.
      await harness.dispatchBeforeAgentStart("user", "a brand new question");
      await settleDecisionCalls();
      assert.equal(counter.count(), billed, "a user-closed session must make zero new decision calls");
    } finally {
      harness.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// Role gates (M10a)
// ---------------------------------------------------------------------------

describe("tool_call role gates", () => {
  test("executor cannot call ask_user_question; ordinary executor tools pass", async () => {
    const harness = setup();
    try {
      await harness.dispatchSessionStart();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "work");
      const handoff = await executeHandoff(harness);
      assert.notEqual(handoff.isError, true);
      await harness.dispatchTurnStart();

      const ask = await harness.dispatchToolCall({
        toolCallId: "c1",
        toolName: "ask_user_question",
        input: { questions: [{ question: "which port?" }] },
      });
      assert.equal(ask.blocked, true, "the executor never addresses the user directly");
      assert.match(ask.reason, /planner-only/);

      const read = await harness.dispatchToolCall({
        toolCallId: "c2",
        toolName: "read",
        input: { path: "src/index.ts" },
      });
      assert.equal(read.blocked, false, "the role gate must only cover ask_user_question");
    } finally {
      harness.dispose();
    }
  });

  test("planner cannot call orchestrator_task_update", async () => {
    const harness = setup();
    try {
      await harness.dispatchSessionStart();
      await activate(harness);
      await harness.dispatchBeforeAgentStart("user", "work");
      await harness.dispatchTurnStart();

      const update = await harness.dispatchToolCall({
        toolCallId: "c1",
        toolName: "orchestrator_task_update",
        input: { id: "a", status: "running" },
      });
      assert.equal(update.blocked, true, "the task-reporting tool is executor-only");
      assert.match(update.reason, /Planner role/);
    } finally {
      harness.dispose();
    }
  });
});

