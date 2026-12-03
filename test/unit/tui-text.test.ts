/**
 * Offline unit tests for the WP-11a TUI helpers.
 *
 * The runtime `import ... from "@earendil-works/pi-tui"` below intentionally
 * resolves through `test/register-host-loader.mjs` (installed by the test
 * scripts via `node --import`), never through this project's node_modules.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

import {
  alignLeft,
  alignLine,
  alignRight,
  clipAndColor,
  clipPlain,
  clipStyled,
  DEFAULT_ELLIPSIS,
  displayWidth,
  flattenMarkdown,
  formatClock,
  formatDuration,
  formatStopwatch,
  joinLine,
  previewLine,
  previewValue,
  wrapLine,
} from "../../src/tui/text.ts";
import {
  abortedStyle,
  bg,
  bold,
  completionStyle,
  dimStyle,
  dockBgStyle,
  errorStyle,
  executorStyle,
  fg,
  italic,
  plannerStyle,
  plainStyleTheme,
  secondaryStyle,
  selectedStyle,
  separatorAccentStyle,
  separatorStyle,
  textStyle,
  toolErrorStyle,
  toolOutputStyle,
  toolPendingStyle,
  toolSuccessStyle,
  toolTitleStyle,
  warningStyle,
  type SemanticStyle,
  type TuiStyleTheme,
} from "../../src/tui/theme.ts";

/** Every ESC byte in a clipped line must start a complete CSI sequence. */
function assertNoBrokenEscapes(text: string): void {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\u001b") {
      assert.equal(text[i + 1], "[", `lone ESC at index ${i}`);
    }
  }
  assert.ok(!text.endsWith("\u001b"), "line must not end with a partial escape");
}

// ---------------------------------------------------------------------------
// Plain clipping / width budget (pi-tui visibleWidth + CJK awareness)
// ---------------------------------------------------------------------------

describe("text.ts - plain clipping and width budget", () => {
  test("displayWidth counts visible cells, ignoring SGR and counting CJK twice", () => {
    assert.equal(displayWidth(""), 0);
    assert.equal(displayWidth("abc"), 3);
    assert.equal(displayWidth("\u001b[31mabc\u001b[0m"), 3);
    assert.equal(displayWidth("你好"), 4);
  });

  test("clipPlain applies the default ellipsis inside the budget", () => {
    assert.equal(DEFAULT_ELLIPSIS, "...");
    assert.equal(clipPlain("abcdef", 10), "abcdef");
    assert.equal(clipPlain("abcdef", 5), "ab...");
    assert.equal(clipPlain("abcdef", 3), "...");
    assert.equal(clipPlain("abcdef", 2.9), "..");
    assert.equal(clipPlain("abcdef", 5, "~"), "abcd~");
  });

  test("clipPlain returns empty text for non-positive, fractional and NaN budgets", () => {
    assert.equal(clipPlain("abcdef", 0), "");
    assert.equal(clipPlain("abcdef", -3), "");
    assert.equal(clipPlain("abcdef", Number.NaN), "");
    assert.equal(clipPlain("", 5), "");
  });

  test("clipPlain strips SGR escapes from the truncated result", () => {
    assert.equal(clipPlain("\u001b[31mabc\u001b[0m", 3), "abc");
    assert.equal(clipPlain("\u001b[31mabcdef\u001b[0m", 5), "ab...");
  });

  test("clipPlain never lets a CJK grapheme overflow the cell budget", () => {
    for (const width of [0, 1, 2, 3, 4, 5]) {
      const clipped = clipPlain("你好世界", width);
      assert.ok(displayWidth(clipped) <= width, `${width} cells: ${clipped}`);
    }
    assert.equal(clipPlain("你好世界", 3), "...");
    assert.equal(clipPlain("你好世界", 4), "...");
  });
});

// ---------------------------------------------------------------------------
// ANSI-safe styled clipping / wrapping
// ---------------------------------------------------------------------------

