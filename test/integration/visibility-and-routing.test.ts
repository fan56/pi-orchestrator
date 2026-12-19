/**
 * Layer 2 — request-level tool visibility, role routing and registration
 * invariants (architecture §5.1 / §8, ADR-0004).
 *
 * Everything is observed through the public `MockPiHarness` surface; no source
 * module is modified. Every test disposes its harness in `finally` so temp
 * config files and timers never leak into `~/.pi/agent/` or the test process.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { createOrchestratorExtension } from "../../index.ts";
import { staticOrchestratorPrompt } from "../../src/core/prompts.ts";
import { ENTRY_ROLE, MSG_NOTICE } from "../../src/core/types.ts";
import {
  createMockPiHarness,
  DEFAULT_EXECUTOR_MODEL,
  DEFAULT_PLANNER_MODEL,
  type MockHarnessOptions,
  type MockPiHarness,
} from "./harness.ts";

const OWNED_TOOLS = [
  "orchestrator_handoff",
  "git_inspect",
  "todo_write",
  "ask_user_question",
] as const;

const PLAN = "# Plan\n## Goal\nShip the Layer 2 suite.\n## Steps\n1. Verify routing.\n## Verification\n- Tests pass.";

type RouteFn = (request: unknown, ctx: unknown) => {
  readonly model: { readonly provider: string; readonly id: string };
  readonly thinkingLevel: unknown;
  readonly state: unknown;
};

interface SetupResult {
  readonly harness: MockPiHarness;
  /** The exact `route()` bound into the registered virtual model. */
  readonly route: () => RouteFn;
}

function setup(options: MockHarnessOptions = {}): SetupResult {
  const harness = createMockPiHarness(options);
  const originalRegister = harness.pi.registerVirtualModel;
  let capturedRoute: RouteFn | undefined;

  // The harness intentionally stores only model metadata; capture the route
  // callback at registration time so the test exercises the very function the
  // extension handed to Pi.
  const api = harness.pi as unknown as {
    registerVirtualModel: (definition: unknown) => void;
  };
  api.registerVirtualModel = (definition: unknown): void => {
    const candidate = definition as { route?: unknown };
    if (typeof candidate.route === "function") capturedRoute = candidate.route as RouteFn;
    (originalRegister as (value: unknown) => void)(definition);
  };

  createOrchestratorExtension({ configPath: harness.configPath })(harness.pi);
  return {
    harness,
    route: () => {
      assert.ok(capturedRoute !== undefined, "virtual model route must be registered");
      return capturedRoute;
    },
  };
}

function requestMessages(): Record<string, unknown>[] {
  return [
    {
      role: "system",
      content: "base prompt",
      sections: { base: "kept" },
      timestamp: 0,
      toolsAdded: [...OWNED_TOOLS.map((name) => ({ name })), { name: "read" }],
      toolsRemoved: [{ name: "legacy" }],
    },
    { role: "user", content: "question", timestamp: 1 },
    { role: "system", content: "", timestamp: 2, toolsAdded: [{ name: "git_inspect" }] },
    { role: "assistant", content: [], timestamp: 3 },
  ];
}

function declaredToolNames(messages: readonly unknown[], index: number): string[] {
  const message = messages[index] as { toolsAdded?: unknown[] } | undefined;
  const added = message?.toolsAdded ?? [];
  return added.map((item) => {
    if (typeof item === "string") return item;
    const record = item as { name?: unknown } | null;
    return typeof record?.name === "string" ? record.name : "";
  }).filter((name) => name !== "");
}

function roleSection(messages: readonly unknown[]): string | undefined {
  const head = messages[0] as { sections?: Record<string, unknown> } | undefined;
  const value = head?.sections?.orchestrator_role;
  return typeof value === "string" ? value : undefined;
}

/** WP-13a: the tail `<orchestrator-state>` block on the anchor user message ("" when absent). */
function tailOf(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: unknown; content?: unknown } | undefined;
    if (message?.role !== "user") continue;
    if (typeof message.content === "string" && message.content.includes("<orchestrator-state")) {
      return message.content;
    }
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
  await harness.runCommand("orchestrator", "on");
  assert.equal(harness.currentModelModel?.provider, "orchestrator");
}

async function handoff(harness: MockPiHarness): Promise<void> {
  const tool = harness.getRegisteredTool("orchestrator_handoff");
  assert.ok(tool !== undefined, "orchestrator_handoff must be registered at load time");
  const execute = tool.definition.execute as (
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ isError?: boolean }>;
  const result = await execute("handoff-1", { plan: PLAN }, undefined, undefined, harness.getToolContext());
  assert.notEqual(result.isError, true, "handoff must succeed in the Planner phase");
}

function assertInactiveTail(messages: readonly unknown[]): void {
  assert.equal(messages.length, 3, "index > 0 empty system shell must be pruned");
  assert.deepEqual(
    messages.map((message) => (message as { role: string }).role),
    ["system", "user", "assistant"],
    "messages[0] must be preserved",
  );
}

// ---------------------------------------------------------------------------
// Non-active phase
// ---------------------------------------------------------------------------

