/**
 * Layer 2 — WP-14c slash-skill direct run (hooks D, sync-v2 §4.10/§4.11,
 * WP-14c line 453).
 *
 * When the host has already expanded a `/skill:<name>` gesture into a skill
 * block inside the user prompt, the planner's first pass hands the run
 * straight to the Executor through the injected `commitHandoff` callback —
 * never through the handoff tool's execute, so the decision-style first ask
 * does not fire on this path. Entry order is load-bearing: the user-turn
 * transition lands the `user` entry first, then the handoff commit writes
 * the executor entry.
 *
 * Contract (c): the direct path only exists on the `before_agent_start`
 * route. A slash input queued while durable is busy is consumed through the
 * compensation path (`startRunWithoutBeforeAgentStart`) and degenerates to
 * the normal planner flow. The same holds for the just-activated turn, a
 * session that already carries a plan, a missing callback, and raw text that
 * merely starts with `<skill name=` without a host expansion.
 *
 * These tests wire the REAL hooks with a real `SessionRuntime` the test owns
 * (the composition root keeps its runtime private by design), plus the real
 * handoff tool, mirroring the index.ts callback wiring.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { MockModel, MockSessionEntry } from "./harness.ts";
import { createMockPiHarness, type MockPiHarness } from "./harness.ts";
import { isVirtualModel, registerInitialVirtualModel } from "../../src/runtime/virtual-model.ts";
import { registerOrchestratorCommands } from "../../src/runtime/commands.ts";
import { registerOrchestratorHooks } from "../../src/runtime/hooks.ts";
import {
  createSessionRuntime,
  type SessionRuntime,
} from "../../src/runtime/session-runtime.ts";
import { ENTRY_ROLE, MSG_NOTICE } from "../../src/core/types.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";
import { commitHandoff, createHandoffTool, skillRunPlan } from "../../src/tools/handoff.ts";
import { registerLoadTimeTools } from "../../src/tools/registry.ts";

const SKILL_BODY = "---\nname: repo-audit\n---\nAudit the repo end to end.";
const SKILL_TEXT = `<skill name="repo-audit" location="/tmp/skills/repo-audit">\n${SKILL_BODY}\n</skill>`;
const SKILL_TEXT_WITH_MESSAGE = `${SKILL_TEXT}\n\nalso check the docs folder`;
const RAW_SKILL_LITERAL = "<skill name=repo-audit>audit it</skill>";

interface Setup {
  readonly harness: MockPiHarness;
  readonly runtime: SessionRuntime;
}

/**
 * Real hooks + own runtime. `withCommitCallback=false` omits `commitHandoff`
 * to prove the direct path is skipped when the callback is missing.
 * `refuseCommit=true` injects a callback whose commit reports an error, so
 * the refused-commit warning path is observable.
 */
async function setup(withCommitCallback = true, refuseCommit = false): Promise<Setup> {
  const harness = createMockPiHarness();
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
    ...(withCommitCallback
      ? {
          // Mirrors the index.ts injection, including the options passthrough
          // (B-1: the direct path commits with `{ notify: false }`).
          commitHandoff: refuseCommit
            ? async () =>
                ({
                  isError: true,
                  details: { error: "injected refusal" },
                }) as never
            : (ctx, input, options) => commitHandoff(harness.pi, runtime, ctx, input, options),
        }
      : {}),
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
  params: Record<string, unknown> = {
    plan: "# Plan\n## Goal\nShip it.\n## Steps\n1. implement\n## Verification\n- tests green",
  },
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
  return execute("skill-direct-handoff", params, undefined, undefined, harness.getToolContext());
}

function roleEntries(harness: MockPiHarness, reason?: string): MockSessionEntry[] {
  return harness.getBranch().filter(
    (entry) =>
      entry.customType === ENTRY_ROLE &&
      (reason === undefined || (entry.data as { reason?: string } | undefined)?.reason === reason),
  );
}

function entryData(entry: MockSessionEntry | undefined): Record<string, unknown> {
  return (entry?.data ?? {}) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Direct path: expanded skill prompt -> user entry, then executor handoff
// ---------------------------------------------------------------------------

test("an expanded skill prompt commits the executor handoff after the user entry, with a plan that names the skill only", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness);
    // The just-activated turn keeps the normal flow (see the last test);
    // the skill prompt arrives on the NEXT user turn.
    await harness.dispatchBeforeAgentStart("user", "hello");
    // R3 guard driver: a real gesture is observed by the idle `input` event
    // (pre-expansion text) before the host expands it into the prompt. The
    // chain must have settled first, so the input lands as idle input.
    await harness.dispatchAgentSettled();
    await harness.dispatchInput({
      text: "/skill:repo-audit also check the docs folder",
      source: "interactive",
    });
    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT_WITH_MESSAGE);

    const entries = roleEntries(harness);
    const user = entryData(entries.at(-2));
    const handoff = entryData(entries.at(-1));
    assert.equal(user.reason, "user", "the user entry lands FIRST");
    assert.equal(handoff.reason, "handoff", "the executor handoff lands SECOND");
    assert.equal(handoff.role, "executor");
    assert.equal(
      handoff.plan,
      skillRunPlan("repo-audit", "also check the docs folder"),
      "the committed plan is the short skill run plan",
    );
    assert.doesNotMatch(
      String(handoff.plan),
      /Audit the repo end to end/,
      "the skill body must not be embedded into the plan",
    );
    assert.equal(runtime.getState().role, "executor");
  } finally {
    harness.dispose();
  }
});

