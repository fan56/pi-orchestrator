/**
 * Pure text utilities for the orchestrator TUI (WP-11a).
 *
 * Iron rule (architecture.md §6): all plain text is clipped to its visible
 * terminal-cell budget BEFORE any ANSI styling is applied. Clipping is delegated
 * to `@earendil-works/pi-tui` public utilities, which are ANSI/CJK aware, so a
 * line never exceeds its budget and never ends in a broken escape sequence —
 * including at widths of 0, 1 or 2 columns.
 *
 * This module keeps no mutable module state and performs no terminal I/O, so it
 * can be reused by the Dock, Phase Card headers, Completion Banner, Inspector
 * and Config Overlay alike.
 */

import {
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

/** Default truncation marker (three visible columns). */
export const DEFAULT_ELLIPSIS = "...";

/** Normalise a caller-supplied column budget to a non-negative integer. */
function budget(width: number): number {
  return Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
}

/** Visible terminal-cell width of a (possibly ANSI-styled) string. */
export function displayWidth(text: string): number {
  return visibleWidth(text);
}

/**
 * Clip PLAIN text to `width` cells, then remove any SGR escapes that
 * `truncateToWidth` inserts around its ellipsis. The result is clean plain text
 * that is safe to hand to `theme.fg` / `theme.bg` / `clipAndColor` as a whole.
 * `visibleWidth(result) <= width` always holds.
 */
export function clipPlain(
  text: string,
  width: number,
  ellipsis: string = DEFAULT_ELLIPSIS,
): string {
  const w = budget(width);
  if (w === 0 || text === "") return "";
  return stripTerminalSequences(truncateToWidth(text, w, ellipsis));
}

/**
 * Clip text that ALREADY carries ANSI escapes. `truncateToWidth` preserves the
 * active styling across the cut and never counts escape codes toward `width`.
 */
export function clipStyled(
  text: string,
  width: number,
  ellipsis: string = DEFAULT_ELLIPSIS,
): string {
  const w = budget(width);
  if (w === 0 || text === "") return "";
  return truncateToWidth(text, w, ellipsis);
}

/**
 * Enforce the iron rule in one call: clip the plain text first, then colour the
 * clipped result. No escape sequence can be cut in half because the colorizer
 * only ever sees ANSI-free text.
 */
export function clipAndColor(
  text: string,
  width: number,
  color: (clipped: string) => string,
  ellipsis: string = DEFAULT_ELLIPSIS,
): string {
  const clipped = clipPlain(text, width, ellipsis);
  return clipped === "" ? "" : color(clipped);
}

/**
 * Word-wrap a line to `width` cells with ANSI sequences preserved across the
 * break. Every returned line is guaranteed `<= width` cells; a single grapheme
 * wider than the budget is clipped rather than overflowing.
 */
export function wrapLine(text: string, width: number): string[] {
  const w = budget(width);
  if (w === 0 || text === "") return [];
  return wrapTextWithAnsi(text, w).map(line => clipStyled(line, w, ""));
}

/**
 * Flatten Markdown into one ANSI-free, control-character-free plain line for
 * card reply previews and tool-argument previews. Fenced code keeps its body
 * text but loses its fences; links/images keep their label, not their URL.
 */
export function flattenMarkdown(text: string): string {
  if (text === "") return "";
  const parts: string[] = [];
  let inFence = false;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = replaceControlCharacters(raw).trim();
    if (line === "") continue;
    if (/^(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line.replace(/\s/g, ""))) continue; // horizontal rule
    if (/^\|?[\s:|-]+\|?$/.test(line)) continue; // table separator row
    const flat = inFence
      ? line
      : line
          .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1") // unescape Markdown
          .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1") // image -> alt
          .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // link -> label
          .replace(/^\s{0,3}#{1,6}\s*/, "") // heading marker
          .replace(/^\s{0,3}>\s?/, "") // blockquote marker
          .replace(/^\s{0,3}(?:[-+*]|\d+[.)])\s+/, "") // list bullet
          .replace(/\*\*|__|~~|`+/g, "") // strong / strike / code spans
          .replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, "$1$2") // em with *
          .replace(/(^|[^_])_([^_]+)_(?!_)/g, "$1$2"); // em with _
    const clean = flat.replace(/\s+/g, " ").trim();
    if (clean !== "") parts.push(clean);
  }
  return parts.join(" ");
}

/** Flatten Markdown, then clip to `width`: a safe one-line preview. */
export function previewLine(
  text: string,
  width: number,
  ellipsis: string = DEFAULT_ELLIPSIS,
): string {
  return clipPlain(flattenMarkdown(text), width, ellipsis);
}

/** One-line preview of a tool argument or any other JSON-ish value. */
export function previewValue(
  value: unknown,
  width: number,
  ellipsis: string = DEFAULT_ELLIPSIS,
): string {
  let raw: string;
  try {
    raw = typeof value === "string" ? value : (JSON.stringify(value) ?? "[empty]");
  } catch {
    raw = "[unserializable]";
  }
  return previewLine(raw, width, ellipsis);
}

/** Local `HH:MM:SS` clock label for a phase/banner timestamp; `""` if invalid. */
export function formatClock(at: number | null | undefined): string {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return "";
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Stopwatch-style elapsed time: `0:05` under an hour, `1:02:03` beyond it. */
export function formatStopwatch(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const total = Math.floor(ms / 1000);
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

/** Human elapsed duration: `<1s`, `12s`, `1m 12s`, or `2h 3m`. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return "<1s";
  const total = Math.floor(ms / 1000);
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (total >= 60) return `${minutes}m ${seconds}s`;
  return `${total}s`;
}

/** Join non-empty plain segments into one clipped single line. */
export function joinLine(
  parts: readonly string[],
  width: number,
  gap: string = "  ",
): string {
  const usable = parts.filter(part => part !== "");
  if (usable.length === 0) return "";
  return clipPlain(usable.join(gap), width);
}

/**
 * Left/right single-line assembler (Dock, banner footer, Inspector/Config
 * headers). When both sides fit they are separated by padding; on a narrow
 * screen the right-hand part is preserved and the left part is clipped first.
 */
export function alignLine(
  left: string,
  right: string,
  width: number,
  gap: string = "  ",
): string {
  const w = budget(width);
  if (w === 0) return "";
  const l = stripTerminalSequences(left);
  const r = stripTerminalSequences(right);
  if (l === "" && r === "") return "";
  const gapW = displayWidth(gap);
  const lw = displayWidth(l);
  const rw = displayWidth(r);
  if (lw + gapW + rw <= w) {
    return `${l}${" ".repeat(Math.max(0, w - lw - rw))}${r}`;
  }
  if (rw + gapW <= w) {
    const leftBudget = Math.max(0, w - rw - Math.min(gapW, 1));
    const clippedLeft = clipPlain(l, leftBudget, "");
    return `${clippedLeft}${" ".repeat(Math.max(0, w - rw - displayWidth(clippedLeft)))}${r}`;
  }
  return clipPlain(r === "" ? l : `${l}${gap}${r}`, w);
}

/** Clip then left-pad/right-pad a plain string to exactly `width` cells. */
export function alignLeft(text: string, width: number): string {
  const clipped = clipPlain(text, width);
  return `${clipped}${" ".repeat(Math.max(0, budget(width) - displayWidth(clipped)))}`;
}

/** Clip then left-pad a plain string to exactly `width` cells (right aligned). */
export function alignRight(text: string, width: number): string {
  const clipped = clipPlain(text, width);
  return `${" ".repeat(Math.max(0, budget(width) - displayWidth(clipped)))}${clipped}`;
}
