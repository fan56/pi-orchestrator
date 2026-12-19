/**
 * Layer 2 — prompt-cache invariants of the WP-13a wiring (design §5 WP-13a).
 *
 * The static `orchestrator_role` section must stay byte-identical for the
 * whole active session; every dynamic piece rides the tail
 * `<orchestrator-state>` notice appended to the anchor user message, and no
 * message is ever added or removed by the projection. Tool declarations are
 * asserted separately (they legitimately change at the handoff boundary).
 *
 * Everything is observed through the public `MockPiHarness` surface.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { createOrchestratorExtension } from "../../index.ts";
import { PI_DURABLE_SESSION_ID_ENV } from "../../src/runtime/continuation-budget.ts";
import { staticOrchestratorPrompt } from "../../src/core/prompts.ts";
import { createMockPiHarness, type MockPiHarness } from "./harness.ts";
import { rolePromptOf, tailStateOf } from "./tail-state-helpers.ts";

const OWNED_TOOLS = [
  "orchestrator_handoff",
  "git_inspect",
  "todo_write",
  "ask_user_question",
] as const;

const PLAN =
  "# Plan\n## Goal\nKeep the prefix cache warm.\n## Steps\n1. Do the work.\n## Verification\n- Tests pass.";

function setup(): { harness: MockPiHarness } {
  const harness = createMockPiHarness();
  createOrchestratorExtension({ configPath: harness.configPath })(harness.pi);
  return { harness };
}

/** The host-shaped head system message with the full tool declarations. */
function headMessage(): Record<string, unknown> {
  return {
    role: "system",
    content: "base prompt",
    sections: { base: "kept" },
    timestamp: 0,
    toolsAdded: [...OWNED_TOOLS.map((name) => ({ name })), { name: "read" }],
    toolsRemoved: [{ name: "legacy" }],
  };
}

/** A planner/executor request transcript: head + user prompt. */
function promptTranscript(prompt = "build the thing"): Record<string, unknown>[] {
  return [
    headMessage(),
    { role: "user", content: [{ type: "text", text: prompt }], timestamp: 1 },
  ];
}

/** Executor-phase transcript: prompt + handoff call + handoff confirmation. */
function executorTranscript(): Record<string, unknown>[] {
  return [
    ...promptTranscript(),
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "handoff-1", name: "orchestrator_handoff", arguments: { plan: PLAN } },
      ],
      stopReason: "toolUse",
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "handoff-1",
      toolName: "orchestrator_handoff",
      content: [{ type: "text", text: "Handoff accepted." }],
      isError: false,
      timestamp: 3,
    },
  ];
}

function declaredToolNames(messages: readonly unknown[]): string[] {
  const head = messages[0] as { toolsAdded?: unknown[] } | undefined;
  const added = head?.toolsAdded ?? [];
  return added
    .map((item) => (typeof item === "object" && item !== null ? (item as { name?: unknown }).name : undefined))
    .filter((name): name is string => typeof name === "string");
}

function roleSection(messages: readonly unknown[]): string {
  const head = messages[0] as { sections?: Record<string, unknown> } | undefined;
  const value = head?.sections?.orchestrator_role;
  return typeof value === "string" ? value : "";
}

function tailBlockOf(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: unknown; content?: unknown } | undefined;
    if (message?.role !== "user") continue;
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as { type?: unknown; text?: unknown }[]) {
      if (block?.type === "text" && typeof block.text === "string" && block.text.includes("<orchestrator-state")) {
        return block.text;
      }
    }
  }
  return "";
}

async function activate(harness: MockPiHarness): Promise<void> {
  await harness.dispatchSessionStart();
  await harness.runCommand("orchestrator", "on");
  assert.equal(harness.currentModelModel?.provider, "orchestrator");
}

async function handoff(harness: MockPiHarness): Promise<void> {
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
}

