/**
 * Offline layout tests for the WP-11b single-line orchestrator dock.
 *
 * Every active dock line is asserted to stay inside its column budget and to
 * contain no partial ANSI escape, including at 140/100/70/40/20 columns and
 * with a colourising theme. The pure `buildDockLine()` function is the primary
 * subject; the component/mount tests lock down the zero-row, `tui` capture and
 * timer-cleanup contracts.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { DEFAULT_ORCHESTRATOR_CONFIG } from "../../src/core/schema.ts";
import type {
  OrchestratorState,
  PhaseTodoItem,
  RoleActivity,
} from "../../src/core/types.ts";
import type { ConfigStore } from "../../src/infra/config-store.ts";
import { SessionRuntime } from "../../src/runtime/session-runtime.ts";
import {
  buildDockLine,
  DOCK_WIDGET_KEY,
  ensureDockMounted,
  OrchestratorDock,
  syncDockSpinner,
} from "../../src/tui/dock.ts";
import { displayWidth } from "../../src/tui/text.ts";
import { plainStyleTheme, type TuiStyleTheme } from "../../src/tui/theme.ts";

const WIDTHS = [140, 100, 70, 40, 20, 5] as const;
const theme = plainStyleTheme();

const FG_ANSI = "\u001b[38;2;1;2;3m";
const FG_RESET = "\u001b[39m";
const BG_ANSI = "\u001b[48;2;4;5;6m";
const BG_RESET = "\u001b[49m";

interface LabelledTheme extends TuiStyleTheme {
  readonly bgCalls: Array<{ token: string; text: string }>;
  readonly fgCalls: Array<{ token: string; text: string }>;
}

/** ANSI theme recording which token painted each piece of the band. */
function labelledTheme(): LabelledTheme {
  const bgCalls: Array<{ token: string; text: string }> = [];
  const fgCalls: Array<{ token: string; text: string }> = [];
  const base: TuiStyleTheme = {
    fg: (color, text) => {
      fgCalls.push({ token: String(color), text });
      return text === "" ? "" : `${FG_ANSI}${text}${FG_RESET}`;
    },
    bg: (color, text) => {
      bgCalls.push({ token: String(color), text });
      return text === "" ? "" : `${BG_ANSI}${text}${BG_RESET}`;
    },
    // Real host `theme.bold` closes with 22 (chalk), never with a hard reset.
    bold: text => text === "" ? "" : `\u001b[1m${text}\u001b[22m`,
    italic: text => text === "" ? "" : `\u001b[3m${text}\u001b[23m`,
    underline: text => text === "" ? "" : `\u001b[4m${text}\u001b[24m`,
    inverse: text => text === "" ? "" : `\u001b[7m${text}\u001b[27m`,
    strikethrough: text => text === "" ? "" : `\u001b[9m${text}\u001b[29m`,
  };
  return Object.assign(base, { bgCalls, fgCalls });
}

/** Every ESC byte in a line must start a complete CSI sequence. */
function assertNoBrokenEscapes(text: string): void {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\u001b") {
      assert.equal(text[i + 1], "[", `lone ESC at index ${i}`);
    }
  }
  assert.ok(!text.endsWith("\u001b"), "line must not end with a partial escape");
}

function activity(toolCalls: number, toolFailures = 0): RoleActivity {
  return { toolCalls, toolFailures, reasoningBlocks: 0, byTool: {} };
}

function todo(no: number, status: PhaseTodoItem["status"]): PhaseTodoItem {
  return { no, text: `step ${no}`, status };
}

function makeState(overrides: Partial<OrchestratorState> = {}): OrchestratorState {
  return {
    role: "planner",
    reason: "activate",
    plan: null,
    planTruncated: false,
    notes: null,
    reviewRound: 0,
    prev: null,
    selection: { provider: "vendor", model: "glm-5.4", effort: "max" },
    phase: activity(0),
    activity: activity(0),
    sessionActivity: activity(0),
    consecutiveFailures: 0,
    executorSteps: 0,
    turnSteps: 0,
    sessionSteps: 0,
    phaseTransitions: 0,
    history: [],
    turnStartedAt: null,
    shellCallIds: [],
    lastStepText: "",
    activeCard: null,
    sessionTodos: [],
    running: false,
    ...overrides,
  };
}