test("an expanded skill prompt without a trailing user message commits the skill run plan with empty arguments", async () => {
  const { harness } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "hello");
    // R3 guard driver (see the first test): idle gesture, then the expansion.
    await harness.dispatchAgentSettled();
    await harness.dispatchInput({ text: "/skill:repo-audit", source: "interactive" });
    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT);

    const handoff = entryData(roleEntries(harness).at(-1));
    assert.equal(handoff.reason, "handoff");
    assert.equal(handoff.plan, skillRunPlan("repo-audit", ""));
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Guards: plan already set / missing callback / just-activated turn
// ---------------------------------------------------------------------------

test("a session that already carries a plan keeps the normal planner flow", async () => {
  const { harness } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "long task");
    const result = await executeHandoff(harness);
    assert.notEqual(result.isError, true);
    await harness.dispatchTurnStart();
    await harness.dispatchMessageEnd({
      role: "assistant",
      content: [{ type: "text", text: "Implemented and verified." }],
      stopReason: "stop",
      timestamp: 20,
    });
    const review = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(review.continue, true);
    const handoffsBefore = roleEntries(harness, "handoff").length;
    const usersBefore = roleEntries(harness, "user").length;

    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT);

    assert.equal(
      roleEntries(harness, "handoff").length,
      handoffsBefore,
      "no second handoff is committed while a plan is open",
    );
    assert.equal(roleEntries(harness, "user").length, usersBefore + 1, "only the user entry lands");
  } finally {
    harness.dispose();
  }
});

test("a missing commitHandoff callback keeps the normal planner flow", async () => {
  const { harness } = await setup(false);
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "hello");
    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT);

    assert.equal(roleEntries(harness, "handoff").length, 0, "no handoff without the callback");
    assert.equal(roleEntries(harness, "user").length, 2, "both turns keep the user transition");
    const tailEntry = entryData(roleEntries(harness).at(-1));
    assert.equal(tailEntry.reason, "user");
  } finally {
    harness.dispose();
  }
});

test("the just-activated turn does not trigger the direct path", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "hello"); // run starts (isRunning)
    // Defer the off (it lands at the next `before_agent_start`), then defer
    // the re-activation: a second `on` while the run is alive only stages
    // `pendingActivate`, so the turn AFTER the off landing performs the
    // activation (justActivated).
    await harness.runCommand("orchestrator", "off");
    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT); // lands the off
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "off");
    await harness.runCommand("orchestrator", "on"); // deferred: pendingActivate

    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT); // just-activated turn

    const entries = roleEntries(harness);
    assert.equal(entryData(entries.at(-1)).reason, "activate", "only the activate entry lands");
    assert.equal(entryData(entries.at(-2)).reason, "off");
    assert.equal(roleEntries(harness, "handoff").length, 0, "no direct handoff on activation");
    assert.equal(roleEntries(harness, "user").length, 1, "the activation turn skips the user transition");
    assert.equal(runtime.getState().role, "planner");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Contract (c): literal text and the compensation path keep the planner flow
// ---------------------------------------------------------------------------

test("a raw literal starting with <skill name= that the host did not expand keeps the normal planner flow", async () => {
  const { harness } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "hello");
    // Must not throw; the unexpanded literal is treated like any plain text.
    await harness.dispatchBeforeAgentStart("user", RAW_SKILL_LITERAL);
  } finally {
    harness.dispose();
  }
});

test("a skill text consumed through the compensation path (no before_agent_start) keeps the normal planner flow", async () => {
  const { harness } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "hello");
    await harness.dispatchInput({ text: SKILL_TEXT, source: "interactive" });
    await harness.startRunWithoutBeforeAgentStart();

    assert.equal(
      roleEntries(harness, "handoff").length,
      0,
      "contract (c): no direct handoff without before_agent_start",
    );
    assert.equal(roleEntries(harness, "user").length, 1);
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "user");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// B-1 regression: the direct commit must not steer a hidden notice
// ---------------------------------------------------------------------------

test("the slash-direct commit sends no hidden notice (B-1): the steered queue stays empty", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "hello");
    await harness.dispatchAgentSettled();
    await harness.dispatchInput({ text: "/skill:repo-audit", source: "interactive" });
    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT);

    assert.equal(runtime.getState().role, "executor", "the direct commit landed");
    const steered = harness.sentMessages.filter(
      (sent) => sent.message.customType === MSG_NOTICE,
    );
    assert.equal(
      steered.length,
      0,
      "B-1: the run's first request has no assistant/toolResult pair between the prompt and a notice, so the notice would become a second adjacent user message — none may be steered",
    );
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// R3 relevance guard: only a real /skill: gesture triggers the direct path
// ---------------------------------------------------------------------------

