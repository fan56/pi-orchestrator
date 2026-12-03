/**
 * Layer 2 — renderBeforeBind hydration gate, first-frame tool pre-registration,
 * synchronous EntryRenderer re-entrancy and Dock/spinner lifecycle
 * (architecture §6.1 / §6.3 / §9.3, P0-1 / P0-2, WP-15b).
 *
 * The harness does not expose registered renderers, so the tests capture them
 * with a wrapper installed on `pi.registerToolRenderer` /
 * `pi.registerEntryRenderer` before the extension factory runs. No source file
 * is touched. Every harness is disposed in `finally`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { Box } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

import { createOrchestratorExtension } from "../../index.ts";
import { ENTRY_ROLE } from "../../src/core/types.ts";
import type { FoldRenderState } from "../../src/tui/tool-folding.ts";
import { plainStyleTheme } from "../../src/tui/theme.ts";
import {
  createMockPiHarness,
  type MockHarnessOptions,
  type MockPiHarness,
} from "./harness.ts";

interface ComponentLike {
  render(width: number): string[];
  invalidate?(): void;
}

interface ToolRenderersLike {
  renderShell?: string;
  renderCall?: (args: unknown, theme: unknown, ctx: unknown) => ComponentLike | undefined;
  renderResult?: (result: unknown, options: unknown, theme: unknown, ctx: unknown) => ComponentLike | undefined;
}

type ToolResolverLike = (toolName: string, next: () => unknown) => ToolRenderersLike | undefined;
type EntryRendererLike = (entry: unknown, options: unknown, theme: unknown) => ComponentLike | undefined;

const THEME = plainStyleTheme() as unknown as Theme;
const RESULT_OPTIONS = { expanded: false, isPartial: false };

interface SetupResult {
  readonly harness: MockPiHarness;
  readonly resolver: () => ToolResolverLike;
  readonly roleRenderer: () => EntryRendererLike;
  readonly rendererResults: (ComponentLike | undefined)[];
}

function setup(options: MockHarnessOptions = {}): SetupResult {
  const harness = createMockPiHarness(options);
  let resolver: ToolResolverLike | undefined;
  let roleRenderer: EntryRendererLike | undefined;
  const rendererResults: (ComponentLike | undefined)[] = [];

  const originalTool = harness.pi.registerToolRenderer;
  const originalEntry = harness.pi.registerEntryRenderer;
  const toolApi = harness.pi as unknown as { registerToolRenderer: (value: unknown) => void };
  const entryApi = harness.pi as unknown as {
    registerEntryRenderer: (type: string, value: unknown) => void;
  };

  toolApi.registerToolRenderer = (value: unknown): void => {
    resolver = value as ToolResolverLike;
    (originalTool as (definition: unknown) => void)(value);
  };
  entryApi.registerEntryRenderer = (type: string, value: unknown): void => {
    if (type === ENTRY_ROLE) {
      const wrapped: EntryRendererLike = (entry, renderOptions, theme) => {
        const component = (value as EntryRendererLike)(entry, renderOptions, theme);
        rendererResults.push(component);
        return component;
      };
      roleRenderer = wrapped;
      (originalEntry as (customType: string, renderer: unknown) => void)(type, wrapped);
    } else {
      (originalEntry as (customType: string, renderer: unknown) => void)(type, value);
    }
  };

  createOrchestratorExtension({ configPath: harness.configPath })(harness.pi);
  return {
    harness,
    resolver: () => {
      assert.ok(resolver !== undefined, "tool renderer resolver must be registered");
      return resolver;
    },
    roleRenderer: () => {
      assert.ok(roleRenderer !== undefined, "role entry renderer must be registered");
      return roleRenderer;
    },
    rendererResults,
  };
}

function makeCtx(toolCallId: string): Record<string, unknown> {
  return {
    args: {},
    toolCallId,
    invalidate: () => {},
    lastComponent: undefined,
    state: {},
    cwd: "/tmp",
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: true,
    isError: false,
    durationMs: undefined,
    outputPad: 1,
    keyText: () => "",
    keyHint: () => "",
  };
}

function seedHistory(harness: MockPiHarness): void {
  // A normal tool call before activation: it must not be muted.
  harness.appendAssistantMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "plain-call", name: "glob", arguments: "{}" }],
    stopReason: "stop",
    timestamp: 1,
  });
  harness.appendCustomEntry(ENTRY_ROLE, {
    v: 1,
    role: "planner",
    reason: "activate",
    plan: null,
    notes: null,
    reviewRound: 0,
    prev: null,
    selection: null,
  });
  // A historical tool call inside the active phase: it must fold to 0 rows.
  harness.appendAssistantMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "muted-call", name: "read", arguments: "{}" }],
    stopReason: "stop",
    timestamp: 2,
  });
}

async function activate(harness: MockPiHarness): Promise<void> {
  await harness.runCommand("orchestrator", "on");
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// P0-1 renderBeforeBind
// ---------------------------------------------------------------------------

test("renderBeforeBind: !hydrated returns renderShell self for every historical tool; hydrated folds muted calls in place", async () => {
  const { harness, resolver } = setup();
  try {
    seedHistory(harness);
    harness.simulateRenderBeforeBind();

    const preBind = harness.toolRendererCalls.filter((call) => call.phase === "renderBeforeBind");
    assert.equal(preBind.length, 2);
    for (const call of preBind) {
      const renderers = call.result as ToolRenderersLike | undefined;
      assert.equal(renderers?.renderShell, "self", "pre-bind tools must not render natively");
    }

    await harness.dispatchSessionStart();

    // The same resolver now reads the folded branch; already-mounted
    // components keep their identity and decide at render time.
    const mutedRenderers = resolver()("read", () => undefined);
    assert.equal(mutedRenderers?.renderShell, "self");
    const mutedCtx = makeCtx("muted-call");
    const mutedShell = mutedRenderers?.renderCall?.({ path: "/tmp/a" }, THEME, mutedCtx);
    assert.ok(mutedShell !== undefined);
    assert.deepEqual(mutedShell.render(80), [], "muted historical tool folds to strict 0 rows");

    const plainRenderers = resolver()("glob", () => undefined);
    const plainCtx = makeCtx("plain-call");
    const plainShell = plainRenderers?.renderCall?.({ pattern: "*.ts" }, THEME, plainCtx);
    assert.ok(plainShell !== undefined);
    assert.ok(plainShell.render(80).length > 0, "unmuted tool keeps a visible native-like shell");

    const empty = plainRenderers?.renderResult?.(
      { content: [{ type: "text", text: "2 matches" }] },
      RESULT_OPTIONS,
      THEME,
      plainCtx,
    );
    assert.ok(empty !== undefined);
    assert.deepEqual(empty.render(80), [], "renderResult adds no second frame");
    const state = plainCtx.state as FoldRenderState;
    assert.ok(state.box instanceof Box);
    assert.strictEqual((plainCtx.state as FoldRenderState).box, state.box);
    assert.deepEqual(plainShell.render(80), state.box.render(80), "call and result share one Box");

    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// P0-1 first-frame message_update pre-registration
// ---------------------------------------------------------------------------

test("message_update with a toolCall block folds an already-mounted tool box on its first frame", async () => {
  const { harness, resolver } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await harness.dispatchTurnStart();

    const renderers = resolver()("git_inspect", () => undefined);
    const ctx = makeCtx("first-frame");
    const shell = renderers?.renderCall?.({ args: ["status"] }, THEME, ctx);
    assert.ok(shell !== undefined);
    assert.ok(shell.render(80).length > 0, "before the stream frame the tool box is visible");

    await harness.dispatchMessageUpdate({
      role: "assistant",
      content: [{ type: "toolCall", id: "first-frame", name: "git_inspect", arguments: "{}" }],
      timestamp: 7,
    });

    assert.deepEqual(
      shell.render(80),
      [],
      "extension message_update runs before InteractiveMode creates the component",
    );
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// P0-2 synchronous appendEntry / EntryRenderer re-entrancy
// ---------------------------------------------------------------------------

test("appendEntry synchronously produces a non-empty card component and applyCommittedEntry is idempotent", async () => {
  const { harness, rendererResults } = setup();
  try {
    await harness.dispatchSessionStart();
    rendererResults.length = 0;

    await activate(harness); // writes the activate role entry synchronously

    const appendCalls = harness.entryRendererCalls.filter(
      (call) => call.phase === "append" && call.customType === ENTRY_ROLE,
    );
    assert.equal(appendCalls.length, 1, "EntryRenderer runs once before appendEntry returns");
    assert.equal(rendererResults.length, 1);
    const component = rendererResults[0];
    assert.ok(component !== undefined, "ensureCardForEntry must materialise a Component, not undefined");
    const lines = component.render(140);
    assert.ok(lines.length > 0);
    assert.notEqual(lines[0], "", "no leading blank line before the card");
    assert.equal(lines.filter((line) => line.includes("PLANNER")).length, 1, "card is not written twice");

    const roleEntries = harness.getBranch().filter((entry) => entry.customType === ENTRY_ROLE);
    assert.equal(roleEntries.length, 1, "the same entry id is applied at most once");
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Dock mount, spinner and timer cleanup
// ---------------------------------------------------------------------------

test("dock is 0 rows inactive / 1 row active, spinner advances while running and timers are cleaned", async () => {
  const { harness } = setup();
  try {
    assert.equal(harness.mountedWidgets.length, 0);

    await harness.dispatchSessionStart();
    const dock = harness.mountedWidgets.find((widget) => widget.key === "orchestrator:dock");
    assert.ok(dock !== undefined);
    assert.equal(dock.options?.placement, "aboveEditor");
    const component = dock.component;
    assert.ok(component !== undefined && typeof component.render === "function");
    assert.deepEqual(component.render(140), [], "inactive dock is strictly 0 rows");

    await activate(harness);
    assert.equal(harness.hiddenThinkingLabelHistory.at(-1), "");
    const active = component.render(140);
    assert.equal(active.length, 1, "active dock is exactly one line");

    // P1-10: the spinner timer is owned by `agent_start`, not
    // `before_agent_start`, so a `_prepareRun()` failure between them cannot
    // leak an interval. Drive both events just like the real host does.
    await harness.dispatchBeforeAgentStart("user", "work");
    await harness.dispatchAgentStart();
    const firstFrame = component.render(140);
    const rendersBefore = harness.tuiRenderRequests;
    await sleep(260);
    const secondFrame = component.render(140);
    assert.notDeepEqual(secondFrame, firstFrame, "the 100ms spinner timer advances the frame");
    assert.ok(harness.tuiRenderRequests > rendersBefore);

    await harness.dispatchAgentSettled(false);
    const stoppedRenders = harness.tuiRenderRequests;
    await sleep(220);
    assert.equal(harness.tuiRenderRequests, stoppedRenders, "agent_settled clears the spinner timer");

    // Per architecture §6.3 the hidden-thinking label is restored on exit
    // paths (off / model-changed / tree / shutdown); the session remains
    // active after agent_settled, so only shutdown restores it here.
    await harness.dispatchSessionShutdown();
    assert.equal(harness.hiddenThinkingLabelHistory.at(-1), undefined);
    assert.equal(harness.setActiveToolsCallCount, 0);
  } finally {
    harness.dispose();
  }
});
