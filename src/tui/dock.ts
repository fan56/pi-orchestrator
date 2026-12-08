/**
 * Single-line orchestrator status dock (WP-11b).
 *
 * The dock is mounted exclusively through
 * `ctx.ui.setWidget("orchestrator:dock", factory, { placement: "aboveEditor" })`.
 * It never touches `setFooter`, `setEditorComponent`, `belowEditor` or
 * `setStatus`, so it coexists with `pi-powerline-footer` and `pi-think-panel`.
 *
 * `buildDockLine()` is a pure, theme-injectable layout function: it returns
 * `null` while inactive (strict 0 rows) and exactly one ANSI-safe line whose
 * visible width never exceeds the requested `width`. The line is a full-width
 * theme-background band (a role-accent prefix, a reserved right blank column,
 * and text clipped to the remaining cells). All plain text is clipped with the
 * WP-11a helpers BEFORE any semantic style is applied (architecture §6 iron
 * rule), so a narrow terminal never shows a broken escape sequence.
 *
 * No module-level mutable state: the spinner timer, frame counter and TUI
 * proxy all live on the runtime / component / widget-factory closure.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";

import { MAX_REVIEW_ROUNDS } from "../core/types.ts";
import type { OrchestratorState, PhaseTodoItem } from "../core/types.ts";
import { formatQuota, quotaLevel, quotaResetIn } from "../core/quota.ts";
import type { QuotaWindow } from "../core/quota.ts";
import type { SessionRuntime } from "../runtime/session-runtime.ts";
import { clipPlain, displayWidth } from "./text.ts";
import {
  dimStyle,
  dockBgStyle,
  errorStyle,
  executorStyle,
  plannerStyle,
  plainStyleTheme,
  secondaryStyle,
  warningStyle,
  type SemanticStyle,
  type TuiStyleTheme,
} from "./theme.ts";

// ---------------------------------------------------------------------------
// Public constants
// ---------------------------------------------------------------------------

/** Stable widget key, isolated from `think-panel:viewport` and other widgets. */
export const DOCK_WIDGET_KEY = "orchestrator:dock" as const;

/** Braille spinner, 10 frames at 100ms (architecture §6.1). */
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_INTERVAL_MS = 100;
const SEGMENT_GAP = "  ";

type DockTier = "full" | "compact" | "tight" | "micro";

interface DockSegment {
  readonly text: string;
  readonly style: SemanticStyle;
}

function tierOf(width: number): DockTier {
  if (width >= 106) return "full";
  if (width >= 80) return "compact";
  if (width >= 40) return "tight";
  return "micro";
}

function isReviewReason(reason: OrchestratorState["reason"]): boolean {
  return reason === "review" || reason === "progress" || reason === "tool-failures";
}

function completedTodos(state: OrchestratorState): { readonly done: number; readonly total: number } {
  const todos: readonly PhaseTodoItem[] =
    state.sessionTodos.length > 0 ? state.sessionTodos : (state.activeCard?.card.todos ?? []);
  let done = 0;
  for (const todo of todos) {
    if (todo.status === "completed") done += 1;
  }
  return { done, total: todos.length };
}

function shortModelName(model: string): string {
  const tail = model.split("/").at(-1) ?? model;
  return tail === "" ? model : tail;
}

function plainOf(segments: readonly DockSegment[]): string {
  return segments.map(segment => segment.text).join(SEGMENT_GAP);
}

function paintOf(segments: readonly DockSegment[], theme: TuiStyleTheme): string {
  return segments.map(segment => segment.style(theme, segment.text)).join(SEGMENT_GAP);
}

// ---------------------------------------------------------------------------
// Pure layout
// ---------------------------------------------------------------------------

export interface DockLineParams {
  readonly state: OrchestratorState;
  /** Exact line budget in terminal columns. */
  readonly width: number;
  /** Defaults to `state.running`; `reason === "done"` always forces idle. */
  readonly isRunning?: boolean;
  readonly spinnerFrame?: number;
  /** Injectable for unit tests; defaults to the ANSI-free identity theme. */
  readonly theme?: TuiStyleTheme;
  readonly maxReviewRounds?: number;
  /**
   * Quota chip windows (from `QuotaService`). Absent/empty = no chip; the
   * chip renders beside the routed model on full/compact tiers only and is
   * colored by `quotaLevel` (err <10, warn 10–20, ok above).
   */
  readonly quotaWindows?: readonly QuotaWindow[];
  /** Injected clock for the reset tooltip (`quotaResetIn`); defaults to now. */
  readonly now?: number;
}