function plain(line: string): string {
  return stripTerminalSequences(line);
}

function dockOf(
  getState: () => OrchestratorState,
  getRunning: () => boolean = () => getState().running,
): OrchestratorDock {
  return new OrchestratorDock({ getState, getRunning, getTheme: () => theme });
}

// ---------------------------------------------------------------------------
// Pure line building: width tiers, roles and no-overflow
// ---------------------------------------------------------------------------

describe("dock.ts - inactive state is strictly zero rows", () => {
  test("buildDockLine returns null and the component renders [] at every width", () => {
    const inactive = makeState({ role: null });
    for (const width of [...WIDTHS, 0, 1]) {
      assert.equal(buildDockLine({ state: inactive, width, theme }), null, `width ${width}`);
      assert.deepEqual(dockOf(() => inactive).render(width), [], `width ${width}`);
    }
  });
});

describe("dock.ts - active line never exceeds the column budget", () => {
  const ACTIVE = makeState({
    role: "planner",
    running: true,
    sessionTodos: [todo(1, "completed"), todo(2, "in_progress"), todo(3, "pending")],
    sessionActivity: activity(12),
    sessionSteps: 4,
  });

  for (const role of ["planner", "executor"] as const) {
    test(`${role}: all widths render exactly one ANSI-safe in-budget line`, () => {
      const state = { ...ACTIVE, role };
      for (const width of WIDTHS) {
        for (let frame = 0; frame < 10; frame++) {
          const line = buildDockLine({
            state,
            width,
            isRunning: true,
            spinnerFrame: frame,
            theme,
          });
          assert.notEqual(line, null, `width ${width}`);
          assert.ok(displayWidth(line!) <= width, `width ${width}: ${line}`);
          assertNoBrokenEscapes(line!);
          assert.equal(dockOf(() => state).render(width).length, 1, `width ${width}`);
        }
      }
    });
  }

  test("a colourising theme still produces in-budget, unbroken lines", () => {
    const colorTheme: TuiStyleTheme = {
      fg: (_color, text) => `\u001b[31m${text}${FG_RESET}`,
      bg: (_color, text) => `\u001b[44m${text}${BG_RESET}`,
      bold: text => `\u001b[1m${text}\u001b[22m`,
      italic: text => `\u001b[3m${text}\u001b[23m`,
      underline: text => `\u001b[4m${text}\u001b[24m`,
      inverse: text => `\u001b[7m${text}\u001b[27m`,
      strikethrough: text => `\u001b[9m${text}\u001b[29m`,
    };
    for (const width of WIDTHS) {
      const line = buildDockLine({
        state: ACTIVE,
        width,
        isRunning: true,
        spinnerFrame: 3,
        theme: colorTheme,
      })!;
      assert.ok(displayWidth(line) <= width, `width ${width}`);
      assertNoBrokenEscapes(line);
      assert.ok(line.includes("\u001b[44m") && line.endsWith(BG_RESET), `width ${width}: bg band missing`);
      assert.ok(!line.includes("\u001b[0m"), `width ${width}: hard reset would clear the band`);
    }
  });

  test("non-finite and zero widths stay inside the budget", () => {
    for (const width of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 1, 2]) {
      const line = buildDockLine({ state: ACTIVE, width, theme })!;
      assert.ok(displayWidth(line) <= Math.max(0, width > 0 && Number.isFinite(width) ? width : 0));
      assertNoBrokenEscapes(line);
    }
  });
});

