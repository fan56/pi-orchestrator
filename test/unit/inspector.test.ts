/**
 * Offline unit tests for the WP-13 Inspector overlay (Layer 1).
 *
 * `openInspector()` is exercised through a fake `ctx.ui.custom()` that captures
 * the component factory, so keyboard/mouse state transitions and the overlay
 * contract can be tested without a real terminal. The `@earendil-works/pi-tui`
 * import resolves through `test/register-host-loader.mjs` (same as the other
 * TUI unit tests), never through this project's node_modules.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  stripTerminalSequences,
  visibleWidth,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { ENTRY_ROLE } from "../../src/core/types.ts";
import type { OrchestratorRole, PhaseTodoItem, RoleReason } from "../../src/core/types.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";
import type { SessionRuntime } from "../../src/runtime/session-runtime.ts";
import { createToolRendererResolver } from "../../src/tui/tool-folding.ts";
import {
  INSPECTOR_EMPTY_STATE,
  INSPECTOR_TAB_TITLES,
  buildInspectorTabs,
  openInspector,
} from "../../src/tui/inspector.ts";
import { plainStyleTheme, type TuiStyleTheme } from "../../src/tui/theme.ts";

/** `matchesKey()` consumes real terminal byte sequences, not symbolic ids. */
const ESC = String.fromCharCode(27);
const KEYS = {
  tab: "\t",
  shiftTab: `${ESC}[Z`,
  right: `${ESC}[C`,
  left: `${ESC}[D`,
  up: `${ESC}[A`,
  down: `${ESC}[B`,
  pageUp: `${ESC}[5~`,
  pageDown: `${ESC}[6~`,
  home: `${ESC}[H`,
  end: `${ESC}[F`,
  escape: ESC,
} as const;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function roleEntry(
  id: string,
  reason: RoleReason,
  role: OrchestratorRole | null,
  at: number,
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "custom",
    customType: ENTRY_ROLE,
    id,
    timestamp: at,
    data: {
      v: 1,
      role,
      reason,
      plan: null,
      notes: null,
      reviewRound: 0,
      prev: null,
      selection: null,
      ...patch,
    },
  };
}

function assistantEntry(
  id: string,
  at: number,
  text: string,
  toolCall?: { id: string; name: string },
): Record<string, unknown> {
  return {
    type: "message",
    id,
    timestamp: at,
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text },
        ...(toolCall === undefined
          ? []
          : [{ type: "toolCall", id: toolCall.id, name: toolCall.name, arguments: "{}" }]),
      ],
    },
  };
}

function toolResultEntry(id: string, at: number, callId: string): Record<string, unknown> {
  return {
    type: "message",
    id,
    timestamp: at,
    message: {
      role: "toolResult",
      toolCallId: callId,
      toolName: "bash",
      content: "Command exited with code 1",
      isError: true,
    },
  };
}

function activity(toolCalls: number, toolFailures: number): Record<string, unknown> {
  return { toolCalls, toolFailures, reasoningBlocks: 0, byTool: { bash: toolCalls } };
}

/** A folded runtime with two phases, replies, a failing tool and a final banner. */
function activeRuntime(longPlan = false): SessionRuntime {
  const runtime = createSessionRuntime();
  const plan = longPlan
    ? "# Plan\n" + "A very long planning sentence that must wrap across many terminal columns. ".repeat(40)
    : "# Draft plan\n- Step one\n- Step two";
  const entries: unknown[] = [
    roleEntry("role-1", "activate", "planner", 100, {
      plan,
      notes: "# Review notes\nCheck the failing test first.",
    }),
    assistantEntry("msg-1", 200, "Planner reply about the approach."),
    roleEntry("role-2", "handoff", "executor", 300, { plan, prev: "planner" }),
    assistantEntry("msg-2", 400, "Executor reply after the handoff.", {
      id: "call-1",
      name: "bash",
    }),
    toolResultEntry("msg-3", 450, "call-1"),
    roleEntry("role-3", "done", null, 500, {
      plan,
      notes: "# Review notes\nCheck the failing test first.",
      prev: "executor",
      summary: "Finished every step.",
      durationMs: 42_000,
      phase: activity(1, 1),
      phaseSteps: 1,
    }),
  ];
  runtime.rehydrateFromBranch(entries);
  return runtime;
}

