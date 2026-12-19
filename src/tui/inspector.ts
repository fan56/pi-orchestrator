/**
 * Three-tab scrollable Inspector overlay for `/orchestrator view` (WP-13).
 *
 * The overlay is rendered through the public `ExtensionUIContext.custom()`
 * API. It does not go through the Pi layout manager, so the component owns a
 * scroll viewport, clips every line to its column budget and draws its own
 * scrollbar indicator. All state lives inside the component factory closure:
 * there is no module-level mutable state (ADR-0001 / WP-07 contract).
 *
 * Iron rule: plain text is flattened/wrapped/clipped BEFORE any ANSI styling
 * is applied, so a line never exceeds the width and never ends in a broken
 * escape sequence. All user-facing copy is English.
 */

import {
  Key,
  matchesKey,
} from "@earendil-works/pi-tui";
import type {
  Component,
  Focusable,
  OverlayHandle,
  TUI,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
  OrchestratorBannerEntry,
  OrchestratorCardEntry,
  OrchestratorPhaseCardEntry,
  OrchestratorRole,
} from "../core/types.ts";
import type { SessionRuntime } from "../runtime/session-runtime.ts";
import { isDurableHost, reviewContinuationBudget } from "../runtime/continuation-budget.ts";
import { clipAndColor, clipPlain, displayWidth, flattenMarkdown, formatClock, formatDuration, wrapLine } from "./text.ts";
import type { SemanticStyle, TuiStyleTheme } from "./theme.ts";
import { bold, dimStyle, fg, textStyle } from "./theme.ts";

// ---------------------------------------------------------------------------
// Public contracts (immutable module constants only)
// ---------------------------------------------------------------------------

/** Fixed three-tab information architecture; Tab 3 title is P2-4. */
export const INSPECTOR_TAB_TITLES = [
  "Plan & Notes",
  "Phase Replies",
  "Handoff & Phase Timeline",
] as const;

/** Exact empty-state copy shown on every tab when nothing was recorded. */
export const INSPECTOR_EMPTY_STATE =
  "No orchestration activity yet. Run /orchestrator on to get started.";

export interface InspectorTabSnapshot {
  readonly title: string;
  /** ANSI-free plain lines. Wrapped to `width` when a positive width is given. */
  lines: string[];
}

/** The only slice of `ExtensionContext` this overlay needs. */
export type InspectorContext = Pick<ExtensionContext, "ui">;

interface InspectorComponent extends Component, Focusable {
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  dispose(): void;
}

const WHEEL_LINES = 3;
const CACHE_SLOTS = 4;

/** Cached frame plus its line count, restored on a hit so scrolling stays correct. */
interface InspectorCacheEntry {
  readonly lines: string[];
  readonly lineCount: number;
}

const titleStyle: SemanticStyle = (theme, text) =>
  bold(theme, fg(theme, "accent", text));
const activeTabStyle: SemanticStyle = (theme, text) =>
  bold(theme, fg(theme, "accent", text));
const inactiveTabStyle: SemanticStyle = (theme, text) =>
  fg(theme, "dim", text);
const ruleStyle: SemanticStyle = (theme, text) =>
  fg(theme, "borderMuted", text);

// ---------------------------------------------------------------------------
// Pure snapshot helpers
// ---------------------------------------------------------------------------

function roleLabel(role: OrchestratorRole | null): string {
  if (role === "planner") return "Planner";
  if (role === "executor") return "Executor";
  return "Inactive";
}

function isPhaseCard(card: OrchestratorCardEntry): card is OrchestratorPhaseCardEntry {
  return card.kind === "phase";
}

function isBanner(card: OrchestratorCardEntry): card is OrchestratorBannerEntry {
  return card.kind === "banner";
}