describe("dock.ts - full-width theme background band", () => {
  const ACTIVE = makeState({
    role: "planner",
    running: true,
    sessionTodos: [todo(1, "completed"), todo(2, "pending")],
    sessionActivity: activity(12),
  });

  test("the active line is wrapped in customMessageBg and padded to exact width", () => {
    for (const width of [...WIDTHS, 12, 11, 2, 1]) {
      const labelled = labelledTheme();
      const line = buildDockLine({
        state: ACTIVE,
        width,
        isRunning: true,
        theme: labelled,
      })!;
      assert.ok(line.startsWith(BG_ANSI), `width ${width}: band must start with bg`);
      assert.ok(line.endsWith(BG_RESET), `width ${width}: band must close with 49`);
      assert.ok(!line.includes("\u001b[0m"), `width ${width}: hard reset would clear the band`);
      assert.equal(displayWidth(line), width, `width ${width}: ${line}`);
      assertNoBrokenEscapes(line);

      assert.equal(labelled.bgCalls.length, 1, `width ${width}: expected one whole-line bg call`);
      assert.equal(labelled.bgCalls[0]!.token, "customMessageBg");
      const band = labelled.bgCalls[0]!.text;
      assert.equal(displayWidth(band), width, `width ${width}: band not exactly full width`);
      assert.ok(band.endsWith(" "), `width ${width}: right blank column missing`);
      if (width >= 12) {
        assert.ok(band.includes("▌ "), `width ${width}: role accent bar missing`);
      } else {
        assert.ok(!band.includes("▌"), `width ${width}: accent must be omitted`);
      }
    }
  });

  test("the role accent uses plannerStyle / executorStyle", () => {
    for (const role of ["planner", "executor"] as const) {
      const labelled = labelledTheme();
      const line = buildDockLine({ state: { ...ACTIVE, role }, width: 140, theme: labelled })!;
      assert.equal(labelled.fgCalls[0]?.token, role === "planner" ? "accent" : "success");
      assert.equal(labelled.fgCalls[0]?.text, "▌ ");
      assert.ok(line.includes("▌"));
      assertNoBrokenEscapes(line);
    }
  });

  test("inactive docks paint no background at all", () => {
    const labelled = labelledTheme();
    assert.equal(
      buildDockLine({ state: makeState({ role: null }), width: 140, theme: labelled }),
      null,
    );
    assert.equal(labelled.bgCalls.length, 0);
  });

  test("plainStyleTheme keeps layout assertions ANSI-free", () => {
    const line = buildDockLine({ state: ACTIVE, width: 140, isRunning: true })!;
    assert.ok(!line.includes("\u001b"));
    assert.equal(
      line,
      buildDockLine({ state: ACTIVE, width: 140, isRunning: true, theme: plainStyleTheme() }),
    );
    assert.equal(displayWidth(line), 140);
  });
});

describe("dock.ts - full width (>=106) layout", () => {
  test("shows role title, run state, task badge, tools, steps and routed model/effort", () => {
    const state = makeState({
      role: "planner",
      running: true,
      sessionTodos: [todo(1, "completed"), todo(2, "pending")],
      sessionActivity: activity(12),
      sessionSteps: 4,
      selection: { provider: "vendor", model: "glm-5.4", effort: "max" },
    });
    const text = plain(buildDockLine({ state, width: 140, isRunning: true, spinnerFrame: 0, theme })!);
    for (const part of [
      "Planner", "⠋ Running", "☑ Tasks 1/2", "Tools 12", "4 steps", "glm-5.4", "max",
    ]) {
      assert.ok(text.includes(part), `${part} missing from ${text}`);
    }
  });

  test("Executor title and failed-tool counter are shown", () => {
    const state = makeState({
      role: "executor",
      running: false,
      sessionActivity: activity(9, 2),
      selection: { provider: "vendor", model: "gpt-5.3-codex", effort: "low" },
    });
    const text = plain(buildDockLine({ state, width: 140, theme })!);
    assert.ok(text.includes("Executor"), text);
    assert.ok(text.includes("Tools 9"), text);
    assert.ok(text.includes("gpt-5.3-codex"), text);
    assert.ok(text.includes("low"), text);
  });
});