interface CapturedComponent {
  focused: boolean;
  capturesViewportInput?: boolean;
  render(width: number): string[];
  handleInput?(data: string): void;
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  invalidate(): void;
  dispose?(): void;
}

type CapturedFactory = (
  tui: TUI,
  theme: TuiStyleTheme,
  keybindings: unknown,
  done: () => void,
) => CapturedComponent;

interface Mounted {
  readonly component: CapturedComponent;
  readonly options: Record<string, unknown>;
  readonly renderCount: () => number;
  readonly closeCount: () => number;
}

async function mount(
  runtime: SessionRuntime,
  rows = 24,
  theme: TuiStyleTheme = plainStyleTheme(),
): Promise<Mounted> {
  let factory: CapturedFactory | undefined;
  let options: Record<string, unknown> | undefined;
  const ui = {
    custom: (capturedFactory: unknown, capturedOptions: unknown): Promise<void> => {
      factory = capturedFactory as CapturedFactory;
      options = capturedOptions as Record<string, unknown>;
      return Promise.resolve();
    },
  };
  await openInspector({ ui } as unknown as ExtensionContext, runtime);

  assert.ok(factory, "ui.custom factory must be supplied");
  assert.ok(options, "ui.custom options must be supplied");
  let renders = 0;
  let closes = 0;
  const tui = {
    terminal: { rows },
    requestRender: (): void => { renders += 1; },
  } as unknown as TUI;
  return {
    component: factory(tui, theme, {}, () => { closes += 1; }),
    options,
    renderCount: () => renders,
    closeCount: () => closes,
  };
}

function wheel(delta: number): TuiMouseEvent {
  return {
    type: "wheel",
    button: "none",
    x: 4,
    y: 4,
    screenX: 4,
    screenY: 4,
    width: 100,
    height: 20,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: delta,
  };
}

function plain(lines: readonly string[]): string {
  return stripTerminalSequences(lines.join("\n"));
}

function footerOf(lines: readonly string[]): string {
  return plain([lines[lines.length - 1] ?? ""]);
}

function rangeOf(lines: readonly string[]): string {
  return /\d+-\d+\/\d+$/.exec(footerOf(lines))?.[0] ?? "";
}

/** Every ESC byte must start a complete CSI sequence; no half-clipped ANSI. */
function assertNoBrokenEscapes(text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\u001b") assert.equal(text[i + 1], "[", `lone ESC at index ${i}`);
  }
  assert.ok(!text.endsWith("\u001b"), "line must not end with a partial escape");
}

// ---------------------------------------------------------------------------
// Pure snapshot
// ---------------------------------------------------------------------------

