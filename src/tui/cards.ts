/**
 * In-place Phase Card and compact Completion Banner entry renderers (WP-12).
 *
 * Only public extension APIs are used: `EntryRenderer` / `MessageRenderer`
 * signatures, the `Component` interface from `@earendil-works/pi-tui`, and the
 * `SessionRuntime` read/ensure methods. No host prototype, `tui.children` or
 * `chatContainer` access (ADR-0001).
 *
 * Iron rules applied throughout (architecture §6):
 *   1. Plain text is clipped with `truncateToWidth` (via `clipPlain`) BEFORE any
 *      ANSI style is applied, so no line exceeds its column budget and no escape
 *      sequence is ever cut in half.
 *   2. `CustomEntryComponent.rebuild()` prepends its own `Spacer(1)`, so a card
 *      must never emit a leading blank line.
 *   3. The returned Component caches nothing mutable: `render(width)` reads the
 *      latest card from the runtime on every call, and any line cache is bound
 *      to `(width, card.cardRevision, running ? runtime.spinnerTick : -1)` so
 *      `rebuild()` cannot show stale state while static cards still hit cache.
 */

import type { Component, MarkdownTheme } from "@earendil-works/pi-tui";
import { Markdown } from "@earendil-works/pi-tui";
import type {
  EntryRenderer,
  MessageRenderer,
} from "@earendil-works/pi-coding-agent";

import type {
  OrchestratorBannerEntry,
  OrchestratorCardEntry,
  OrchestratorPhaseCardEntry,
} from "../core/types.ts";
import type { SessionRuntime } from "../runtime/session-runtime.ts";
import {
  clipPlain,
  displayWidth,
  flattenMarkdown,
  formatClock,
  formatDuration,
} from "./text.ts";
import {
  abortedStyle,
  completionStyle,
  dimStyle,
  errorStyle,
  executorStyle,
  plannerStyle,
  secondaryStyle,
  textStyle,
  toolTitleStyle,
  type SemanticStyle,
  type TuiStyleTheme,
} from "./theme.ts";

// ---------------------------------------------------------------------------
// Constants (no mutable module state)
// ---------------------------------------------------------------------------

/** Two-column left accent bar: bar glyph + one space. */
const BAR = "┃ ";
/** Braille spinner, advanced by the shared `runtime.spinnerTick` (100ms). */
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
/** Hard cap on the Executor todo rows before the `+N more` placeholder. */
const MAX_TODOS = 8;
/** Hard cap on single-line reply previews. */
const MAX_REPLY_PREVIEWS = 2;

// ---------------------------------------------------------------------------
// Pure line builders (all plain text clipped before styling)
// ---------------------------------------------------------------------------

function innerWidth(width: number): number {
  return Number.isFinite(width) ? Math.max(0, Math.floor(width) - BAR.length) : 0;
}

function roleStyle(card: OrchestratorPhaseCardEntry): SemanticStyle {
  return card.role === "executor" ? executorStyle : plannerStyle;
}

/** Prefix one already-clipped content line with the two-column accent bar. */
function withBar(content: string, bar: SemanticStyle, theme: TuiStyleTheme): string {
  return `${bar(theme, BAR)}${content}`;
}

/**
 * Header content: title left, meta right with a dashed rule between them.
 * When both do not fit, fall back to a single clipped plain line.
 */
function headContent(title: string, meta: string, inner: number): string {
  const lead = `╭─ ${title}`;
  if (meta === "") return clipPlain(lead, inner);
  const right = ` ${meta}`;
  const used = displayWidth(lead) + displayWidth(right);
  if (used + 1 <= inner) {
    return `${lead}${"─".repeat(inner - used)}${right}`;
  }
  return clipPlain(`${lead} · ${meta}`, inner);
}

/** Bottom rule; a running card carries its spinner frame in the bottom-right. */
function bottomContent(inner: number, spinner: string): string {
  const tail = spinner === "" ? "" : ` ${spinner}`;
  const dashes = Math.max(0, inner - 1 - displayWidth(tail));
  return clipPlain(`╰${"─".repeat(dashes)}${tail}`, inner);
}

function nonEmpty(parts: readonly string[]): string[] {
  return parts.filter((part) => part !== "");
}

function metricParts(
  steps: number | null,
  phase: OrchestratorPhaseCardEntry["phase"] | OrchestratorBannerEntry["phase"],
): string[] {
  const values = [
    `${steps ?? 0} steps`,
    `${phase?.toolCalls ?? 0} tools`,
    `${phase?.toolFailures ?? 0} failures`,
  ];
  if (phase !== null && phase !== undefined) values.push(`${phase.reasoningBlocks} think`);
  return values;
}