describe("dock.ts - compact (80..105) and tight (<80) degradation", () => {
  test("compact drops the steps metric but keeps tools and model/effort", () => {
    const state = makeState({
      role: "executor",
      running: true,
      sessionTodos: [todo(1, "completed"), todo(2, "pending")],
      sessionActivity: activity(7),
      sessionSteps: 9,
      selection: { provider: "vendor", model: "glm-5.4", effort: "high" },
    });
    const text = plain(buildDockLine({ state, width: 100, isRunning: true, theme })!);
    assert.ok(text.includes("Exec"), text);
    assert.ok(text.includes("Tools 7"), text);
    assert.ok(text.includes("glm-5.4"), text);
    assert.ok(text.includes("high"), text);
    assert.ok(!text.includes("steps"), text);
  });

  test("tight drops tools/steps/effort and keeps short role, status and model", () => {
    const state = makeState({
      role: "planner",
      running: true,
      sessionTodos: [todo(1, "completed"), todo(2, "pending"), todo(3, "pending")],
      sessionActivity: activity(31),
      sessionSteps: 12,
      selection: { provider: "vendor", model: "glm-5.4", effort: "max" },
    });
    const text = plain(buildDockLine({ state, width: 70, isRunning: true, theme })!);
    assert.ok(text.includes("Plan"), text);
    assert.ok(text.includes("Running"), text);
    assert.ok(text.includes("☑ 1/3"), text);
    assert.ok(text.includes("glm-5.4"), text);
    assert.ok(!text.includes("Tools"), text);
    assert.ok(!text.includes("steps"), text);
    assert.ok(!text.includes("max"), text);
  });

  test("micro widths (40 and 20) stay in budget and keep core role/status", () => {
    const state = makeState({
      role: "executor",
      running: true,
      sessionTodos: [todo(1, "completed"), todo(2, "pending")],
      selection: { provider: "vendor", model: "glm-5.4", effort: "max" },
    });
    for (const width of [40, 20]) {
      const line = buildDockLine({ state, width, isRunning: true, spinnerFrame: 5, theme })!;
      const text = plain(line);
      assert.ok(displayWidth(line) <= width, `width ${width}: ${text}`);
      assert.ok(text.includes("Exec"), text);
      assert.ok(text.includes("⠴"), text);
      assert.ok(text.includes("☑"), text);
      assertNoBrokenEscapes(line);
    }
  });
});

describe("dock.ts - status and review badges", () => {
  test("review phases show the review-round badge (full and micro)", () => {
    const state = makeState({
      role: "planner",
      reason: "review",
      reviewRound: 1,
      plan: "# Plan",
      running: false,
    });
    const full = plain(buildDockLine({ state, width: 140, theme })!);
    assert.ok(full.includes("↺ Review 1/10"), full);
    const micro = plain(buildDockLine({ state, width: 20, theme })!);
    assert.ok(micro.includes("↺ 1/10"), micro);
  });

  test("P2-4: the review badge uses the injected maxReviewRounds instead of 2", () => {
    const state = makeState({ role: "planner", reason: "review", reviewRound: 2 });
    const full = plain(buildDockLine({ state, width: 140, maxReviewRounds: 7, theme })!);
    assert.ok(full.includes("Review 2/7"), full);
    assert.ok(!full.includes("Review 2/2"), full);
    const micro = plain(buildDockLine({ state, width: 20, maxReviewRounds: 7, theme })!);
    assert.ok(micro.includes("↺ 2/7"), micro);
  });

  test("done is a tick, idle is a bullet; a plan with no todos reads as ready", () => {
    const done = plain(buildDockLine({
      state: makeState({ role: "planner", reason: "done" }),
      width: 140,
      isRunning: true,
      theme,
    })!);
    assert.ok(done.includes("✓ Done"), done);

    const idle = plain(buildDockLine({
      state: makeState({ role: "executor" }),
      width: 140,
      isRunning: false,
      theme,
    })!);
    assert.ok(idle.includes("● Idle"), idle);

    const ready = plain(buildDockLine({
      state: makeState({ role: "planner", plan: "# Plan" }),
      width: 140,
      theme,
    })!);
    assert.ok(ready.includes("✓ Plan ready"), ready);
  });

  test("spinner frames are distinct and stay in budget", () => {
    const state = makeState({ role: "executor", running: true });
    const seen = new Set<string>();
    for (let frame = 0; frame < 10; frame++) {
      const line = buildDockLine({ state, width: 70, isRunning: true, spinnerFrame: frame, theme })!;
      assert.ok(displayWidth(line) <= 70);
      seen.add(plain(line));
    }
    assert.equal(seen.size, 10);
    assert.ok([...seen].every(text => text.includes("Running")));
  });
});