describe("inspector.ts - buildInspectorTabs snapshot", () => {
  test("returns three fixed English titles including Handoff & Phase Timeline", () => {
    const tabs = buildInspectorTabs(activeRuntime());
    assert.deepEqual(
      tabs.map(tab => tab.title),
      ["Plan & Notes", "Phase Replies", "Handoff & Phase Timeline"],
    );
    assert.deepEqual([...INSPECTOR_TAB_TITLES], tabs.map(tab => tab.title));
  });

  test("shows the exact empty-state hint on every tab without orchestration records", () => {
    const tabs = buildInspectorTabs(createSessionRuntime());
    for (const tab of tabs) {
      assert.deepEqual(tab.lines, [INSPECTOR_EMPTY_STATE]);
    }
    assert.equal(
      INSPECTOR_EMPTY_STATE,
      "No orchestration activity yet. Run /orchestrator on to get started.",
    );
  });

  test("Tab 1 flattens the Markdown plan and wraps a long plan to the given width", () => {
    const runtime = activeRuntime(true);
    const unwrapped = buildInspectorTabs(runtime)[0]!;
    assert.ok(plain(unwrapped.lines).includes("A very long planning sentence"));

    const wrapped = buildInspectorTabs(runtime, 40)[0]!;
    assert.ok(wrapped.lines.length > 20, "the long plan must become many wrapped lines");
    assert.ok(wrapped.lines.some(line => line.includes("planning sentence")));
    for (const line of wrapped.lines) {
      assert.ok(visibleWidth(line) <= 40, line);
    }
    assert.ok(plain(unwrapped.lines).includes("Review notes"));
    assert.ok(plain(unwrapped.lines).includes("Check the failing test first."));
  });

  test("Tab 2 lists phase replies in time order with ordinals and role labels", () => {
    const text = plain(buildInspectorTabs(activeRuntime())[1]!.lines);
    assert.match(text, /Phase Replies/);
    assert.match(text, /Phase 1 - Planner - activate/);
    assert.match(text, /Phase 2 - Executor - handoff/);
    assert.ok(text.indexOf("Planner reply") < text.indexOf("Executor reply"));
    assert.match(text, /Planner reply about the approach\./);
    assert.match(text, /Executor reply after the handoff\./);
    assert.match(text, /Final Summary/);
    assert.match(text, /Finished every step\./);
  });

  test("Tab 3 reports phase transitions, session stats and the handoff timeline", () => {
    const runtime = activeRuntime();
    const state = runtime.getState();
    const tab = buildInspectorTabs(runtime)[2]!;
    assert.equal(tab.title, "Handoff & Phase Timeline");
    const text = plain(tab.lines);
    assert.match(text, /Phase transitions: 1/);
    assert.match(text, new RegExp(`steps=${state.sessionSteps}`));
    assert.match(text, new RegExp(`tools=${state.sessionActivity.toolCalls}`));
    assert.match(text, new RegExp(`failures=${state.sessionActivity.toolFailures}`));
    assert.match(text, /handoffs=1/);
    assert.match(text, /Planner +activate +steps=\d+/);
    assert.match(text, /Executor +handoff +steps=\d+/);
    assert.match(text, /duration=42s/);
    assert.equal(state.history.length, 3);
  });

  test("P0-2: timeline rows associate via entryId even when timestamps collide at 0", () => {
    const runtime = createSessionRuntime();
    runtime.rehydrateFromBranch([
      roleEntry("role-1", "activate", "planner", 0, { plan: "# Plan" }),
      roleEntry("role-2", "handoff", "executor", 0, { prev: "planner" }),
      roleEntry("role-3", "review", "planner", 0, { prev: "executor" }),
    ]);
    const handoffCard = runtime.getCard("role-2") as {
      phaseSteps: number | null;
    };
    const reviewCard = runtime.getCard("role-3") as {
      phaseSteps: number | null;
    };
    handoffCard.phaseSteps = 3;
    reviewCard.phaseSteps = 9;

    const rows = plain(buildInspectorTabs(runtime)[2]!.lines)
      .split("\n")
      .filter(line => line.includes("--:--:--"));
    assert.equal(rows.length, 3);
    assert.match(rows[1]!, /handoff +steps=3/, rows[1]!);
    assert.match(rows[2]!, /review +steps=9/, rows[2]!);
  });

  test("P2-5(3): Tab 1 lists sessionTodos", () => {
    const runtime = activeRuntime();
    const mutable = runtime.getState() as unknown as { sessionTodos: PhaseTodoItem[] };
    mutable.sessionTodos = [
      { no: 1, text: "First task", status: "completed" },
      { no: 2, text: "Second task", status: "in_progress" },
    ];
    const text = plain(buildInspectorTabs(runtime)[0]!.lines);
    assert.match(text, /Session Todos/);
    assert.match(text, /☑ 1\. First task/);
    assert.match(text, /☐ 2\. Second task/);
  });

  test("P2-5(3): Tab 3 shows turn stats and byTool sorted by descending calls", () => {
    const runtime = activeRuntime();
    const mutable = runtime.getState() as unknown as {
      activity: { byTool: Record<string, number> };
      turnSteps: number;
    };
    mutable.turnSteps = 6;
    mutable.activity = { ...mutable.activity, byTool: { bash: 9, read: 4, edit: 12 } };
    const text = plain(buildInspectorTabs(runtime)[2]!.lines);
    assert.match(text, /Turn stats: steps=6  tools=\d+  failures=\d+  think=\d+/);
    assert.match(text, /Tools by calls:/);
    const section = text.slice(text.indexOf("Tools by calls:"));
    assert.ok(section.indexOf("edit: 12") < section.indexOf("bash: 9"), section);
    assert.ok(section.indexOf("bash: 9") < section.indexOf("read: 4"), section);
  });

  test("empty timeline is explained instead of showing a blank tab", () => {
    const runtime = createSessionRuntime();
    runtime.stageBoundaryTransition({ role: "planner", reason: "review", plan: "# Plan" });
    assert.equal(runtime.getState().history.length, 0);
    const text = plain(buildInspectorTabs(runtime)[2]!.lines);
    assert.match(text, /No role transitions recorded yet\./);
  });
});