/** Flatten Markdown line by line, keeping source indentation for code blocks. */
function markdownLines(text: string): string[] {
  const result: string[] = [];
  for (const raw of text.split(/\r\n|\r|\n/)) {
    if (/^\s*(?:```|~~~)/.test(raw)) continue;
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(raw)) continue;
    const indent = /^[ \t]*/.exec(raw)?.[0] ?? "";
    const flat = flattenMarkdown(raw);
    result.push(flat === "" ? "" : `${indent}${flat}`);
  }
  while (result.length > 0 && result[result.length - 1] === "") result.pop();
  return result;
}

function wrapSnapshot(lines: readonly string[], width: number): string[] {
  if (!(width > 0)) return [...lines];
  const out: string[] = [];
  for (const line of lines) {
    if (line === "") out.push("");
    else out.push(...wrapLine(line, width));
  }
  return out;
}

function hasActivity(runtime: SessionRuntime): boolean {
  const state = runtime.getState();
  return (
    state.role !== null ||
    state.history.length > 0 ||
    runtime.getCardsInOrder().length > 0 ||
    (state.plan !== null && state.plan.trim() !== "") ||
    (state.notes !== null && state.notes.trim() !== "") ||
    state.sessionSteps > 0
  );
}

/**
 * Build an immutable snapshot of the three tabs from the live runtime.
 *
 * `width` is optional: pass a positive column budget to get pre-wrapped lines
 * (handy for offline tests). The overlay itself calls `wrapLine` at render
 * width, so the same snapshot stays correct after a terminal resize.
 */
export function buildInspectorTabs(
  runtime: SessionRuntime,
  width = 0,
): InspectorTabSnapshot[] {
  if (!hasActivity(runtime)) {
    return INSPECTOR_TAB_TITLES.map(title => ({ title, lines: [INSPECTOR_EMPTY_STATE] }));
  }

  const state = runtime.getState();
  const cards = runtime.getCardsInOrder();

  // Tab 1: Plan & Notes -----------------------------------------------------
  const planLines: string[] = [];
  if (state.plan !== null && state.plan.trim() !== "") {
    planLines.push(...markdownLines(state.plan));
    if (state.planTruncated) {
      planLines.push("(Plan was truncated at the configured character limit.)");
    }
  } else {
    planLines.push("No plan recorded for this phase.");
  }
  const planTab: string[] = [
    `Role: ${roleLabel(state.role)}  |  Review round: ${state.reviewRound}`,
    "",
    "Plan",
    ...planLines,
  ];
  if (state.notes !== null && state.notes.trim() !== "") {
    planTab.push("", "Review Notes", ...markdownLines(state.notes));
  }
  // Architecture §6.4: Todo checklist (session-wide, not just the open card).
  if (state.sessionTodos.length > 0) {
    planTab.push("", "Session Todos");
    for (const todo of state.sessionTodos) {
      const mark = todo.status === "completed" ? "☑" : "☐";
      planTab.push(`  ${mark} ${todo.no}. ${todo.text.replace(/\s+/g, " ").trim()}`);
    }
  }

  // Tab 2: Phase Replies ----------------------------------------------------
  const repliesTab: string[] = ["Phase Replies"];
  let phaseNo = 0;
  let summaryCount = 0;
  for (const card of cards) {
    if (isPhaseCard(card)) {
      phaseNo += 1;
      const when = formatClock(card.closeTime ?? card.time);
      const suffix = when === "" ? "" : `  |  ${when}`;
      repliesTab.push(
        "",
        `Phase ${phaseNo} - ${roleLabel(card.role)} - ${card.reason}${suffix}`,
      );
      for (const batch of card.card.asks) {
        for (const item of batch.items) {
          const answer = item.answer ?? (item.status === "pending" ? "pending" : item.status);
          repliesTab.push(`  ? ${item.question}  ->  ${answer}`);
        }
      }
      if (card.card.replies.length === 0) {
        repliesTab.push("  (no replies recorded for this phase)");
      } else {
        for (const reply of card.card.replies) repliesTab.push(...markdownLines(reply.text));
      }
    } else if (isBanner(card)) {
      summaryCount += 1;
      const when = formatClock(card.time);
      const suffix = when === "" ? "" : `  |  ${when}`;
      repliesTab.push(
        "",
        `Final Summary${card.aborted ? " (aborted)" : ""}${suffix}`,
        ...markdownLines(card.summary === "" ? "(no summary recorded)" : card.summary),
      );
    }
  }
  if (phaseNo === 0 && summaryCount === 0) repliesTab.push("", "No phase replies recorded yet.");

  // Tab 3: Handoff & Phase Timeline ----------------------------------------
  // P0-2: associate by the role entry's id. Timestamp matching is only a
  // fallback for older records without `entryId` (same-ms / zero-time collision).
  const byId = new Map<string, OrchestratorCardEntry>();
  const byTime = new Map<number, OrchestratorCardEntry>();
  for (const card of cards) {
    byId.set(card.entryId, card);
    if (!byTime.has(card.time)) byTime.set(card.time, card);
  }
  const handoffs = state.history.filter(item => item.reason === "handoff").length;
  const timelineTab: string[] = [
    "Handoff & Phase Timeline",
    `Phase transitions: ${state.phaseTransitions}`,
    `Turn stats: steps=${state.turnSteps}  tools=${state.activity.toolCalls}` +
      `  failures=${state.activity.toolFailures}  think=${state.activity.reasoningBlocks}`,
    `Session stats: steps=${state.sessionSteps}  tools=${state.sessionActivity.toolCalls}` +
      `  failures=${state.sessionActivity.toolFailures}  handoffs=${handoffs}`,
  ];
  // Host-dependent tail (C-11): observed values only, never guessed from the
  // host name (`isDurableHost` reads the env fresh on every call).
  const durable = isDurableHost(process.env);
  if (durable) timelineTab.push("Host: pi-durable-tui");
  timelineTab.push(
    runtime.toolRendererEngaged
      ? "Tool folding: engaged"
      : "Tool folding: not engaged (host renders tool rows)",
  );
  const continuationBudget = reviewContinuationBudget({
    used: runtime.chainContinues,
    queuedInputs: runtime.queuedInputsInChain,
    durable,
  });
  if (continuationBudget !== Number.POSITIVE_INFINITY) {
    timelineTab.push(`Continuations: ${runtime.chainContinues}/${continuationBudget}`);
  }
  // Architecture §6.4: current-turn tool frequency, most-called first.
  const byTool = Object.entries(state.activity.byTool)
    .filter(([, count]) => Number.isFinite(count) && count > 0)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  if (byTool.length > 0) {
    timelineTab.push("Tools by calls:");
    for (const [name, count] of byTool) timelineTab.push(`  ${name}: ${count}`);
  }
  timelineTab.push("", "Timeline");
  if (state.history.length === 0) {
    timelineTab.push("No role transitions recorded yet.");
  } else {
    for (const item of state.history) {
      const card = (item.entryId === undefined ? undefined : byId.get(item.entryId)) ??
        (item.at > 0 ? byTime.get(item.at) : undefined);
      const steps = card?.phaseSteps ?? 0;
      const tools = card?.phase?.toolCalls ?? 0;
      const failures = card?.phase?.toolFailures ?? 0;
      const durationMs =
        card === undefined || card.kind !== "banner" && card.closeTime === null
          ? null
          : card.kind === "banner"
            ? card.durationMs
            : (card.closeTime as number) - card.time;
      const duration =
        typeof durationMs === "number" && durationMs > 0
          ? `  duration=${formatDuration(durationMs)}`
          : "";
      const when = formatClock(item.at);
      timelineTab.push(
        `${when === "" ? "--:--:--" : when}  ${roleLabel(item.role)}  ${item.reason}` +
          `  steps=${steps}  tools=${tools}  failures=${failures}${duration}`,
      );
    }
  }

  return [
    { title: INSPECTOR_TAB_TITLES[0], lines: wrapSnapshot(planTab, width) },
    { title: INSPECTOR_TAB_TITLES[1], lines: wrapSnapshot(repliesTab, width) },
    { title: INSPECTOR_TAB_TITLES[2], lines: wrapSnapshot(timelineTab, width) },
  ];
}

// ---------------------------------------------------------------------------
// Overlay component (all mutable state lives in this closure)
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function viewportRows(tui: TUI): number {
  const rows = tui.terminal?.rows;
  return typeof rows === "number" && Number.isFinite(rows) && rows > 0 ? rows : 24;
}

function createInspectorComponent(
  runtime: SessionRuntime,
  theme: TuiStyleTheme,
  tui: TUI,
  done: () => void,
): InspectorComponent {
  let activeTab = 0;
  let scrollTop = 0;
  let lineCount = 0;
  let bodyRows = 2;
  let settled = false;
  const widthCache = new Map<string, InspectorCacheEntry>();

  const requestRender = (): void => {
    try {
      tui.requestRender();
    } catch {
      // Rendering is best-effort; never let a TUI error break the overlay.
    }
  };

  const finish = (): void => {
    if (settled) return;
    settled = true;
    done();
  };

  const switchTab = (index: number): void => {
    const next = ((index % INSPECTOR_TAB_TITLES.length) + INSPECTOR_TAB_TITLES.length) %
      INSPECTOR_TAB_TITLES.length;
    if (next === activeTab) return;
    activeTab = next;
    scrollTop = 0;
    requestRender();
  };

  const scrollBy = (delta: number): void => {
    if (!Number.isFinite(delta) || delta === 0) return;
    const next = clamp(scrollTop + delta, 0, Math.max(0, lineCount - bodyRows));
    if (next === scrollTop) return;
    scrollTop = next;
    requestRender();
  };

  const tabBar = (outer: number): string => {
    const labels = INSPECTOR_TAB_TITLES.map((title, index) => `${index + 1}:${title}`);
    const plain = labels.join("  ");
    if (displayWidth(plain) > outer) return clipAndColor(plain, outer, s => inactiveTabStyle(theme, s));
    const parts = labels.map((label, index) =>
      index === activeTab ? activeTabStyle(theme, `[${label}]`) : inactiveTabStyle(theme, ` ${label} `),
    );
    const joined = parts.join("  ");
    return displayWidth(joined) <= outer ? joined : clipAndColor(plain, outer, s => inactiveTabStyle(theme, s));
  };

  const scrollbarChar = (row: number): string => {
    if (lineCount <= bodyRows) return "";
    const thumbStart = Math.round((scrollTop / lineCount) * bodyRows);
    const thumbEnd = Math.max(
      thumbStart + 1,
      Math.round(((scrollTop + bodyRows) / lineCount) * bodyRows),
    );
    return row >= thumbStart && row < thumbEnd ? "#" : "|";
  };

  const render = (width: number): string[] => {
    const outer = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
    if (outer === 0) return [];
    const wrap = Math.max(0, outer - 2);

    const budget = Math.max(8, Math.floor(viewportRows(tui) * 0.85) - 6);
    bodyRows = Math.max(2, budget - 5);

    // P2-5(1): hit the cache BEFORE building tabs / wrapping any line, so a
    // frame with no state change costs no relayout. `bodyRows` is in the key so
    // a vertical terminal resize invalidates the previous height's frame.
    const keyOf = (top: number): string =>
      `${outer}|${bodyRows}|${runtime.cardRevision}|${activeTab}|${top}`;
    const hit = widthCache.get(keyOf(scrollTop));
    if (hit !== undefined) {
      lineCount = hit.lineCount;
      return hit.lines;
    }

    // Fresh snapshot on every cache miss: live cards / notes changes are seen.
    const tabs = buildInspectorTabs(runtime);
    const snapshot = tabs[activeTab] ?? tabs[0]!;
    const wrapped: string[] = [];
    for (const line of snapshot.lines) {
      if (line === "") wrapped.push("");
      else wrapped.push(...wrapLine(line, wrap));
    }
    const contentWidth = wrap >= 2 ? wrap - 1 : wrap;
    const content = wrapped.map(line => clipPlain(line, contentWidth));
    lineCount = content.length;
    scrollTop = clamp(scrollTop, 0, Math.max(0, lineCount - bodyRows));

    const finalKey = keyOf(scrollTop);
    const clampedHit = widthCache.get(finalKey);
    if (clampedHit !== undefined) {
      lineCount = clampedHit.lineCount;
      return clampedHit.lines;
    }

    const body: string[] = [];
    const visible = content.slice(scrollTop, scrollTop + bodyRows);
    while (visible.length < bodyRows) visible.push("");
    for (let index = 0; index < visible.length; index += 1) {
      const plainLine = visible[index] ?? "";
      const marker = scrollbarChar(index);
      if (marker === "") {
        body.push(clipAndColor(plainLine, contentWidth, s => textStyle(theme, s)));
        continue;
      }
      // P2-5(2): fill the unused right-hand columns with spaces so the
      // scrollbar marker column is a straight line, not a ragged edge.
      const padding = Math.max(0, contentWidth - displayWidth(plainLine));
      const padded = plainLine + " ".repeat(padding);
      body.push(
        `${clipAndColor(padded, contentWidth, s => textStyle(theme, s))}` +
        `${clipAndColor(marker, 1, s => ruleStyle(theme, s))}`,
      );
    }

    const range = lineCount > bodyRows
      ? `  ${scrollTop + 1}-${Math.min(lineCount, scrollTop + bodyRows)}/${lineCount}`
      : "";
    const footer = clipAndColor(
      `Tab/1-3: tabs  Up/Down or j/k: scroll  Home/End: jump  Esc/q: close${range}`,
      outer,
      s => dimStyle(theme, s),
    );
    const lines = [
      clipAndColor("Orchestrator Inspector", outer, s => titleStyle(theme, s)),
      tabBar(outer),
      clipAndColor("─".repeat(outer), outer, s => ruleStyle(theme, s)),
      ...body,
      "",
      footer,
    ];

    if (widthCache.size >= CACHE_SLOTS) widthCache.clear();
    widthCache.set(finalKey, { lines, lineCount });
    return lines;
  };

  const component: InspectorComponent = {
    focused: false,
    capturesViewportInput: true,
    render,

    handleInput: (data: string): void => {
      if (settled) return;
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc) || data.toLowerCase() === "q") {
        finish();
        return;
      }
      if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
        switchTab(activeTab + 1);
        return;
      }
      if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left) || data === "\x1b[Z") {
        switchTab(activeTab - 1);
        return;
      }
      if (matchesKey(data, "1")) { switchTab(0); return; }
      if (matchesKey(data, "2")) { switchTab(1); return; }
      if (matchesKey(data, "3")) { switchTab(2); return; }
      if (matchesKey(data, Key.up) || matchesKey(data, "k")) { scrollBy(-1); return; }
      if (matchesKey(data, Key.down) || matchesKey(data, "j")) { scrollBy(1); return; }
      if (matchesKey(data, Key.pageUp) || matchesKey(data, "[")) { scrollBy(-bodyRows); return; }
      if (matchesKey(data, Key.pageDown) || matchesKey(data, "]")) { scrollBy(bodyRows); return; }
      if (matchesKey(data, "g") || matchesKey(data, Key.home)) { scrollBy(-lineCount); return; }
      if (data === "G" || matchesKey(data, Key.shift("g")) || matchesKey(data, Key.end)) {
        scrollBy(lineCount);
        return;
      }
    },

    handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
      if (event.type !== "wheel") return undefined;
      // 鼠标滚轮仅在 fullscreen 模式生效；regular 模式不开启鼠标上报，以键盘滚动为主
      // (Mouse wheel reporting is enabled only in fullscreen mode; in regular
      // mode the terminal owns the mouse, so keyboard scrolling is primary.)
      const delta = typeof event.wheelDelta === "number" && Number.isFinite(event.wheelDelta)
        ? event.wheelDelta
        : 0;
      scrollBy(delta * WHEEL_LINES);
      return { handled: true, render: true };
    },

    invalidate: (): void => {
      widthCache.clear();
    },

    dispose: (): void => {
      // No timers or subscriptions owned by this component.
    },
  };

  return component;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Open the three-tab Inspector overlay. An empty orchestration history is a
 * valid state: every tab then shows `INSPECTOR_EMPTY_STATE`.
 */
export function openInspector(ctx: InspectorContext, runtime: SessionRuntime): Promise<void> {
  return ctx.ui.custom<void>(
    (tui, theme, _keybindings, done) => createInspectorComponent(runtime, theme, tui, done),
    {
      overlay: true,
      overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" },
      onHandle: (overlayHandle: OverlayHandle): void => {
        try {
          overlayHandle.focus();
        } catch {
          // Overlay focus is best-effort; keyboard input still reaches the
          // custom component through the normal TUI focus path.
        }
      },
    },
  );
}