// ---------------------------------------------------------------------------
// Component tick and spinner timer lifecycle
// ---------------------------------------------------------------------------

describe("dock.ts - component spinner", () => {
  test("tick advances only while running and active, reset returns to frame 0", () => {
    const state = makeState({ role: "planner", running: true });
    const dock = dockOf(() => state);
    const frameZero = plain(dock.render(70)[0]!);
    assert.equal(dock.tick(), true);
    const first = plain(dock.render(70)[0]!);
    assert.equal(dock.tick(), true);
    const second = plain(dock.render(70)[0]!);
    assert.notEqual(first, second, "spinner frame must advance");

    dock.resetSpinner();
    assert.equal(plain(dock.render(70)[0]!), frameZero);

    assert.equal(
      dockOf(() => makeState({ role: "planner", running: false })).tick(),
      false,
      "idle runtime must not advance",
    );
    assert.equal(
      dockOf(() => makeState({ role: null, running: true })).tick(),
      false,
      "inactive runtime must not advance",
    );
    assert.equal(
      dockOf(() => makeState({ role: "planner", reason: "done", running: true })).tick(),
      false,
      "done runtime must not advance",
    );
  });

  test("P1-10: syncDockSpinner starts no timer at all without an attached TUI", async () => {
    const runtime = new SessionRuntime();
    runtime.isRunning = true;
    let cleanups = 0;
    let timers = 0;
    let ticks = 0;
    const originalCleanup = runtime.cleanupTimers.bind(runtime);
    runtime.cleanupTimers = () => { cleanups += 1; originalCleanup(); };
    runtime.setSpinnerTimer = () => { timers += 1; };

    assert.equal(runtime.hasTui(), false);
    syncDockSpinner(runtime, () => { ticks += 1; });
    assert.ok(cleanups >= 1, "cleanup must still run on the no-TUI path");
    assert.equal(timers, 0, "no timer may be registered without a TUI");
    await new Promise<void>(resolve => setTimeout(resolve, 150));
    assert.equal(ticks, 0, "the onTick callback must never fire in rpc/print/json mode");
  });

  test("syncDockSpinner runs at 100ms while running and clears itself when idle", async () => {
    class SpinnerRuntime extends SessionRuntime {
      private current: OrchestratorState;
      constructor(initial: OrchestratorState) {
        super();
        this.current = initial;
      }
      override getState(): OrchestratorState {
        return this.current;
      }
      setCurrent(next: OrchestratorState): void {
        this.current = next;
      }
    }

    const runtime = new SpinnerRuntime(makeState({ role: "planner" }));
    let renders = 0;
    let ticks = 0;
    let capturedTimer: ReturnType<typeof setInterval> | null = null;
    const originalSetTimer = runtime.setSpinnerTimer.bind(runtime);
    runtime.setSpinnerTimer = (timer) => { capturedTimer = timer; originalSetTimer(timer); };
    runtime.attachTui({ requestRender: () => { renders += 1; } });
    runtime.isRunning = true;
    syncDockSpinner(runtime, () => { ticks += 1; });

    // P1-10: the 100ms timer must not keep the Node process alive.
    assert.ok(capturedTimer !== null, "a TUI runtime must register one timer");
    const timer = capturedTimer as NodeJS.Timeout;
    assert.equal(typeof timer.unref, "function");
    assert.equal(timer.hasRef?.(), false, "spinner timer must be unref'd");
    try {
      await new Promise<void>(resolve => setTimeout(resolve, 250));
      assert.ok(renders >= 2, `expected repeated repaints, got ${renders}`);
      assert.ok(ticks >= 2, `expected repeated ticks, got ${ticks}`);
      // P2-4(3): every tick advances the frame shared with running cards.
      assert.ok(runtime.spinnerTick >= 2, `expected spinner frames, got ${runtime.spinnerTick}`);

      runtime.isRunning = false;
      syncDockSpinner(runtime);
      const stopped = renders;
      await new Promise<void>(resolve => setTimeout(resolve, 250));
      assert.equal(renders, stopped, "idle runtime must stop the timer");
    } finally {
      runtime.cleanupTimers();
      runtime.detachTui();
    }
  });
});