test("(1) messages[0] stays byte-identical to staticOrchestratorPrompt() across a whole session", async () => {
  const { harness } = setup();
  try {
    await activate(harness);

    const sections: string[] = [];
    sections.push(roleSection(await harness.emitContextWithSystem(promptTranscript("first request"))));

    await handoff(harness);
    sections.push(roleSection(await harness.emitContextWithSystem(executorTranscript())));

    await harness.dispatchTurnStart();
    await harness.dispatchToolExecutionEnd({
      toolCallId: "bash-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
    });
    sections.push(roleSection(await harness.emitContextWithSystem(executorTranscript())));

    await harness.dispatchMessageEnd({
      role: "assistant",
      content: [{ type: "text", text: "Implemented and verified." }],
      stopReason: "stop",
      timestamp: 20,
    });
    const review = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(review.continue, true);
    sections.push(roleSection(await harness.emitContextWithSystem(promptTranscript("review request"))));

    await harness.dispatchBeforeAgentStart("user", "next turn please");
    sections.push(roleSection(await harness.emitContextWithSystem(promptTranscript("second turn"))));

    for (const section of sections) {
      assert.equal(section, staticOrchestratorPrompt());
    }
  } finally {
    harness.dispose();
  }
});

test("(2) tool declarations change only at the handoff: orchestrator_handoff before, hidden after", async () => {
  const { harness } = setup();
  try {
    await activate(harness);

    const plannerMessages = await harness.emitContextWithSystem(promptTranscript());
    assert.ok(declaredToolNames(plannerMessages).includes("orchestrator_handoff"));

    await handoff(harness);
    const executorMessages = await harness.emitContextWithSystem(executorTranscript());
    assert.equal(declaredToolNames(executorMessages).includes("orchestrator_handoff"), false);
    for (const name of ["git_inspect", "todo_write", "ask_user_question", "read"]) {
      assert.ok(declaredToolNames(executorMessages).includes(name), `${name} stays declared`);
    }
  } finally {
    harness.dispose();
  }
});

test("(3) same-phase steps: messages only grow at the end, tail rides the same message", async () => {
  const { harness } = setup();
  try {
    await activate(harness);
    await handoff(harness);

    const step1 = await harness.emitContextWithSystem(executorTranscript());
    const step2 = await harness.emitContextWithSystem([
      ...executorTranscript(),
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "bash-1", name: "bash", arguments: "{}" }],
        stopReason: "toolUse",
        timestamp: 4,
      },
      {
        role: "toolResult",
        toolCallId: "bash-1",
        toolName: "bash",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 5,
      },
    ]);

    assert.equal(step2.length, step1.length + 2, "the projection only appends the new messages");
    for (let index = 0; index < step1.length; index += 1) {
      assert.equal(
        JSON.stringify(step2[index]),
        JSON.stringify(step1[index]),
        `message ${index} must be byte-identical between same-phase steps`,
      );
    }

    // The tail lives on the SAME message in both steps (the anchor user
    // message), inside the shared prefix — never as a new message.
    const anchor1 = (step1[1] as { content: { type: string; text: string }[] }).content.find(
      (block) => block.type === "text" && block.text.includes("<orchestrator-state"),
    );
    assert.ok(anchor1 !== undefined, "the anchor user message carries the tail in step 1");
    const anchor2 = (step2[1] as { content: { type: string; text: string }[] }).content.find(
      (block) => block.type === "text" && block.text.includes("<orchestrator-state"),
    );
    assert.ok(anchor2 !== undefined, "the SAME anchor user message carries the tail in step 2");
    assert.equal(anchor2.text, anchor1.text, "the tail is phase-stable across same-phase steps");
    assert.match(anchor2.text, /<orchestrator-state role="executor">/);
  } finally {
    harness.dispose();
  }
});

test("(4) inactive session: no role section, no tail, message list untouched", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();

    const raw = [
      headMessage(),
      { role: "user", content: [{ type: "text", text: "plain question" }], timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: 2 },
    ];
    const messages = await harness.emitContextWithSystem(raw);
    assert.equal(messages.length, raw.length, "no message is added or removed");
    const head = messages[0] as { sections?: Record<string, unknown>; toolsAdded?: unknown[] };
    assert.equal(head.sections?.orchestrator_role, undefined, "no role section while inactive");
    assert.equal(tailBlockOf(messages), "", "no tail while inactive");
    assert.equal(await rolePromptOf(harness), "");
    assert.equal(await tailStateOf(harness), "");
  } finally {
    harness.dispose();
  }
});