test("a matching /skill: gesture observed by the input event drives the direct path", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "hello");
    await harness.dispatchAgentSettled();
    await harness.dispatchInput({
      text: "/skill:repo-audit also check the docs folder",
      source: "interactive",
    });
    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT_WITH_MESSAGE);

    const entries = roleEntries(harness);
    assert.equal(entryData(entries.at(-2)).reason, "user", "the user entry lands first");
    assert.equal(entryData(entries.at(-1)).reason, "handoff", "the direct handoff lands second");
    assert.equal(runtime.getState().role, "executor");
  } finally {
    harness.dispose();
  }
});

test("an expanded skill block without a matching /skill: gesture keeps the normal planner flow", async () => {
  const { harness } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "hello");
    await harness.dispatchAgentSettled();
    // No `input` event: the harness feeds the expanded text directly, so the
    // block cannot have come from a host expansion of a `/skill:` gesture —
    // this is the hand-pasted-text misfire surface (R3).
    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT);

    assert.equal(
      roleEntries(harness, "handoff").length,
      0,
      "no direct handoff without the gesture",
    );
    assert.equal(roleEntries(harness, "user").length, 2, "both turns keep the user transition");
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "user");
  } finally {
    harness.dispose();
  }
});

test("a gesture naming a different skill keeps the normal planner flow", async () => {
  const { harness } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "hello");
    await harness.dispatchAgentSettled();
    await harness.dispatchInput({ text: "/skill:some-other-skill", source: "interactive" });
    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT);

    assert.equal(
      roleEntries(harness, "handoff").length,
      0,
      "the skill name must match the gesture",
    );
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "user");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// C-2: a slash gesture after an interrupted (Stop) run still goes direct
// ---------------------------------------------------------------------------

test("a /skill: gesture after a Stop-interrupted executor run goes direct (C-2)", async () => {
  const { harness, runtime } = await setup();
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "long task");
    const result = await executeHandoff(harness);
    assert.notEqual(result.isError, true);
    await harness.dispatchTurnStart();
    await harness.dispatchMessageEnd({
      role: "assistant",
      content: [{ type: "text", text: "Working on it." }],
      stopReason: "stop",
      timestamp: 20,
    });
    // The Executor is interrupted by a Stop:
    await harness.dispatchAgentSettled(true);

    await harness.dispatchInput({ text: "/skill:repo-audit", source: "interactive" });
    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT);

    assert.equal(
      entryData(roleEntries(harness).at(-1)).reason,
      "handoff",
      "the post-transition planner first pass goes direct instead of degrading to planning",
    );
    assert.equal(runtime.getState().role, "executor");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Gesture lifecycle: the marker is consumed at the before_agent_start entry
// ---------------------------------------------------------------------------

test("a /skill: gesture consumed by the just-activated turn leaves no stale marker", async () => {
  const { harness, runtime } = await setup();
  try {
    // Host-restore shape: the session starts with the virtual model already
    // selected and the session never activated (role stays null), so the
    // first user turn takes the justActivated branch.
    const virtual = harness.findModel("orchestrator", "orchestrator");
    assert.ok(virtual !== undefined);
    (harness as unknown as { currentModel: MockModel }).currentModel = virtual;

    // The gesture arrives as idle input BEFORE the activation turn.
    await harness.dispatchInput({ text: "/skill:repo-audit", source: "interactive" });
    assert.equal(runtime.pendingSlashSkillName, "repo-audit");

    // The just-activated turn consumes the marker at the entry — the
    // justActivated branch returns before the direct branch, so consuming
    // only there would leave the marker staged for a later turn.
    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT);

    assert.equal(
      runtime.pendingSlashSkillName,
      null,
      "the activation turn must consume the slash gesture marker",
    );
    assert.equal(roleEntries(harness, "handoff").length, 0, "no direct handoff on activation");
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "activate");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// C-2 follow-up: a refused direct commit warns once and keeps the planner flow
// ---------------------------------------------------------------------------

test("a refused direct commit warns once and keeps the normal planner flow", async () => {
  const { harness } = await setup(true, true);
  try {
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "hello");
    await harness.dispatchAgentSettled();
    await harness.dispatchInput({ text: "/skill:repo-audit", source: "interactive" });
    await harness.dispatchBeforeAgentStart("user", SKILL_TEXT);

    const warning = harness.notifications.find(
      (notice) =>
        notice.type === "warning" &&
        notice.message.includes("Slash-skill direct run refused") &&
        notice.message.includes("injected refusal"),
    );
    assert.ok(warning !== undefined, "the refused commit must warn once with the refusal reason");
    assert.equal(roleEntries(harness, "handoff").length, 0, "the refused commit writes no handoff entry");
    assert.equal(entryData(roleEntries(harness).at(-1)).reason, "user", "the planner flow keeps the user transition");
  } finally {
    harness.dispose();
  }
});