// ---------------------------------------------------------------------------
// Mount contract (single aboveEditor widget, tui capture, safe dispose)
// ---------------------------------------------------------------------------

interface RecordedMount {
  readonly key: string;
  readonly factory: unknown;
  readonly options: unknown;
}

type WidgetFactory = (
  tui: { requestRender(): void },
  theme: TuiStyleTheme,
) => { render(width: number): string[]; dispose?(): void };

function fakeMountRuntime(): { ctx: { ui: { setWidget(...args: unknown[]): void } }; mounts: RecordedMount[] } {
  const mounts: RecordedMount[] = [];
  const ctx = {
    ui: {
      setWidget(key: string, factory: unknown, options?: unknown): void {
        mounts.push({ key, factory, options });
      },
    },
  };
  return { ctx, mounts };
}

describe("dock.ts - mount contract", () => {
  test("uses exactly the orchestrator:dock key and aboveEditor placement", () => {
    const { ctx, mounts } = fakeMountRuntime();
    const runtime = new SessionRuntime();
    ensureDockMounted(ctx as unknown as Parameters<typeof ensureDockMounted>[0], runtime);
    assert.equal(mounts.length, 1);
    assert.equal(mounts[0]!.key, DOCK_WIDGET_KEY);
    assert.deepEqual(mounts[0]!.options, { placement: "aboveEditor" });
    assert.equal(typeof mounts[0]!.factory, "function");
  });

  test("factory captures tui, renders 0 rows while inactive, and detaches on dispose", () => {
    const { ctx, mounts } = fakeMountRuntime();
    const runtime = new SessionRuntime();
    ensureDockMounted(ctx as unknown as Parameters<typeof ensureDockMounted>[0], runtime);

    let renders = 0;
    const tui = { requestRender: () => { renders += 1; } };
    const factory = mounts[0]!.factory as WidgetFactory;
    const component = factory(tui, theme);

    assert.deepEqual(component.render(140), [], "inactive dock is 0 rows");
    runtime.requestRender();
    assert.equal(renders, 1, "runtime must use the captured tui proxy");

    component.dispose?.();
    runtime.requestRender();
    assert.equal(renders, 1, "dispose must detach the tui proxy");
    assert.equal(component.render(140).length, 0);
  });

  test("P2-4: the mounted dock reads maxReviewRounds from the effective config", () => {
    const store = {
      load: () => ({
        config: { ...DEFAULT_ORCHESTRATOR_CONFIG, maxReviewRounds: 5 },
        revision: null,
      }),
    } as unknown as ConfigStore;
    const runtime = new SessionRuntime({ configStore: store });
    runtime.getState = () => makeState({
      role: "planner",
      reason: "review",
      reviewRound: 1,
    });
    const { ctx, mounts } = fakeMountRuntime();
    ensureDockMounted(
      { ...ctx, cwd: "/workspace/project" } as unknown as Parameters<typeof ensureDockMounted>[0],
      runtime,
    );
    const factory = mounts[0]!.factory as WidgetFactory;
    const component = factory({ requestRender: () => {} }, theme);
    const text = plain(component.render(140)[0]!);
    assert.ok(text.includes("Review 1/5"), text);
    assert.ok(!text.includes("Review 1/2"), text);
    component.dispose?.();
  });
});