describe("text.ts - ANSI-safe clipping and wrapping", () => {
  test("clipStyled preserves active SGR while staying inside the budget", () => {
    const styled = "\u001b[31mabcdef\u001b[0m";
    const clipped = clipStyled(styled, 4);
    assert.equal(displayWidth(clipped), 4);
    assert.equal(stripTerminalSequences(clipped), "a...");
    assert.match(clipped, /\u001b\[31m/);
    assert.match(clipped, /\u001b\[0m/);
    assertNoBrokenEscapes(clipped);
  });

  test("clipStyled at widths 0-3 produces valid escapes and exact plain text", () => {
    const styled = "\u001b[31mabcdef\u001b[0m";
    const expectedPlain = ["", ".", "..", "..."];
    for (const width of [0, 1, 2, 3]) {
      const clipped = clipStyled(styled, width);
      assert.ok(displayWidth(clipped) <= width, `${width} cells: ${clipped}`);
      assert.equal(stripTerminalSequences(clipped), expectedPlain[width]);
      assertNoBrokenEscapes(clipped);
    }
  });

  test("clipAndColor clips the plain text before applying the colorizer", () => {
    assert.equal(clipAndColor("abcdef", 5, s => `[${s}]`), "[ab...]");
    assert.equal(clipAndColor("abc", 10, s => `[${s}]`), "[abc]");
    assert.equal(clipAndColor("abcdef", 0, () => { throw new Error("must not color"); }), "");
  });

  test("wrapLine wraps words and overlong tokens without exceeding the budget", () => {
    assert.deepEqual(wrapLine("aaa bbb ccc", 5), ["aaa", "bbb", "ccc"]);
    assert.deepEqual(wrapLine("abcdef", 2), ["ab", "cd", "ef"]);
    assert.deepEqual(wrapLine("x", 0), []);
    assert.deepEqual(wrapLine("", 5), []);
    for (const line of wrapLine("abcdefghij", 3)) {
      assert.ok(displayWidth(line) <= 3, line);
    }
  });

  test("wrapLine carries ANSI styling across breaks and clips wide graphemes", () => {
    const lines = wrapLine("\u001b[31maaaa bbbb\u001b[0m", 4);
    assert.deepEqual(lines, [
      "\u001b[31maaaa",
      "\u001b[31mbbbb\u001b[0m",
    ]);
    for (const line of lines) {
      assert.ok(displayWidth(line) <= 4, line);
      assertNoBrokenEscapes(line);
    }
    assert.equal(stripTerminalSequences(lines.join("")), "aaaabbbb");
    assert.deepEqual(wrapLine("你好世界", 3), ["你", "好", "世", "界"]);
  });
});

// ---------------------------------------------------------------------------
// Markdown previews
// ---------------------------------------------------------------------------

describe("text.ts - Markdown previews", () => {
  test("flattenMarkdown drops markup and keeps visible labels", () => {
    const markdown = "# Title\n\n- item **bold** [link](https://x)\n```\ncode\n```";
    assert.equal(flattenMarkdown(markdown), "Title item bold link code");
    assert.equal(flattenMarkdown(""), "");
    assert.equal(flattenMarkdown("a\u0007b"), "a b");
    assert.equal(flattenMarkdown("---\n| --- |\nbefore"), "before");
  });

  test("previewLine flattens then clips", () => {
    assert.equal(previewLine("# Very long title", 6), "Ver...");
    assert.equal(previewLine("short", 10), "short");
    assert.equal(previewLine("anything", 0), "");
  });

  test("previewValue serializes values and survives hostile inputs", () => {
    assert.equal(previewValue({ a: 1 }, 10), '{"a":1}');
    assert.equal(previewValue("plain text", 6), "pla...");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.equal(previewValue(circular, 20), "[unserializable]");
  });
});

// ---------------------------------------------------------------------------
// Time formatting
// ---------------------------------------------------------------------------

describe("text.ts - time formatting", () => {
  test("formatClock renders local HH:MM:SS and rejects invalid timestamps", () => {
    const at = new Date(2024, 0, 2, 3, 4, 5).getTime();
    assert.equal(formatClock(at), "03:04:05");
    for (const invalid of [null, undefined, -1, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(formatClock(invalid), "");
    }
  });

  test("formatStopwatch uses m:ss below an hour and h:mm:ss beyond it", () => {
    assert.equal(formatStopwatch(0), "0:00");
    assert.equal(formatStopwatch(5000), "0:05");
    assert.equal(formatStopwatch(62_000), "1:02");
    assert.equal(formatStopwatch(3_723_000), "1:02:03");
    assert.equal(formatStopwatch(-1), "");
    assert.equal(formatStopwatch(Number.NaN), "");
  });

  test("formatDuration picks the human unit by magnitude", () => {
    assert.equal(formatDuration(0), "<1s");
    assert.equal(formatDuration(999), "<1s");
    assert.equal(formatDuration(-5), "<1s");
    assert.equal(formatDuration(Number.NaN), "<1s");
    assert.equal(formatDuration(1000), "1s");
    assert.equal(formatDuration(12_000), "12s");
    assert.equal(formatDuration(72_000), "1m 12s");
    assert.equal(formatDuration(7_380_000), "2h 3m");
  });
});

// ---------------------------------------------------------------------------
// Single-line assembly
// ---------------------------------------------------------------------------

describe("text.ts - line assembly", () => {
  test("joinLine skips empty segments and clips the joined result", () => {
    assert.equal(joinLine(["a", "", "b"], 10), "a  b");
    assert.equal(joinLine([], 10), "");
    assert.equal(joinLine(["abc", "def"], 4), "a...");
    assert.equal(joinLine(["a", "b"], 10, " | "), "a | b");
  });

  test("alignLine keeps both sides when they fit and the right side when narrow", () => {
    assert.equal(alignLine("L", "R", 10), "L        R");
    assert.equal(alignLine("LEFT", "RIGHT", 4), "L...");
    assert.equal(alignLine("", "", 5), "");
    assert.equal(alignLine("left", "right", 0), "");
    assert.ok(displayWidth(alignLine("LONG LEFT", "RIGHT", 8)) <= 8);
  });

  test("alignLeft / alignRight pad to exactly the requested width", () => {
    assert.equal(alignLeft("abc", 5), "abc  ");
    assert.equal(alignRight("abc", 5), "  abc");
    assert.equal(alignLeft("abcdef", 3), "...");
    assert.equal(alignRight("abcdef", 0), "");
    assert.equal(displayWidth(alignLeft("你好", 6)), 6);
  });
});

// ---------------------------------------------------------------------------
// Theme adapter (offline, no terminal I/O)
// ---------------------------------------------------------------------------

describe("theme.ts - identity theme", () => {
  test("plainStyleTheme is ANSI-free and keeps text unchanged", () => {
    const theme = plainStyleTheme();
    assert.equal(fg(theme, "accent", "hello"), "hello");
    assert.equal(bg(theme, "selectedBg", "hello"), "hello");
    assert.equal(bold(theme, "hello"), "hello");
    assert.equal(italic(theme, "hello"), "hello");
    assert.equal(theme.underline("hello"), "hello");
    assert.equal(theme.inverse("hello"), "hello");
    assert.equal(theme.strikethrough("hello"), "hello");
    for (const style of [plannerStyle, executorStyle, selectedStyle, toolErrorStyle]) {
      assert.equal(style(theme, "plain"), "plain");
    }
  });
});

/** A `TuiStyleTheme` that records which host tokens each style touched. */
function recordingTheme(): { theme: TuiStyleTheme; calls: string[] } {
  const calls: string[] = [];
  const mark = (label: string) => (text: string): string => {
    calls.push(label);
    return text;
  };
  const theme: TuiStyleTheme = {
    fg: (color, text) => {
      calls.push(`fg:${color}`);
      return text;
    },
    bg: (color, text) => {
      calls.push(`bg:${color}`);
      return text;
    },
    bold: mark("bold"),
    italic: mark("italic"),
    underline: mark("underline"),
    inverse: mark("inverse"),
    strikethrough: mark("strikethrough"),
  };
  return { theme, calls };
}

describe("theme.ts - semantic tokens and empty-text guards", () => {
  const CASES: ReadonlyArray<readonly [string, SemanticStyle, readonly string[]]> = [
    ["plannerStyle", plannerStyle, ["fg:accent", "bold"]],
    ["executorStyle", executorStyle, ["fg:success", "bold"]],
    ["completionStyle", completionStyle, ["fg:success", "bold"]],
    ["abortedStyle", abortedStyle, ["fg:warning", "bold"]],
    ["errorStyle", errorStyle, ["fg:error"]],
    ["warningStyle", warningStyle, ["fg:warning"]],
    ["secondaryStyle", secondaryStyle, ["fg:muted"]],
    ["dimStyle", dimStyle, ["fg:dim"]],
    ["textStyle", textStyle, ["fg:text"]],
    ["separatorStyle", separatorStyle, ["fg:borderMuted"]],
    ["separatorAccentStyle", separatorAccentStyle, ["fg:borderAccent"]],
    ["toolTitleStyle", toolTitleStyle, ["fg:toolTitle", "bold"]],
    ["toolOutputStyle", toolOutputStyle, ["fg:toolOutput"]],
    ["selectedStyle", selectedStyle, ["fg:text", "bg:selectedBg"]],
    ["toolPendingStyle", toolPendingStyle, ["fg:toolOutput", "bg:toolPendingBg"]],
    ["toolSuccessStyle", toolSuccessStyle, ["fg:toolOutput", "bg:toolSuccessBg"]],
    ["toolErrorStyle", toolErrorStyle, ["fg:error", "bg:toolErrorBg"]],
    ["dockBgStyle", dockBgStyle, ["bg:customMessageBg"]],
  ];

  for (const [name, style, expected] of CASES) {
    test(`${name} applies exactly the documented theme tokens`, () => {
      const { theme, calls } = recordingTheme();
      assert.equal(style(theme, "X"), "X");
      assert.deepEqual(calls, expected);
    });

    test(`${name} emits no style call for empty text`, () => {
      const { theme, calls } = recordingTheme();
      assert.equal(style(theme, ""), "");
      assert.deepEqual(calls, []);
    });
  }

  test("low-level helpers guard empty text too", () => {
    const { theme, calls } = recordingTheme();
    assert.equal(fg(theme, "accent", ""), "");
    assert.equal(bg(theme, "selectedBg", ""), "");
    assert.equal(bold(theme, ""), "");
    assert.equal(italic(theme, ""), "");
    assert.deepEqual(calls, []);
  });
});