// ---------------------------------------------------------------------------
// Overlay contract and keyboard navigation
// ---------------------------------------------------------------------------

describe("inspector.ts - overlay and keyboard navigation", () => {
  test("opens a centered 90%/85% overlay with an onHandle callback", async () => {
    const { options } = await mount(activeRuntime());
    assert.equal(options["overlay"], true);
    assert.deepEqual(options["overlayOptions"], {
      width: "90%",
      maxHeight: "85%",
      anchor: "center",
    });
    assert.equal(typeof options["onHandle"], "function");
  });

  test("Tab / Shift+Tab / arrows / 1-3 switch tabs and reset scroll to the top", async () => {
    const { component } = await mount(activeRuntime(true));
    const activeTabLabel = (): string => {
      const line = plain(component.render(100));
      const match = /\[(\d+:[^\]]+)\]/.exec(line);
      return match?.[1] ?? "";
    };

    assert.match(activeTabLabel(), /^1:Plan & Notes$/);
    component.handleInput?.(KEYS.tab);
    assert.match(activeTabLabel(), /^2:Phase Replies$/);
    component.handleInput?.(KEYS.shiftTab);
    assert.match(activeTabLabel(), /^1:Plan & Notes$/);
    component.handleInput?.(KEYS.right);
    assert.match(activeTabLabel(), /^2:Phase Replies$/);
    component.handleInput?.(KEYS.left);
    assert.match(activeTabLabel(), /^1:Plan & Notes$/);
    component.handleInput?.("2");
    assert.match(activeTabLabel(), /^2:Phase Replies$/);
    component.handleInput?.("3");
    assert.match(activeTabLabel(), /^3:Handoff & Phase Timeline$/);
    component.handleInput?.("1");
    assert.match(activeTabLabel(), /^1:Plan & Notes$/);

    component.handleInput?.("j");
    assert.match(rangeOf(component.render(100)), /^2-/);
    component.handleInput?.(KEYS.tab);
    assert.match(rangeOf(component.render(100)), /^1-/);
  });

  test("arrow / j-k / PageUp-PageDown / g-G / Home-End scroll a self-managed viewport", async () => {
    const { component, renderCount } = await mount(activeRuntime(true), 40);
    const range = (): string => rangeOf(component.render(100));
    component.render(100);
    const before = renderCount();

    component.handleInput?.(KEYS.down);
    assert.match(range(), /^2-/);
    component.handleInput?.(KEYS.up);
    assert.match(range(), /^1-/);
    component.handleInput?.("j");
    assert.match(range(), /^2-/);
    component.handleInput?.("k");
    assert.match(range(), /^1-/);
    const initial = /^1-(\d+)\/(\d+)$/.exec(range());
    assert.ok(initial, range());
    const pageSize = Number(initial[1]);
    const total = Number(initial[2]);
    const expectedPageStart = Math.min(1 + pageSize, total - pageSize + 1);
    component.handleInput?.(KEYS.pageDown);
    assert.match(range(), new RegExp(`^${expectedPageStart}-`));
    component.handleInput?.(KEYS.pageUp);
    assert.match(range(), /^1-/);
    component.handleInput?.(KEYS.end);
    const atEnd = range();
    const bounds = /^(\d+)-(\d+)\/(\d+)$/.exec(atEnd);
    assert.ok(bounds, atEnd);
    assert.equal(bounds[2], bounds[3]);
    component.handleInput?.(KEYS.home);
    assert.match(range(), /^1-/);
    component.handleInput?.("G");
    assert.equal(range(), atEnd);
    component.handleInput?.("g");
    assert.match(range(), /^1-/);
    assert.ok(renderCount() > before, "every effective scroll requests a repaint");
  });

  test("Esc and q close once and ignore later input", async () => {
    const escaped = await mount(activeRuntime());
    escaped.component.handleInput?.(KEYS.escape);
    assert.equal(escaped.closeCount(), 1);
    escaped.component.handleInput?.("j");
    assert.equal(escaped.closeCount(), 1);

    const quitted = await mount(activeRuntime());
    quitted.component.handleInput?.("q");
    assert.equal(quitted.closeCount(), 1);
    quitted.component.handleInput?.(KEYS.tab);
    assert.equal(quitted.closeCount(), 1);
  });

  test("renders a fresh snapshot after the runtime revision changes", async () => {
    const runtime = activeRuntime();
    const { component } = await mount(runtime);
    component.render(100);
    assert.doesNotMatch(plain(component.render(100)), /Brand new plan heading/);
    runtime.stageBoundaryTransition({
      role: "planner",
      reason: "review",
      plan: "# Brand new plan heading",
    });
    assert.match(plain(component.render(100)), /Brand new plan heading/);
  });

  test("P2-5(1): an unchanged frame hits the cache before rebuilding the snapshot", async () => {
    const runtime = activeRuntime();
    const { component } = await mount(runtime);
    const before = component.render(100);
    // Mutate the plan without bumping cardRevision: only a cache hit can hide it.
    (runtime.getState() as unknown as { plan: string | null }).plan = "# Hidden by cache";
    assert.deepEqual(component.render(100), before, "unchanged key must reuse the cached frame");
    runtime.stageBoundaryTransition({ role: "planner", reason: "review" });
    assert.match(plain(component.render(100)), /Hidden by cache/, "revision bump must invalidate");
  });

  test("P2-5(1): a vertical resize invalidates the cached bodyRows", async () => {
    const runtime = activeRuntime(true);
    let factory: CapturedFactory | undefined;
    const ui = {
      custom: (capturedFactory: unknown): Promise<void> => {
        factory = capturedFactory as CapturedFactory;
        return Promise.resolve();
      },
    };
    await openInspector({ ui } as unknown as ExtensionContext, runtime);
    assert.ok(factory);
    let rows = 24;
    const tui = {
      terminal: { get rows(): number { return rows; } },
      requestRender: (): void => {},
    } as unknown as TUI;
    const component = factory(tui, plainStyleTheme(), {}, () => {});
    const at24 = component.render(100);
    rows = 40;
    const at40 = component.render(100);
    assert.ok(at40.length > at24.length, "a taller viewport must show more rows");
    assert.notDeepEqual(at40, at24);
    rows = 24;
    assert.deepEqual(component.render(100), at24, "returning to the old height hits its cache slot");
  });
});