/**
 * Build the dock's single line. Returns `null` for an inactive session, which
 * the component maps to `[]` (strict 0 rows). The returned line is guaranteed
 * `visibleWidth(line) <= width` and contains no partial ANSI sequence.
 */
export function buildDockLine(params: DockLineParams): string | null {
  const state = params.state;
  if (state.role === null) return null;

  const width = Number.isFinite(params.width) ? Math.max(0, Math.floor(params.width)) : 0;
  if (width === 0) return "";

  // One role-accent prefix column plus its separator on wider screens, and one
  // reserved blank column at the right end. The remaining cells hold the text.
  const accentWidth = width >= 12 ? 2 : 0;
  const inner = Math.max(0, width - accentWidth - 1);
  const tier = tierOf(width);
  const theme = params.theme ?? plainStyleTheme();
  const running = (params.isRunning ?? state.running) && state.reason !== "done";
  const doneIdle = !running && state.reason === "done";

  const frameParam = params.spinnerFrame ?? 0;
  const frameIndex = Number.isFinite(frameParam)
    ? Math.abs(Math.trunc(frameParam)) % SPINNER_FRAMES.length
    : 0;
  const glyph = SPINNER_FRAMES[frameIndex] ?? SPINNER_FRAMES[0]!;

  // Role badge: full title on wide screens, short label everywhere else.
  const roleText =
    tier === "full"
      ? state.role === "planner" ? "Planner" : "Executor"
      : state.role === "planner" ? "Plan" : "Exec";
  const roleStyle: SemanticStyle = state.role === "planner" ? plannerStyle : executorStyle;
  const accent = accentWidth === 0 ? "" : roleStyle(theme, "▌ ");

  // Run indicator: spinner frame / completion tick / idle bullet.
  const runText =
    tier === "micro"
      ? running ? glyph : doneIdle ? "✓" : "●"
      : running ? `${glyph} Running` : doneIdle ? "✓ Done" : "● Idle";
  const runStyle: SemanticStyle = running
    ? secondaryStyle
    : doneIdle ? executorStyle : dimStyle;

  // Task badge: todo progress -> review round -> phase hint.
  const roundsParam = params.maxReviewRounds;
  const maxRounds =
    typeof roundsParam === "number" && Number.isFinite(roundsParam)
      ? Math.max(1, Math.floor(roundsParam))
      : MAX_REVIEW_ROUNDS.default;
  const { done, total } = completedTodos(state);
  let taskText: string;
  let taskStyle: SemanticStyle;
  if (total > 0) {
    taskText = tier === "full" ? `☑ Tasks ${done}/${total}` : `☑ ${done}/${total}`;
    taskStyle = secondaryStyle;
  } else if (isReviewReason(state.reason)) {
    taskText =
      tier === "full" || tier === "compact"
        ? `↺ Review ${state.reviewRound}/${maxRounds}`
        : `↺ ${state.reviewRound}/${maxRounds}`;
    taskStyle = warningStyle;
  } else if (state.plan !== null) {
    taskText = tier === "full" ? "✓ Plan ready" : tier === "micro" ? "✓" : "✓ Ready";
    taskStyle = executorStyle;
  } else {
    taskText =
      tier === "full" || tier === "compact" ? "◷ Planning" : tier === "micro" ? "◷" : "◷ Plan";
    taskStyle = dimStyle;
  }

  const left: DockSegment[] = [
    { text: roleText, style: roleStyle },
    { text: runText, style: runStyle },
    { text: taskText, style: taskStyle },
  ];
  if (tier === "full" || tier === "compact") {
    left.push({
      text: `Tools ${state.sessionActivity.toolCalls}`,
      style: state.sessionActivity.toolFailures > 0 ? errorStyle : secondaryStyle,
    });
    if (tier === "full") {
      const steps = state.sessionSteps > 0 ? state.sessionSteps : state.turnSteps;
      left.push({ text: `${steps} steps`, style: secondaryStyle });
    }
  }

  // Right-aligned routed model + effort; tight tiers keep only the short model.
  const model = state.selection?.model ?? "";
  const effort = state.selection?.effort ?? "";
  const modelBudget =
    tier === "full" ? 32
      : tier === "compact" ? 24
        : tier === "tight" ? 18
          : Math.max(4, width - 14);
  const modelDisplay =
    model === ""
      ? "not configured"
      : tier === "tight" || tier === "micro" ? shortModelName(model) : model;
  const modelText = clipPlain(modelDisplay, modelBudget);
  const right: DockSegment[] = [];
  if (tier === "full" || tier === "compact") {
    const effortLabel = effort === "" ? "default" : effort;
    right.push({ text: `${modelText} · ⚡ ${effortLabel}`, style: secondaryStyle });
    // Quota chip (0.2.0): only when windows exist (config off = the service
    // answers empty and the chip vanishes). Text `5h 70% | W 9%`, colored by
    // the worst remaining window; a reset tooltip is folded into the text
    // budget when both fit.
    const windows = params.quotaWindows ?? [];
    if (windows.length > 0) {
      const level = quotaLevel(windows);
      const levelStyle: SemanticStyle = level === "err" ? errorStyle : level === "warn" ? warningStyle : executorStyle;
      const reset = quotaResetIn(windows, params.now ?? Date.now());
      const quotaBody = reset === "" ? formatQuota(windows) : `${formatQuota(windows)} · ${reset}`;
      right.push({ text: clipPlain(`◈ ${quotaBody}`, 30), style: levelStyle });
    }
  } else if (model !== "") {
    right.push({ text: modelText, style: dimStyle });
  }

  const leftPlain = plainOf(left);
  const rightPlain = plainOf(right);
  const leftWidth = displayWidth(leftPlain);
  const rightWidth = displayWidth(rightPlain);

  let body: string;
  if (leftWidth + 1 + rightWidth <= inner) {
    body = paintOf(left, theme) + " ".repeat(inner - leftWidth - rightWidth) + paintOf(right, theme);
  } else {
    // Narrow fallback: drop metrics/effort, clip the essential plain text
    // whole, then style the clipped result (never cut an ANSI sequence).
    const core = `${roleText} ${runText} ${taskText}`;
    const combined = rightPlain === "" ? core : `${core} ${rightPlain}`;
    body = secondaryStyle(theme, clipPlain(combined, inner));
  }

  // Pad to exactly `inner` cells, then add the reserved right blank column and
  // the role accent. `theme.fg`/`theme.bold` close with 39/22 (never 0), so the
  // whole band can safely be wrapped in one `bg` that ends with a 49 reset.
  const band = `${accent}${body}${" ".repeat(Math.max(0, inner - displayWidth(body)))} `;
  return dockBgStyle(theme, band);
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export interface OrchestratorDockOptions {
  readonly getState: () => OrchestratorState;
  readonly getRunning: () => boolean;
  readonly getTheme: () => TuiStyleTheme;
  /** P2-4: effective `maxReviewRounds` for the current workspace (when mounted). */
  readonly getMaxReviewRounds?: () => number | undefined;
  /** Quota chip windows; absent = no chip. Read per frame (never cached here). */
  readonly getQuotaWindows?: () => readonly QuotaWindow[] | undefined;
}

/** The `aboveEditor` widget component; stateless per frame except the spinner. */
export class OrchestratorDock implements Component {
  private readonly getState: () => OrchestratorState;
  private readonly getRunning: () => boolean;
  private readonly getTheme: () => TuiStyleTheme;
  private readonly getMaxReviewRounds?: () => number | undefined;
  private readonly getQuotaWindows?: () => readonly QuotaWindow[] | undefined;
  private spinnerFrame = 0;

  constructor(options: OrchestratorDockOptions) {
    this.getState = options.getState;
    this.getRunning = options.getRunning;
    this.getTheme = options.getTheme;
    this.getMaxReviewRounds = options.getMaxReviewRounds;
    this.getQuotaWindows = options.getQuotaWindows;
  }

  /** Stateless per frame: state and theme are read through the getters. */
  invalidate(): void {
    /* no cached layout to invalidate */
  }

  render(width: number): string[] {
    const line = buildDockLine({
      state: this.getState(),
      width,
      isRunning: this.getRunning(),
      spinnerFrame: this.spinnerFrame,
      theme: this.getTheme(),
      // P2-4: display the effective configured cap instead of the hardcoded 2.
      maxReviewRounds: this.getMaxReviewRounds?.(),
      quotaWindows: this.getQuotaWindows?.(),
    });
    return line === null ? [] : [line];
  }

  /** Advance one spinner frame while running; returns whether it changed. */
  tick(): boolean {
    const state = this.getState();
    if (state.role === null || !(this.getRunning() && state.reason !== "done")) return false;
    this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
    return true;
  }

  resetSpinner(): void {
    this.spinnerFrame = 0;
  }
}

// ---------------------------------------------------------------------------
// Spinner timer / mount
// ---------------------------------------------------------------------------

/**
 * Runtime-local view: `ensureDockMounted` installs the tick of its currently
 * mounted dock here so a later `syncDockSpinner(runtime)` (from the extension
 * factory's `before_agent_start` handler) can drive that same dock instance.
 * Stored on the instance, never at module scope.
 */
interface SpinnerRuntimeView extends SessionRuntime {
  dockSpinnerTick?: () => void;
}

/**
 * Keep one 100ms spinner timer while the runtime is running. Each call safely
 * replaces the previous timer, and an idle runtime leaves none behind.
 * `onTick` (supplied by the widget factory) advances the dock's frame; when it
 * is omitted the frame tick installed by `ensureDockMounted` is used instead.
 */
export function syncDockSpinner(runtime: SessionRuntime, onTick?: () => void): void {
  runtime.cleanupTimers();
  // P1-10: rpc/print/json modes have no attached TUI. Never start an interval
  // there: it would repaint nothing and keep the process alive.
  if (!runtime.hasTui()) return;
  const state = runtime.getState();
  if (!runtime.isRunning || state.role === null || state.reason === "done") return;
  const advance = onTick ?? (runtime as SpinnerRuntimeView).dockSpinnerTick;
  const timer = setInterval(() => {
    // P2-4(3): the shared frame drives both the dock and every running card.
    runtime.advanceSpinnerTick();
    advance?.();
    runtime.requestRender();
  }, SPINNER_INTERVAL_MS);
  // P1-10: a spinner must not prevent Node from exiting.
  (timer as NodeJS.Timeout).unref?.();
  runtime.setSpinnerTimer(timer);
}

/** The minimal slice of `ExtensionContext` required to mount the dock. */
export type DockMountContext = Pick<ExtensionContext, "ui" | "cwd">;

/**
 * Mount the single-line dock above the editor. The factory captures the stable
 * `tui` proxy into the runtime, and `dispose()` clears the timer and detaches
 * it. No other `ctx.ui` slot is written. `getQuotaWindows` (optional) reads
 * the QuotaService snapshot per frame; when omitted the chip never renders.
 */
export function ensureDockMounted(
  ctx: DockMountContext,
  runtime: SessionRuntime,
  getQuotaWindows?: () => readonly QuotaWindow[] | undefined,
): void {
  // P2-4: resolve the effective config lazily per frame so config edits are
  // reflected without remounting the widget.
  const cwd = ctx.cwd ?? "";
  ctx.ui.setWidget(
    DOCK_WIDGET_KEY,
    (tui: TUI, theme) => {
      runtime.attachTui(tui);
      const dock = new OrchestratorDock({
        getState: () => runtime.getState(),
        getRunning: () => runtime.isRunning,
        getTheme: () => theme,
        getMaxReviewRounds: () => runtime.getEffectiveConfig(cwd).maxReviewRounds,
        ...(getQuotaWindows !== undefined ? { getQuotaWindows: () => getQuotaWindows() } : {}),
      });
      const view = runtime as SpinnerRuntimeView;
      view.dockSpinnerTick = () => {
        dock.tick();
      };
      syncDockSpinner(runtime);
      return {
        invalidate: (): void => dock.invalidate(),
        render: (width: number): string[] => dock.render(width),
        dispose: (): void => {
          dock.resetSpinner();
          view.dockSpinnerTick = undefined;
          runtime.cleanupTimers();
          runtime.detachTui();
        },
      };
    },
    { placement: "aboveEditor" },
  );
}
