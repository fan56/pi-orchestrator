/**
 * Structured question overlay for `ask_user_question` (WP-10).
 *
 * Rendered through the public `ExtensionUIContext.custom()` overlay API. The
 * component keeps every bit of its state inside the factory closure (zero
 * module-level mutable state) and follows the TUI iron rule: plain text is
 * clipped/wrapped to the column budget BEFORE semantic ANSI colors are applied.
 *
 * Keys: Up/Down or j/k move, Space toggles a multi-select item, Enter confirms,
 * Tab / Shift+Tab page between questions, `Other...` opens a free-text mode,
 * Esc cancels the whole batch (or leaves free-text mode back to the list).
 *
 * All copy is English (Batch 1 rule).
 */

import {
  CURSOR_MARKER,
  decodeKittyPrintable,
  Key,
  matchesKey,
} from "@earendil-works/pi-tui";
import type { Component, Focusable } from "@earendil-works/pi-tui";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { clipAndColor, clipPlain, wrapLine } from "./text.ts";
import type { SemanticStyle, TuiStyleTheme } from "./theme.ts";
import {
  bold,
  dimStyle,
  fg,
  secondaryStyle,
  selectedStyle,
  separatorStyle,
  textStyle,
  warningStyle,
} from "./theme.ts";

// ---------------------------------------------------------------------------
// Public contracts
// ---------------------------------------------------------------------------

export interface AskOptionInput {
  readonly label: string;
  readonly description?: string;
}

export interface AskQuestionInput {
  readonly header?: string;
  readonly question: string;
  readonly multiSelect?: boolean;
  readonly options: readonly AskOptionInput[];
}

/** One batch answer, keyed by the question's generated 1-based id. */
export interface AskOverlayAnswer {
  readonly id: string;
  readonly question: string;
  readonly selected: readonly string[];
  /** Non-empty only when the user chose `Other...`. Overrides `selected`. */
  readonly custom: string;
}

export interface AskOverlayResult {
  readonly cancelled: boolean;
  readonly answers: readonly AskOverlayAnswer[];
}

/** The only slice of `ExtensionUIContext` this overlay needs. */
export type AskOverlayUi = Pick<ExtensionUIContext, "custom">;

interface NormalizedOption {
  readonly label: string;
  readonly description: string;
}

interface NormalizedQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly multiSelect: boolean;
  readonly options: readonly NormalizedOption[];
}

const OTHER_LABEL = "Other...";
const MAX_OPTIONS = 12;
const MAX_CUSTOM_CHARS = 2000;

const titleStyle: SemanticStyle = (theme, text) =>
  bold(theme, fg(theme, "accent", text));

// ---------------------------------------------------------------------------
// Pure normalization helpers
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeQuestions(raw: readonly AskQuestionInput[]): NormalizedQuestion[] {
  return raw.map((question, index) => {
    const header = typeof question.header === "string" ? question.header.trim() : "";
    const questionText =
      typeof question.question === "string" && question.question.trim() !== ""
        ? question.question.trim()
        : `Question ${index + 1}`;
    const options: NormalizedOption[] = [];
    if (Array.isArray(question.options)) {
      for (const option of question.options.slice(0, MAX_OPTIONS)) {
        const record = asRecord(option) ?? {};
        const label = typeof record["label"] === "string" ? record["label"].trim() : "";
        if (label === "") continue;
        const description =
          typeof record["description"] === "string" ? record["description"].trim() : "";
        options.push({ label, description });
      }
    }
    return {
      id: String(index + 1),
      header,
      question: questionText,
      multiSelect: question.multiSelect === true,
      options,
    };
  });
}

function isPrintable(data: string): boolean {
  if (data === "") return false;
  for (const ch of data) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return false;
  }
  return true;
}