// ---------------------------------------------------------------------------
// Mouse wheel and width safety
// ---------------------------------------------------------------------------

describe("inspector.ts - mouse wheel and width safety", () => {
  test("wheel events scroll by three lines and report handled/render", async () => {
    const { component, renderCount } = await mount(activeRuntime(true), 30);
    component.render(100);
    const before = renderCount();
    assert.deepEqual(component.handleMouse?.(wheel(1)), { handled: true, render: true });
    assert.equal(renderCount(), before + 1);
    assert.match(rangeOf(component.render(100)), /^4-/);

    assert.deepEqual(component.handleMouse?.(wheel(-1)), { handled: true, render: true });
    assert.match(rangeOf(component.render(100)), /^1-/);
    assert.deepEqual(component.handleMouse?.(wheel(0)), { handled: true, render: true });
  });

  test("non-wheel mouse events are ignored so the overlay does not steal clicks", async () => {
    const { component } = await mount(activeRuntime());
    component.render(100);
    assert.equal(component.handleMouse?.({ ...wheel(1), type: "click", button: "left" }), undefined);
    assert.equal(component.handleMouse?.({ ...wheel(1), type: "press", button: "left" }), undefined);
  });

  test("140/100/70/40 columns never overflow and never cut an ANSI sequence", async () => {
    const ansiTheme: TuiStyleTheme = {
      fg: (_color, text) => (text === "" ? "" : `\u001b[31m${text}\u001b[0m`),
      bg: (_color, text) => (text === "" ? "" : `\u001b[42m${text}\u001b[0m`),
      bold: text => (text === "" ? "" : `\u001b[1m${text}\u001b[22m`),
      italic: text => text,
      underline: text => text,
      inverse: text => text,
      strikethrough: text => text,
    };
    const mounted = await mount(activeRuntime(true), 24, ansiTheme);
    for (const width of [140, 100, 70, 40]) {
      for (const line of mounted.component.render(width)) {
        assert.ok(visibleWidth(line) <= width, `${width} columns: ${line}`);
        assertNoBrokenEscapes(line);
      }
    }
    mounted.component.invalidate();
    for (const line of mounted.component.render(40)) {
      assert.ok(visibleWidth(line) <= 40, line);
      assertNoBrokenEscapes(line);
    }
  });

  test("P2-5(2): scrollbar markers align in a straight right-hand column", async () => {
    const { component } = await mount(activeRuntime(true), 12);
    const width = 60;
    const lines = component.render(width);
    const body = lines.slice(3, lines.length - 2);
    assert.ok(body.length > 0, "the viewport must have body rows");
    const markerColumn = width - 3;
    for (const line of body) {
      const text = stripTerminalSequences(line);
      assert.equal(visibleWidth(text), markerColumn + 1, `ragged line: ${text}`);
      assert.match(text[markerColumn] ?? "", /^[#|]$/, text);
    }
  });
});

// ---------------------------------------------------------------------------
// C-11: host-dependent status lines (Tab 3)
// ---------------------------------------------------------------------------

describe("inspector.ts - host-dependent status lines (C-11)", () => {
  /** Run `body` with PI_DURABLE_SESSION_ID set, restoring the env afterwards. */
  function withDurableEnv<T>(body: () => T): T {
    process.env.PI_DURABLE_SESSION_ID = "inspector-unit-test";
    try {
      return body();
    } finally {
      delete process.env.PI_DURABLE_SESSION_ID;
    }
  }

  function tab3Text(runtime: SessionRuntime): string {
    return plain(buildInspectorTabs(runtime)[2]!.lines);
  }

  test("non-durable shows only the Tool folding line, from the observed value", () => {
    assert.equal(process.env.PI_DURABLE_SESSION_ID, undefined);
    const text = tab3Text(activeRuntime());
    assert.match(text, /Tool folding: not engaged \(host renders tool rows\)/);
    assert.doesNotMatch(text, /Host: pi-durable-tui/);
    assert.doesNotMatch(text, /Continuations:/);
  });

  test("durable host shows Host, Tool folding and Continuations lines", () => {
    withDurableEnv(() => {
      const text = tab3Text(activeRuntime());
      assert.match(text, /Host: pi-durable-tui/);
      assert.match(text, /Tool folding: not engaged \(host renders tool rows\)/);
      assert.match(text, /Continuations: 0\/5/);
    });
  });

  test("Continuations budget counts chainContinues and reserves queuedInputsInChain", () => {
    withDurableEnv(() => {
      const runtime = activeRuntime();
      runtime.chainContinues = 2;
      runtime.queuedInputsInChain = 1;
      assert.match(tab3Text(runtime), /Continuations: 2\/4/);

      const floored = activeRuntime();
      floored.chainContinues = 2;
      floored.queuedInputsInChain = 7;
      assert.match(tab3Text(floored), /Continuations: 2\/1/);
    });
  });

  test("a host-called folding resolver flips Tool folding to engaged", () => {
    const runtime = activeRuntime();
    assert.doesNotMatch(tab3Text(runtime), /Tool folding: engaged/);
    assert.match(tab3Text(runtime), /Tool folding: not engaged \(host renders tool rows\)/);

    runtime.registerMutedToolCall("ignored-id", "read");
    const renderers = createToolRendererResolver(runtime)("read", () => undefined);
    assert.ok(renderers, "the resolver must take over the muted tool");
    assert.match(tab3Text(runtime), /Tool folding: engaged/);
  });
});
