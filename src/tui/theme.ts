/**
 * Semantic theme adapter for the orchestrator TUI (WP-11a).
 *
 * Every color key below is a REAL token from the host `Theme` type
 * (`pi-coding-agent/dist/modes/interactive/theme/theme-tokens.d.ts`):
 * foreground — accent, border, borderAccent, borderMuted, success, error,
 * warning, muted, dim, text, toolTitle, toolOutput;
 * background — customMessageBg, selectedBg, toolPendingBg, toolSuccessBg,
 * toolErrorBg.
 * No invented color names and no hard-coded 24-bit SGR codes: callers always
 * pass `ctx.ui.theme`, so every style follows the active Pi theme.
 *
 * This module is type-only at runtime. It keeps no mutable module state and
 * works offline with `plainStyleTheme()` (identity styling for unit tests).
 */

import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";

/**
 * The slice of the real host `Theme` that the semantic helpers need. A genuine
 * `Theme` instance is structurally assignable; `plainStyleTheme()` supplies a
 * zero-ANSI stand-in for offline tests.
 */
export type TuiStyleTheme = Pick<
  Theme,
  "fg" | "bg" | "bold" | "italic" | "underline" | "inverse" | "strikethrough"
>;

/** Semantic style function signature shared by all helpers below. */
export type SemanticStyle = (theme: TuiStyleTheme, text: string) => string;

/** Foreground token application; empty text stays empty (no stray SGR). */
export function fg(theme: TuiStyleTheme, color: ThemeColor, text: string): string {
  return text === "" ? "" : theme.fg(color, text);
}

/** Background token application; empty text stays empty (no stray SGR). */
export function bg(theme: TuiStyleTheme, color: ThemeBg, text: string): string {
  return text === "" ? "" : theme.bg(color, text);
}

/** Bold helper with the same empty-text guard as `fg` / `bg`. */
export function bold(theme: TuiStyleTheme, text: string): string {
  return text === "" ? "" : theme.bold(text);
}

/** Italic helper with the same empty-text guard as `fg` / `bg`. */
export function italic(theme: TuiStyleTheme, text: string): string {
  return text === "" ? "" : theme.italic(text);
}

/** Planner role accent (Phase Card bar, Dock role badge). */
export const plannerStyle: SemanticStyle = (theme, text) =>
  bold(theme, fg(theme, "accent", text));

/** Executor role accent (Phase Card bar, Dock role badge). */
export const executorStyle: SemanticStyle = (theme, text) =>
  bold(theme, fg(theme, "success", text));

/** Successful completion title (Completion Banner). */
export const completionStyle: SemanticStyle = (theme, text) =>
  bold(theme, fg(theme, "success", text));

/** Interrupted/aborted completion title (Completion Banner, warning token). */
export const abortedStyle: SemanticStyle = (theme, text) =>
  bold(theme, fg(theme, "warning", text));

/** Errors and failed tool counters. */
export const errorStyle: SemanticStyle = (theme, text) =>
  fg(theme, "error", text);

/** Warnings, retries and high-effort badges. */
export const warningStyle: SemanticStyle = (theme, text) =>
  fg(theme, "warning", text);

/** Secondary text (metrics, model metadata, status suffixes). */
export const secondaryStyle: SemanticStyle = (theme, text) =>
  fg(theme, "muted", text);

/** Very dimmed text (rules, hints, pending placeholders). */
export const dimStyle: SemanticStyle = (theme, text) =>
  fg(theme, "dim", text);

/** Default body text. */
export const textStyle: SemanticStyle = (theme, text) =>
  fg(theme, "text", text);

/** Box separators / horizontal rules. */
export const separatorStyle: SemanticStyle = (theme, text) =>
  fg(theme, "borderMuted", text);

/** Emphasised separator (selected card border, focus frame). */
export const separatorAccentStyle: SemanticStyle = (theme, text) =>
  fg(theme, "borderAccent", text);

/** Tool title text (bar prefix, command name). */
export const toolTitleStyle: SemanticStyle = (theme, text) =>
  bold(theme, fg(theme, "toolTitle", text));

/** Tool output / argument preview text. */
export const toolOutputStyle: SemanticStyle = (theme, text) =>
  fg(theme, "toolOutput", text);

/** Selected row: selectedBg behind default text. */
export const selectedStyle: SemanticStyle = (theme, text) =>
  bg(theme, "selectedBg", fg(theme, "text", text));

/** Pending tool result background with tool-output text. */
export const toolPendingStyle: SemanticStyle = (theme, text) =>
  bg(theme, "toolPendingBg", fg(theme, "toolOutput", text));

/** Successful tool result background with tool-output text. */
export const toolSuccessStyle: SemanticStyle = (theme, text) =>
  bg(theme, "toolSuccessBg", fg(theme, "toolOutput", text));

/** Failed tool result background with error text. */
export const toolErrorStyle: SemanticStyle = (theme, text) =>
  bg(theme, "toolErrorBg", fg(theme, "error", text));

/**
 * Full-width status-band background for the orchestrator Dock.
 *
 * `customMessageBg` is a real `ThemeBg` token ("Custom message background
 * (hook-injected messages)"), which matches this agent-owned status surface.
 * It is a distinct panel in both built-in themes (dark `okhsl(295 42% 24%)`
 * and light `okhsl(295 25% 91%)` vs their `pageBg`) and in the local
 * `alien-candy` theme (`#1d2808` vs its `#070b00` page background), while
 * staying quieter than the selection colour `selectedBg`.
 */
export const dockBgStyle: SemanticStyle = (theme, text) =>
  bg(theme, "customMessageBg", text);

/**
 * Identity-styled `TuiStyleTheme` for offline unit tests: every helper returns
 * its input string unchanged, so assertions can inspect plain layout output.
 */
export function plainStyleTheme(): TuiStyleTheme {
  const identity = (text: string): string => text;
  return {
    fg: (_color: ThemeColor, text: string): string => text,
    bg: (_color: ThemeBg, text: string): string => text,
    bold: identity,
    italic: identity,
    underline: identity,
    inverse: identity,
    strikethrough: identity,
  };
}