// ---------------------------------------------------------------------------
// Sealed-card Markdown expansion (dsh-tui-pi 2.43.0 parity)
// ---------------------------------------------------------------------------

/**
 * Terminal-neutral Markdown theme: structural emphasis only (bold headings,
 * dimmed code) with no color dependencies on the host palette.
 */
const CARD_MARKDOWN_THEME: MarkdownTheme = {
  heading: (text) => `\x1b[1m${text}\x1b[22m`,
  link: (text) => text,
  linkUrl: (text) => `\x1b[2m${text}\x1b[22m`,
  code: (text) => `\x1b[2m${text}\x1b[22m`,
  codeBlock: (text) => `\x1b[2m${text}\x1b[22m`,
  codeBlockBorder: (text) => `\x1b[2m${text}\x1b[22m`,
  quote: (text) => `\x1b[2m${text}\x1b[22m`,
  quoteBorder: (text) => `\x1b[2m${text}\x1b[22m`,
  hr: (text) => `\x1b[2m${text}\x1b[22m`,
  listBullet: (text) => text,
  bold: (text) => `\x1b[1m${text}\x1b[22m`,
  italic: (text) => `\x1b[3m${text}\x1b[23m`,
  strikethrough: (text) => `\x1b[9m${text}\x1b[29m`,
  underline: (text) => `\x1b[4m${text}\x1b[24m`,
};

/**
 * Bounded Markdown cache keyed by reply text. Expanding one reply per sealed
 * card per frame is the only caller, so a small FIFO cap is generous; a
 * cached entry also pins the card theme, and the plain-text theme swaps only
 * between test and production themes.
 */
const markdownCache = new Map<string, Markdown>();
const MARKDOWN_CACHE_CAP = 32;

function markdownOf(text: string): Markdown {
  const cached = markdownCache.get(text);
  if (cached !== undefined) return cached;
  const md = new Markdown(text, 0, 0, CARD_MARKDOWN_THEME);
  if (markdownCache.size >= MARKDOWN_CACHE_CAP) {
    const oldest = markdownCache.keys().next().value;
    if (oldest !== undefined) markdownCache.delete(oldest);
  }
  markdownCache.set(text, md);
  return md;
}

/** Visible-width of one markdown output line (SGR-aware, via displayWidth). */
function mdLineOf(text: string, inner: number): string {
  // The Markdown component wraps to its width itself; hard-clip defensively
  // so a pathological table can never break the card's column budget.
  return clipPlain(text, inner);
}

// ---------------------------------------------------------------------------
// Pure renderers (exported for offline unit tests)
// ---------------------------------------------------------------------------

/** Live-only render inputs that are not stored on the folded card snapshot. */
export interface PhaseCardRenderOptions {
  /** Real step count for a running card whose snapshot still reads 0. */
  readonly liveSteps?: number;
  /** Shared animation frame from `runtime.spinnerTick` (100ms cadence). */
  readonly spinnerTick?: number;
}

/**
 * Render a Planner/Executor Phase Card. The card is read from its frozen or
 * live snapshot; the header, todos, latest tool, clarifications, reply previews
 * and (when closed) statistics are all single-line and width-safe.
 */