/** CSI-u (Kitty protocol) printable characters first, plain keys as fallback. */
function printableKey(data: string): string | undefined {
  const decoded = decodeKittyPrintable(data);
  if (decoded !== undefined && decoded !== "") return decoded;
  return isPrintable(data) ? data : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

// ---------------------------------------------------------------------------
// Overlay component (all state lives in this factory closure)
// ---------------------------------------------------------------------------

function createAskComponent(
  questions: readonly NormalizedQuestion[],
  theme: TuiStyleTheme,
  done: (result: AskOverlayResult) => void,
): Component & Focusable & { dispose?(): void } {
  let questionIndex = 0;
  let mode: "list" | "custom" = "list";
  let buffer = "";
  let settled = false;

  const cursors: number[] = questions.map(() => 0);
  const selections: string[][] = questions.map(() => []);
  const customs: string[] = questions.map(() => "");

  const current = (): NormalizedQuestion => questions[questionIndex] as NormalizedQuestion;
  const rowCount = (): number => current().options.length + 1; // + Other...
  const cursor = (): number => clamp(cursors[questionIndex] ?? 0, 0, rowCount() - 1);

  const finishCancelled = (): void => {
    if (settled) return;
    settled = true;
    done({ cancelled: true, answers: [] });
  };

  const buildAnswers = (): AskOverlayAnswer[] =>
    questions.map((question, index) => {
      const custom = (customs[index] ?? "").trim();
      return {
        id: question.id,
        question: question.question,
        selected: custom !== "" ? [] : (selections[index] ?? []),
        custom,
      };
    });

  const advance = (): void => {
    if (settled) return;
    if (questionIndex + 1 < questions.length) {
      questionIndex += 1;
      return;
    }
    settled = true;
    done({ cancelled: false, answers: buildAnswers() });
  };

  const goRelative = (delta: number): void => {
    if (mode !== "list") return;
    const next = clamp(questionIndex + delta, 0, questions.length - 1);
    if (next !== questionIndex) questionIndex = next;
  };

  const moveCursor = (delta: number): void => {
    if (mode !== "list") return;
    cursors[questionIndex] = clamp(cursor() + delta, 0, rowCount() - 1);
  };

  const openCustom = (): void => {
    mode = "custom";
    buffer = customs[questionIndex] ?? "";
  };

  const commitCustom = (): void => {
    const value = buffer.trim();
    customs[questionIndex] = value;
    if (value !== "") selections[questionIndex] = [];
    buffer = "";
    mode = "list";
    advance();
  };

  const toggleOption = (): void => {
    const question = current();
    const at = cursor();
    if (at === question.options.length) {
      openCustom();
      return;
    }
    const option = question.options[at];
    if (option === undefined) return;
    if (question.multiSelect) {
      const list = [...(selections[questionIndex] ?? [])];
      const existing = list.indexOf(option.label);
      if (existing >= 0) list.splice(existing, 1);
      else list.push(option.label);
      selections[questionIndex] = list;
    } else {
      selections[questionIndex] = [option.label];
    }
  };

  const handleListKey = (data: string): void => {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
      finishCancelled();
      return;
    }
    if (matchesKey(data, Key.up)) {
      moveCursor(-1);
      return;
    }
    if (matchesKey(data, Key.down)) {
      moveCursor(1);
      return;
    }
    if (matchesKey(data, "k")) {
      moveCursor(-1);
      return;
    }
    if (matchesKey(data, "j")) {
      moveCursor(1);
      return;
    }
    if (matchesKey(data, Key.tab)) {
      goRelative(1);
      return;
    }
    if (matchesKey(data, Key.shift("tab"))) {
      goRelative(-1);
      return;
    }
    if (matchesKey(data, Key.space)) {
      toggleOption();
      return;
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      if (cursor() === current().options.length) {
        openCustom();
      } else {
        const question = current();
        const option = question.options[cursor()];
        // Single-select: Enter commits the highlighted option. Multi-select:
        // Space already toggled the items, so Enter only confirms the batch.
        if (!question.multiSelect && option !== undefined) {
          selections[questionIndex] = [option.label];
        }
        advance();
      }
    }
  };

  const handleCustomKey = (data: string): void => {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
      mode = "list";
      buffer = "";
      return;
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      commitCustom();
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      buffer = buffer.slice(0, -1);
      return;
    }
    if (matchesKey(data, Key.delete)) {
      buffer = "";
      return;
    }
    const text = printableKey(data);
    if (text !== undefined && buffer.length < MAX_CUSTOM_CHARS) {
      buffer = `${buffer}${text}`.slice(0, MAX_CUSTOM_CHARS);
    }
  };

  const renderLines = (width: number, focused: boolean): string[] => {
    const w = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
    if (w === 0) return [];
    const inner = Math.max(0, w - 1);
    const lines: string[] = [];

    const row = (text: string, style: SemanticStyle): string =>
      clipAndColor(` ${text}`, w, (clipped) => style(theme, clipped));
    const divider = (): void => {
      lines.push(row("─".repeat(inner), separatorStyle));
    };

    const question = current();
    lines.push(row(`Question ${questionIndex + 1}/${questions.length}`, titleStyle));
    const progress = question.header === "" ? "" : ` · ${question.header}`;
    lines.push(row(`Question ${questionIndex + 1} of ${questions.length}${progress}`, secondaryStyle));
    divider();

    for (const line of wrapLine(question.question, inner)) {
      lines.push(row(line, textStyle));
    }
    divider();

    if (mode === "list") {
      const at = cursor();
      question.options.forEach((option, index) => {
        const isCursor = index === at;
        const chosen = (selections[questionIndex] ?? []).includes(option.label);
        const mark = question.multiSelect
          ? chosen ? "[x]" : "[ ]"
          : chosen ? "(o)" : "( )";
        const pointer = isCursor ? ">" : " ";
        const detail = option.description === "" ? "" : ` — ${option.description}`;
        lines.push(
          row(`${pointer} ${mark} ${option.label}${detail}`, isCursor ? selectedStyle : textStyle),
        );
      });
      const otherCursor = at === question.options.length;
      const hasCustom = (customs[questionIndex] ?? "").trim() !== "";
      const otherMark = question.multiSelect
        ? hasCustom ? "[x]" : "[ ]"
        : hasCustom ? "(o)" : "( )";
      lines.push(
        row(`${otherCursor ? ">" : " "} ${otherMark} ${OTHER_LABEL}`, otherCursor ? selectedStyle : warningStyle),
      );
      divider();
      for (const hint of wrapLine(
        "Up/Down or j/k: move   Space: toggle   Enter: confirm   Tab: next   Esc: cancel",
        inner,
      )) {
        lines.push(row(hint, dimStyle));
      }
    } else {
      lines.push(row("Custom answer", secondaryStyle));
      const inputLine = clipAndColor(` > ${buffer}`, w, (clipped) => textStyle(theme, clipped));
      lines.push(focused ? `${inputLine}${CURSOR_MARKER}` : inputLine);
      divider();
      for (const hint of wrapLine("Enter: confirm   Esc: back", inner)) {
        lines.push(row(hint, dimStyle));
      }
    }

    return lines;
  };

  const component: Component & Focusable & { dispose?(): void } = {
    focused: false,
    render: (width: number): string[] => renderLines(width, component.focused),
    handleInput: (data: string): void => {
      if (settled) return;
      if (mode === "custom") handleCustomKey(data);
      else handleListKey(data);
    },
    invalidate: (): void => {
      // Stateless rendering: nothing cached to invalidate.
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
 * Show the question batch as a centered overlay and resolve with the answers
 * (or `{ cancelled: true }` when the user presses Esc).
 */
export function runAskOverlay(
  ui: AskOverlayUi,
  questions: readonly AskQuestionInput[],
  signal?: AbortSignal,
): Promise<AskOverlayResult> {
  const items = normalizeQuestions(questions);
  if (signal?.aborted) return Promise.resolve({ cancelled: true, answers: [] });
  if (items.length === 0) return Promise.resolve({ cancelled: false, answers: [] });

  let resolveDone: ((result: AskOverlayResult) => void) | undefined;
  let removeAbortListener: (() => void) | undefined;
  let abortPending = false;

  const cleanup = (): void => {
    removeAbortListener?.();
    removeAbortListener = undefined;
  };
  const settle = (result: AskOverlayResult): void => {
    cleanup();
    resolveDone?.(result);
  };

  const promise = ui.custom<AskOverlayResult>(
    (_tui, theme, _keybindings, done) => {
      resolveDone = done;
      if (abortPending) queueMicrotask(() => settle({ cancelled: true, answers: [] }));
      return createAskComponent(items, theme, settle);
    },
    {
      overlay: true,
      overlayOptions: { width: "80%", maxHeight: "80%", anchor: "center" },
      blocked: { kind: "question", message: "Orchestrator is waiting for your answer" },
      onHandle: (handle) => {
        if (signal === undefined) return;
        const onAbort = (): void => {
          abortPending = true;
          cleanup();
          handle.hide();
          resolveDone?.({ cancelled: true, answers: [] });
        };
        removeAbortListener = () => signal.removeEventListener("abort", onAbort);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      },
    },
  );
  void promise.then(cleanup, cleanup);
  return promise;
}

/** Exported for offline layout tests that need the plain-text clipping path. */
export function clipOverlayLine(text: string, width: number): string {
  return clipPlain(text, width);
}