test("(5) steady-state steps write zero new entries", async () => {
  const { harness } = setup();
  try {
    await activate(harness);
    await handoff(harness);
    const entriesBefore = harness.getBranch().length;

    await harness.emitContextWithSystem(executorTranscript());
    await harness.dispatchTurnStart();
    await harness.emitContextWithSystem(executorTranscript());
    await harness.dispatchToolExecutionEnd({
      toolCallId: "bash-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
    });
    const turn = await harness.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(turn.entries.length, 0, "a steady step below every Guardrail returns no entries");
    await harness.emitContextWithSystem(executorTranscript());

    assert.equal(harness.getBranch().length, entriesBefore, "requests and steady steps persist nothing");
  } finally {
    harness.dispose();
  }
});

test("(6) review requests match byte-for-byte whether the boundary came from turn_end (stable) or settle (durable)", async () => {
  // -- Scenario A: stable host, the Guardrail review enters via turn_end. ----
  const stable = setup();
  try {
    const { harness } = stable;
    await activate(harness);
    await handoff(harness);
    await harness.dispatchAgentStart();
    await harness.dispatchTurnStart(); // stepRole = executor
    // One failed Executor step against toolFailThreshold=2 (default config).
    await harness.dispatchToolExecutionEnd({
      toolCallId: "bash-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "Command exited with code 2" }], structuredContent: { exit_code: 2 } },
      isError: false,
    });
    await harness.dispatchToolExecutionEnd({
      toolCallId: "bash-2",
      toolName: "bash",
      result: { content: [{ type: "text", text: "Command exited with code 2" }], structuredContent: { exit_code: 2 } },
      isError: false,
    });
    const boundary = await harness.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(boundary.continue, true, "turn_end keeps the 0.2.1 { entries, continue: true } return");
    assert.equal(boundary.entries.length, 2);
    assert.equal((boundary.entries[0]?.data as { reason?: string })?.reason, "tool-failures");

    const reviewMessages = await harness.emitContextWithSystem(promptTranscript("review the failures"));
    const stableSection = roleSection(reviewMessages);
    const stableTail = tailBlockOf(reviewMessages);
    assert.equal(stableSection, staticOrchestratorPrompt());
    assert.match(stableTail, /<orchestrator-state role="planner" mode="review">/);
    assert.match(stableTail, /Review round 0\/2/);

    // -- Scenario B: durable host, the same review enters via settle. --------
    process.env[PI_DURABLE_SESSION_ID_ENV] = "prompt-cache-durable";
    const durable = setup();
    try {
      const durableHarness = durable.harness;
      await activate(durableHarness);
      await handoff(durableHarness);
      await durableHarness.dispatchAgentStart();
      await durableHarness.dispatchTurnStart();
      await durableHarness.dispatchMessageEnd({
        role: "assistant",
        content: [{ type: "text", text: "Implemented and verified." }],
        stopReason: "stop",
        timestamp: 20,
      });
      const settle = await durableHarness.dispatchAgentBeforeSettle({ outcome: "completed" });
      assert.equal(settle.continue, true);
      assert.equal((settle.entries[0]?.data as { reason?: string })?.reason, "review");

      const durableMessages = await durableHarness.emitContextWithSystem(promptTranscript("review the work"));
      const durableSection = roleSection(durableMessages);
      const durableTail = tailBlockOf(durableMessages);
      assert.equal(durableSection, staticOrchestratorPrompt());
      // Both entry paths write the same-shaped role entry, and the tail is
      // evaluated from the live state, so the review requests agree byte for
      // byte on the head section AND on the tail notice.
      assert.equal(durableSection, stableSection);
      assert.equal(durableTail, stableTail);
    } finally {
      delete process.env[PI_DURABLE_SESSION_ID_ENV];
      durable.harness.dispose();
    }
  } finally {
    stable.harness.dispose();
  }
});