export function renderPhaseCardLines(
  card: OrchestratorPhaseCardEntry,
  width: number,
  theme: TuiStyleTheme,
  options: PhaseCardRenderOptions = {},
): string[] {
  const inner = innerWidth(width);
  const bar = roleStyle(card);
  const lines: string[] = [];

  const roleLabel = card.role === "executor" ? "EXECUTOR" : "PLANNER";
  const badge = card.closed ? roleLabel : `● ${roleLabel}`;
  const status = card.closed ? "done" : "running";
  const clock = formatClock(
    card.closed && card.closeTime !== null ? card.closeTime : card.time,
  );
  // P2-4(1): a running card's first frames carry phaseSteps === 0; fall back
  // to the runtime's live step counter instead of permanently showing "0".
  const showLiveSteps = !card.closed && (card.phaseSteps === 0 || card.phaseSteps === null);
  const steps = showLiveSteps ? (options.liveSteps ?? 0) : (card.phaseSteps ?? 0);
  const meta = nonEmpty([
    card.modelLabel,
    `steps ${steps}`,
    card.reviewRound > 0 ? `R${card.reviewRound}` : "",
    clock,
  ]).join(" · ");
  lines.push(withBar(bar(theme, headContent(`${badge} ${status}`, meta, inner)), bar, theme));

  const snapshot = card.card;

  if (card.role === "executor" && snapshot.todos.length > 0) {
    const doneCount = snapshot.todos.filter((item) => item.status === "completed").length;
    lines.push(withBar(
      secondaryStyle(theme, clipPlain(`Plan Checklist · ${doneCount}/${snapshot.todos.length}`, inner)),
      bar,
      theme,
    ));
    for (const item of snapshot.todos.slice(0, MAX_TODOS)) {
      const mark = item.status === "completed" ? "☑" : "☐";
      const plain = `  ${mark} ${item.no}. ${item.text.replace(/\s+/g, " ").trim()}`;
      lines.push(withBar(textStyle(theme, clipPlain(plain, inner)), bar, theme));
    }
    if (snapshot.todos.length > MAX_TODOS) {
      lines.push(withBar(
        // P2-4(2): clip before styling; an 8-digit overflow must not widen the card.
        dimStyle(theme, clipPlain(`  +${snapshot.todos.length - MAX_TODOS} more`, inner)),
        bar,
        theme,
      ));
    }
  }

  if (snapshot.latestTool !== null) {
    const label = snapshot.latestTool.status === "error"
      ? "error"
      : snapshot.latestTool.status === "done"
        ? "done"
        : "running";
    const plain = `› ${snapshot.latestTool.name} ${snapshot.latestTool.content} [${label}]`;
    const style: SemanticStyle = snapshot.latestTool.status === "error" ? errorStyle : toolTitleStyle;
    lines.push(withBar(style(theme, clipPlain(plain, inner)), bar, theme));
  }

  for (const batch of snapshot.asks) {
    const answered = batch.items.filter((item) => item.status === "answered").length;
    lines.push(withBar(
      secondaryStyle(theme, clipPlain(`? Clarifications (${answered}/${batch.items.length} answered)`, inner)),
      bar,
      theme,
    ));
    for (const item of batch.items) {
      const answer = item.answer !== null && item.answer !== ""
        ? item.answer
        : item.status === "pending"
          ? "pending"
          : item.status;
      const plain = `  ${item.question} → ${answer}`;
      lines.push(withBar(textStyle(theme, clipPlain(plain, inner)), bar, theme));
    }
  }

  // Reply rendering (2.43.0 parity): a SEALED card expands only its LAST
  // reply as full Markdown so the conclusion is readable without a
  // click-to-expand handler; earlier replies stay one-line previews. A
  // Planner card closed by `done` drops its last reply entirely — the Final
  // banner that follows carries the summary. An OPEN card keeps previews plus
  // the streaming tail (reflowing Markdown per token would reparse per
  // delta). Reply count/text are bounded at fold time.
  const dropLast = card.closed && card.closedReason === "done" && card.role === "planner";
  const replies = dropLast ? snapshot.replies.slice(0, -1) : snapshot.replies;
  const expandLast = card.closed && !dropLast && replies.length > 0;
  const previewReplies = expandLast ? replies.slice(0, -1) : replies;
  const shown = previewReplies.slice(-MAX_REPLY_PREVIEWS);
  for (const reply of shown) {
    const plain = `▸ Reply ${flattenMarkdown(reply.text)}`;
    lines.push(withBar(secondaryStyle(theme, clipPlain(plain, inner)), bar, theme));
  }
  if (expandLast) {
    const last = replies[replies.length - 1];
    if (last !== undefined) {
      lines.push(withBar(secondaryStyle(theme, clipPlain("▸ Reply", inner)), bar, theme));
      for (const mdLine of markdownOf(last.text).render(inner)) {
        lines.push(withBar(textStyle(theme, mdLineOf(mdLine, inner)), bar, theme));
      }
    }
  }
  if (!card.closed && card.streamPreview !== undefined && card.streamPreview !== "") {
    const plain = `▸ Reply ${flattenMarkdown(card.streamPreview)}`;
    lines.push(withBar(textStyle(theme, clipPlain(plain, inner)), bar, theme));
  }

  if (card.closed) {
    const metrics = metricParts(card.phaseSteps, card.phase).join(" · ");
    lines.push(withBar(secondaryStyle(theme, clipPlain(metrics, inner)), bar, theme));
  }

  // P2-4(3): bind to the shared 100ms frame so cards and the dock animate in
  // lockstep instead of freezing during tool calls or spinning per token.
  const tick = options.spinnerTick ?? 0;
  const frame = card.closed
    ? ""
    : SPINNER[tick % SPINNER.length] ?? SPINNER[0];
  lines.push(withBar(bar(theme, bottomContent(inner, frame)), bar, theme));

  return lines;
}

/**
 * Render the compact Completion Banner (ADR-0003). Exactly three lines:
 * status header, round/step/tool/failure/time metrics plus the Inspector hint,
 * and a bottom rule. The final Markdown answer is deliberately NOT repeated.
 */