test("inactive: all four self-registered tools vanish, mid system shell pruned, messages[0] kept", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();

    const messages = await harness.emitContextWithSystem(requestMessages());
    assertInactiveTail(messages);

    const names = declaredToolNames(messages, 0);
    for (const name of OWNED_TOOLS) {
      assert.equal(names.includes(name), false, `${name} must be hidden while inactive`);
    }
    assert.ok(names.includes("read"), "foreign tools are untouched");
    assert.deepEqual(names, ["read"]);
    assert.equal(roleSection(messages), undefined, "no role prompt while inactive");

    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Planner / Executor / Review visibility
// ---------------------------------------------------------------------------

test("Planner: all four tools visible and orchestrator_role section injected into messages[0]", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);

    const messages = await harness.emitContextWithSystem(requestMessages());
    assert.deepEqual(
      declaredToolNames(messages, 0),
      [...OWNED_TOOLS.map((name) => ({ name })), { name: "read" }].map((item) => item.name),
    );
    const section = roleSection(messages);
    assert.equal(section, staticOrchestratorPrompt(), "the system section is the static prompt");
    assert.ok(tailOf(messages).includes('<orchestrator-state role="planner"'), "the planner role rides the tail");

    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

test("Executor: only orchestrator_handoff disappears from toolsAdded", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);

    const messages = await harness.emitContextWithSystem(requestMessages());
    const names = declaredToolNames(messages, 0);
    assert.equal(names.includes("orchestrator_handoff"), false);
    for (const name of ["git_inspect", "todo_write", "ask_user_question", "read"]) {
      assert.ok(names.includes(name), `${name} must stay visible to the Executor`);
    }
    const section = roleSection(messages);
    assert.equal(section, staticOrchestratorPrompt(), "the system section is the static prompt");
    assert.ok(tailOf(messages).includes('<orchestrator-state role="executor"'), "the executor role rides the tail");

    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

test("Review after agent_before_settle: orchestrator_handoff reappears on the first step", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchTurnStart();

    const boundary = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(boundary.valid, true);
    assert.equal(boundary.continue, true);
    assert.equal(boundary.entries.length, 2);
    assert.equal(boundary.entries[0]?.data && (boundary.entries[0].data as { reason?: string }).reason, "review");
    assert.equal(boundary.entries[1]?.customType, MSG_NOTICE);
    assert.equal(boundary.entries[1]?.display, false);

    // The very next step must see the Planner declaration again (no
    // prepareLoadout blind spot on agent.continue()).
    await harness.dispatchTurnStart();
    const messages = await harness.emitContextWithSystem(requestMessages());
    assert.ok(declaredToolNames(messages, 0).includes("orchestrator_handoff"));
    const section = roleSection(messages);
    assert.equal(section, staticOrchestratorPrompt(), "the system section is the static prompt");
    assert.ok(tailOf(messages).includes('<orchestrator-state role="planner"'), "the planner role rides the tail");

    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Physical model routing
// ---------------------------------------------------------------------------

test("route(): direct requests pin Planner; normal requests use Executor while active, state is undefined", async () => {
  const { harness, route } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);

    const ctx = harness.getContext();
    const direct = route()({ reason: "direct", thinkingLevel: "low" }, ctx);
    assert.equal(direct.model.provider, DEFAULT_PLANNER_MODEL.provider);
    assert.equal(direct.model.id, DEFAULT_PLANNER_MODEL.id);
    assert.equal(direct.state, undefined);

    const normal = route()({ reason: "prompt", thinkingLevel: "low" }, ctx);
    assert.equal(normal.model.provider, DEFAULT_EXECUTOR_MODEL.provider);
    assert.equal(normal.model.id, DEFAULT_EXECUTOR_MODEL.id);
    assert.equal(normal.state, undefined);
    assert.equal(normal.thinkingLevel, "low", "configured executor effort wins");

    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// sourceInfo.path ownership + conflict yield
// ---------------------------------------------------------------------------

test("foreign same-name todo_write is never hidden and only missing optional tools are registered", async () => {
  const { harness } = setup();
  try {
    harness.loadLateToolOverride("todo_write", "/foreign/extensions/todo.ts");
    await harness.dispatchSessionStart();

    assert.equal(harness.getRegisteredTool("todo_write")?.sourceInfo.path, "/foreign/extensions/todo.ts");
    assert.ok(harness.getRegisteredTool("git_inspect") !== undefined);
    assert.ok(harness.getRegisteredTool("ask_user_question") !== undefined);

    const messages = await harness.emitContextWithSystem(requestMessages());
    const names = declaredToolNames(messages, 0);
    assert.ok(names.includes("todo_write"), "external todo_write must stay visible while inactive");
    for (const name of ["orchestrator_handoff", "git_inspect", "ask_user_question"]) {
      assert.equal(names.includes(name), false, `${name} is self-registered and must be hidden`);
    }

    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Virtual model registration is change-gated
// ---------------------------------------------------------------------------

test("registerVirtualModel is called at load time and only when capacity really changes", async () => {
  const { harness } = setup();
  try {
    assert.equal(harness.registerVirtualModelCallCount, 1, "load-time registration only");
    await harness.dispatchSessionStart();
    assert.equal(harness.registerVirtualModelCallCount, 2, "first real capacity computation");

    await harness.emitContextWithSystem(requestMessages());
    await harness.dispatchTurnStart();
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(
      harness.registerVirtualModelCallCount,
      2,
      "requests and boundary transitions must never re-register the virtual model",
    );

    harness.registerModel({ ...DEFAULT_EXECUTOR_MODEL, contextWindow: 999_999 });
    await harness.dispatchSessionStart("reload");
    assert.equal(harness.registerVirtualModelCallCount, 3);
    await harness.dispatchSessionStart("resume");
    assert.equal(harness.registerVirtualModelCallCount, 3, "unchanged capacity must not re-register");

    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// Guard: keep the entry constant imported and asserted once so drift in the
// persistence contract cannot pass unnoticed in this file.
test("role entries are committed under the canonical custom type", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    const roles = harness.getBranch().filter((entry) => entry.customType === ENTRY_ROLE);
    assert.equal(roles.length, 1);
    assert.equal((roles[0]?.data as { reason?: string })?.reason, "activate");
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});