export function renderBannerLines(
  card: OrchestratorBannerEntry,
  width: number,
  theme: TuiStyleTheme,
): string[] {
  const inner = innerWidth(width);
  const ok = !card.aborted;
  const title = ok ? "✔ DONE" : "✖ ABORTED";
  const status = ok ? "ORCHESTRATION COMPLETE" : "REPLY INTERRUPTED";
  const style: SemanticStyle = ok ? completionStyle : abortedStyle;

  const meta = nonEmpty([
    card.modelLabel,
    `R${card.reviewRound}`,
    formatClock(card.time),
  ]).join(" · ");
  const lines: string[] = [
    withBar(style(theme, headContent(`${title} ${status}`, meta, inner)), style, theme),
  ];

  const rounds = Math.max(1, card.reviewRound + 1);
  const parts = [
    `${rounds} rounds`,
    ...metricParts(card.phaseSteps, card.phase),
  ];
  if (card.durationMs !== null) parts.push(formatDuration(card.durationMs));
  const metrics = parts.join(" · ");
  const hint = "Alt+O: Inspect (/orchestrator view)";
  const statsLine = displayWidth(metrics) + 2 + displayWidth(hint) <= inner
    ? `${metrics}  ${hint}`
    : metrics;
  lines.push(withBar(secondaryStyle(theme, clipPlain(statsLine, inner)), style, theme));
  lines.push(withBar(style(theme, bottomContent(inner, "")), style, theme));

  return lines;
}

// ---------------------------------------------------------------------------
// Component proxy (fresh snapshot on every render, revision-bound cache)
// ---------------------------------------------------------------------------

function revisionOf(card: OrchestratorCardEntry): number {
  return card.kind === "phase" ? card.card.cardRevision : 0;
}

/**
 * P2-4(1): `getPhaseSteps()` prefers an open card's `phaseSteps`, which can
 * still read 0 while the live counters have moved. In that case use the same
 * role-scoped counter the runtime itself falls back to.
 */
function liveStepCount(runtime: SessionRuntime): number {
  const fromRuntime = runtime.getPhaseSteps();
  const state = runtime.getState();
  const current = state.role === "executor" ? state.executorSteps : state.turnSteps;
  return Math.max(fromRuntime, current);
}

function createCardComponent(
  runtime: SessionRuntime,
  entryId: string,
  theme: TuiStyleTheme,
): Component {
  let cachedWidth = -1;
  let cachedRevision = -1;
  let cachedTick = -1;
  let cachedLines: string[] | undefined;

  return {
    render(width: number): string[] {
      const card = runtime.getCard(entryId);
      if (card === undefined) return [];
      const w = Number.isFinite(width) ? Math.floor(width) : 0;
      const revision = revisionOf(card);
      const running = card.kind === "phase" && !card.closed;
      // Static and closed cards keep -1 so they stay cache-hittable; only a
      // running card follows the shared animation frame.
      const tick = running ? runtime.spinnerTick : -1;
      if (
        cachedLines !== undefined &&
        cachedWidth === w &&
        cachedRevision === revision &&
        cachedTick === tick
      ) {
        return cachedLines;
      }
      const liveSteps = card.kind === "phase" && running &&
        (card.phaseSteps === 0 || card.phaseSteps === null)
        ? liveStepCount(runtime)
        : undefined;
      const lines = card.kind === "phase"
        ? renderPhaseCardLines(card, w, theme, { liveSteps, spinnerTick: tick })
        : renderBannerLines(card, w, theme);
      cachedWidth = w;
      cachedRevision = revision;
      cachedTick = tick;
      cachedLines = lines;
      return lines;
    },
    invalidate(): void {
      cachedWidth = -1;
      cachedRevision = -1;
      cachedTick = -1;
      cachedLines = undefined;
    },
  };
}

// ---------------------------------------------------------------------------
// Entry / message renderer factories (public API signatures)
// ---------------------------------------------------------------------------

/**
 * Renderer for `orchestrator:role` entries. Materialises the card synchronously
 * first (P0-2 re-entrancy) and returns `undefined` for pure control records so
 * Pi never adds a component to the transcript (strict zero lines).
 */
export function createRoleEntryRenderer(runtime: SessionRuntime): EntryRenderer {
  return (entry, _options, theme) => {
    const card = runtime.ensureCardForEntry(entry);
    if (card === undefined) return undefined;
    if (card.kind !== "phase" && card.kind !== "banner") return undefined;
    return createCardComponent(runtime, card.entryId, theme);
  };
}

/**
 * `orchestrator:phase-seal` is a pure control record: its effect is already
 * folded into the Phase Card, so it renders as strict zero lines.
 */
export function createPhaseSealEntryRenderer(_runtime: SessionRuntime): EntryRenderer {
  return () => undefined;
}

/**
 * Belt-and-braces guard so an `orchestrator:notice` custom message can never
 * be rendered even if a host ever ignores `display: false` for custom types.
 */
export function createNoticeMessageRenderer(): MessageRenderer {
  return () => undefined;
}
