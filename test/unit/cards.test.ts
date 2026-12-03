/**
 * Unit tests for WP-12 Phase Card / Completion Banner renderers.
 *
 * The Pi host packages are resolved through `test/register-host-loader.mjs`,
 * exactly like the other TUI tests; the theme used here emits real ANSI SGR so
 * the "clip plain text before styling" iron rule is actually exercised.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  CustomEntry,
  EntryRenderOptions,
  MessageRenderOptions,
  Theme,
} from "@earendil-works/pi-coding-agent";

import { ENTRY_ROLE } from "../../src/core/types.ts";
import type {
  OrchestratorBannerEntry,
  OrchestratorPhaseCardEntry,
  PhaseTodoItem,
} from "../../src/core/types.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";
import {
  createNoticeMessageRenderer,
  createPhaseSealEntryRenderer,
  createRoleEntryRenderer,
  renderBannerLines,
  renderPhaseCardLines,
} from "../../src/tui/cards.ts";
import { displayWidth } from "../../src/tui/text.ts";
import { plainStyleTheme, type TuiStyleTheme } from "../../src/tui/theme.ts";

const START = 1_700_000_000_000;

/** Theme emitting real SGR wrappers, used to catch mid-escape clipping. */
function ansiTheme(): TuiStyleTheme {
  const wrap = (open: string, close: string) => (text: string): string =>
    text === "" ? "" : `${open}${text}${close}`;
  const paint = (open: string, close: string) =>
    (_color: unknown, text: string): string => wrap(open, close)(text);
  return {
    fg: paint("\u001b[31m", "\u001b[39m"),
    bg: paint("\u001b[41m", "\u001b[49m"),
    bold: wrap("\u001b[1m", "\u001b[22m"),
    italic: wrap("\u001b[3m", "\u001b[23m"),
    underline: wrap("\u001b[4m", "\u001b[24m"),
    inverse: wrap("\u001b[7m", "\u001b[27m"),
    strikethrough: wrap("\u001b[9m", "\u001b[29m"),
  };
}

/**
 * Theme that tags every style call with its token name, so a line's full
 * semantic-colour signature can be asserted without guessing ANSI codes.
 */
function taggedTheme(): TuiStyleTheme {
  const wrap = (tag: string) => (text: string): string =>
    text === "" ? "" : `<${tag}>${text}</${tag}>`;
  return {
    fg: (color, text) => wrap(`fg:${String(color)}`)(text),
    bg: (color, text) => wrap(`bg:${String(color)}`)(text),
    bold: wrap("bold"),
    italic: wrap("italic"),
    underline: wrap("underline"),
    inverse: wrap("inverse"),
    strikethrough: wrap("strike"),
  };
}

/** Only the style tags of a line, in order (plain content removed). */
function styleTags(line: string): string {
  return (line.match(/<\/?[^>]+>/g) ?? []).join("");
}

const HOST_THEME = ansiTheme() as unknown as Theme;
const PLAIN_THEME = plainStyleTheme();
const OPTIONS: EntryRenderOptions = {
  expanded: false,
  keyText: () => "",
  keyHint: () => "",
};
const MESSAGE_OPTIONS: MessageRenderOptions = {
  expanded: false,
  outputPad: 1,
  keyText: () => "",
  keyHint: () => "",
};

function assertNoBrokenEscapes(text: string): void {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\u001b") {
      assert.equal(text[i + 1], "[", `lone ESC at index ${i}`);
    }
  }
  assert.ok(!text.endsWith("\u001b"), "line must not end with a partial escape");
}

function plainLines(lines: readonly string[]): string {
  return lines.join("\n");
}

function assertLinesFit(lines: readonly string[], width: number): void {
  assert.ok(lines.length > 0, "card must emit at least one line");
  assert.notEqual(lines[0], "", "card must not emit a leading blank line");
  for (const line of lines) {
    assert.ok(displayWidth(line) <= width, `line exceeds ${width} columns: ${JSON.stringify(line)}`);
    assertNoBrokenEscapes(line);
  }
}

function todos(count: number): PhaseTodoItem[] {
  return Array.from({ length: count }, (_, index) => ({
    no: index + 1,
    text: `Step ${index + 1}: verify the orchestrator card rendering path`,
    status: (index === 0 ? "completed" : index === 1 ? "in_progress" : "pending") as
      | "completed"
      | "in_progress"
      | "pending",
  }));
}

function phaseCard(patch: Partial<OrchestratorPhaseCardEntry> = {}): OrchestratorPhaseCardEntry {
  return {
    kind: "phase",
    entryId: "phase-1",
    time: START,
    closeTime: null,
    role: "executor",
    prev: "planner",
    reason: "handoff",
    reviewRound: 0,
    plan: "",
    modelLabel: "gpt-5.3-codex · low",
    closed: false,
    closedReason: "",
    card: {
      openEntryId: "phase-1",
      role: "executor",
      startedAt: START,
      latestTool: {
        callId: "call-1",
        name: "bash",
        content: "npm run test:unit",
        status: "done",
      },
      asks: [{
        callId: "ask-1",
        items: [{
          id: "q1",
          question: "Target package scope?",
          answer: "Private @aiwayds/pi-orchestrator",
          status: "answered",
        }],
      }],
      todos: todos(10),
      replies: [{ entryId: "msg-1", text: "# Update\nInstalled **deps** and ran `npm test`." }],
      cardRevision: 0,
    },
    phase: { toolCalls: 9, toolFailures: 0, reasoningBlocks: 1, byTool: {} },
    phaseSteps: 3,
    cardRevision: 0,
    ...patch,
  };
}

function bannerCard(patch: Partial<OrchestratorBannerEntry> = {}): OrchestratorBannerEntry {
  return {
    kind: "banner",
    entryId: "done-1",
    time: START,
    reason: "done",
    aborted: false,
    reviewRound: 1,
    modelLabel: "claude-opus-4-6 · high",
    durationMs: 112_000,
    summary: "This long Markdown summary must never be repeated by the banner.",
    phase: { toolCalls: 14, toolFailures: 0, reasoningBlocks: 1, byTool: {} },
    phaseSteps: 6,
    ...patch,
  };
}

function roleEntry(
  id: string,
  reason: string,
  role: "planner" | "executor" | null,
  patch: Record<string, unknown> = {},
): CustomEntry<unknown> {
  return {
    type: "custom",
    customType: ENTRY_ROLE,
    id,
    parentId: null,
    timestamp: new Date(START).toISOString(),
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

function sealEntry(id: string): CustomEntry<unknown> {
  return {
    type: "custom",
    customType: "orchestrator:phase-seal",
    id,
    parentId: null,
    timestamp: new Date(START).toISOString(),
    data: {},
  };
}

// ---------------------------------------------------------------------------
// Width budgets / ANSI safety / no leading blank line
// ---------------------------------------------------------------------------

describe("cards.ts - width-safe pure rendering", () => {
  for (const width of [140, 100, 70, 40, 20, 14, 10]) {
    test(`phase card and banner fit ${width} columns with intact ANSI`, () => {
      assertLinesFit(renderPhaseCardLines(phaseCard(), width, ansiTheme()), width);
      const closed = phaseCard({
        closed: true,
        closedReason: "handoff",
        closeTime: START + 1000,
      });
      assertLinesFit(renderPhaseCardLines(closed, width, ansiTheme()), width);
      assertLinesFit(renderBannerLines(bannerCard(), width, ansiTheme()), width);
      assertLinesFit(
        renderBannerLines(bannerCard({ aborted: true }), width, ansiTheme()),
        width,
      );
    });
  }

  test("phase card bottom rule uses the exact same semantic colour as the top rule", () => {
    const theme = taggedTheme();
    for (const role of ["planner", "executor"] as const) {
      const card = phaseCard({ role, card: { ...phaseCard().card, role } });
      const lines = renderPhaseCardLines(card, 100, theme);
      const top = lines[0]!;
      const bottom = lines.at(-1)!;
      assert.ok(top.includes("╭─") && bottom.includes("╰"), `${role}: missing card rules`);
      assert.equal(styleTags(bottom), styleTags(top), `${role}: top/bottom colours differ`);
      const token = role === "planner" ? "<fg:accent>" : "<fg:success>";
      assert.ok(styleTags(bottom).includes(token), `${role}: bottom lost ${token}`);
      assert.ok(!styleTags(bottom).includes("borderMuted"), `${role}: bottom fell back to dim grey`);
    }
  });

  test("completion banner bottom rule uses the exact same semantic colour as the top rule", () => {
    const theme = taggedTheme();
    for (const aborted of [false, true]) {
      const lines = renderBannerLines(bannerCard({ aborted }), 120, theme);
      const top = lines[0]!;
      const bottom = lines.at(-1)!;
      assert.ok(top.includes("╭─") && bottom.includes("╰"), `aborted=${aborted}: missing rules`);
      assert.equal(styleTags(bottom), styleTags(top), `aborted=${aborted}: top/bottom colours differ`);
      const token = aborted ? "<fg:warning>" : "<fg:success>";
      assert.ok(styleTags(bottom).includes(token), `aborted=${aborted}: bottom lost ${token}`);
      assert.ok(!styleTags(bottom).includes("borderMuted"), `aborted=${aborted}: bottom fell back to dim grey`);
    }
  });

  test("planner card uses the planner bar and executor card uses the executor bar", () => {
    const planner = renderPhaseCardLines(
      phaseCard({ role: "planner", card: { ...phaseCard().card, role: "planner", todos: [] } }),
      100,
      PLAIN_THEME,
    );
    const executor = renderPhaseCardLines(phaseCard(), 100, PLAIN_THEME);
    assert.ok(planner.some((line) => line.includes("┃")));
    assert.ok(executor.some((line) => line.includes("☑")));
    assert.ok(executor.some((line) => line.includes("☐")));
    assert.ok(executor.some((line) => line.includes("+2 more")));
  });

  test("banner is strictly 2-3 lines and never repeats the summary", () => {
    const lines = renderBannerLines(bannerCard(), 120, PLAIN_THEME);
    assert.ok(lines.length >= 2 && lines.length <= 3);
    assert.ok(lines[0]!.includes("✔ DONE"));
    assert.ok(lines.some((line) => line.includes("Alt+O: Inspect (/orchestrator view)")));
    assert.ok(!lines.some((line) => line.includes("long Markdown summary")));
    const aborted = renderBannerLines(bannerCard({ aborted: true }), 120, PLAIN_THEME);
    assert.ok(aborted[0]!.includes("✖ ABORTED"));
  });

  test("closed card shows steps / tools / failures / think statistics", () => {
    const lines = renderPhaseCardLines(
      phaseCard({ closed: true, closedReason: "handoff", closeTime: START + 1000 }),
      140,
      PLAIN_THEME,
    );
    const stats = lines.find((line) => line.includes("failures"));
    assert.ok(stats !== undefined);
    for (const token of ["steps", "tools", "failures", "think"]) {
      assert.ok(stats.includes(token), `missing ${token}`);
    }
  });

  test("P2-4(2): the +N more placeholder is clipped when the inner budget is tight", () => {
    for (const width of [10, 12, 14, 20]) {
      const lines = renderPhaseCardLines(phaseCard(), width, PLAIN_THEME);
      const more = lines.find((line) => line.includes("+"));
      assert.ok(more !== undefined, `width ${width}: placeholder missing`);
      assert.ok(displayWidth(more) <= width, `${width}: ${more}`);
    }
    // inner = 8 at width 10; `  +2 more` is 9 cells, so its tail must be cut.
    const tight = renderPhaseCardLines(phaseCard(), 10, PLAIN_THEME)
      .find((line) => line.includes("+"))!;
    assert.ok(!tight.includes("more"), `unclipped tail: ${tight}`);
    // At a comfortable width the full placeholder is still shown.
    const wide = renderPhaseCardLines(phaseCard(), 40, PLAIN_THEME);
    assert.ok(wide.some((line) => line.includes("+2 more")));
  });

  test("P0-3 verification: banner rounds follow Math.max(1, reviewRound + 1)", () => {
    const firstPass = plainLines(renderBannerLines(bannerCard({ reviewRound: 0 }), 120, PLAIN_THEME));
    assert.match(firstPass, /\b1 rounds\b/);
    const oneReject = plainLines(renderBannerLines(bannerCard({ reviewRound: 1 }), 120, PLAIN_THEME));
    assert.match(oneReject, /\b2 rounds\b/);
    const twoRejects = plainLines(renderBannerLines(bannerCard({ reviewRound: 2 }), 120, PLAIN_THEME));
    assert.match(twoRejects, /\b3 rounds\b/);
  });
});

// ---------------------------------------------------------------------------
// Proxy component: fresh snapshot, revision-bound cache, invalidate
// ---------------------------------------------------------------------------

describe("cards.ts - proxy component", () => {
  test("cardRevision refreshes content; the spinner follows runtime.spinnerTick", () => {
    const runtime = createSessionRuntime();
    const activate = roleEntry("role-1", "activate", "planner", {
      selection: { provider: "anthropic", model: "claude-opus-4-6", effort: "high" },
    });
    runtime.rehydrateFromBranch([activate]);
    const card = runtime.getCard("role-1");
    assert.ok(card !== undefined && card.kind === "phase");

    const renderer = createRoleEntryRenderer(runtime);
    const component = renderer(activate, OPTIONS, HOST_THEME);
    assert.ok(component !== undefined);

    const before = component.render(100);
    assert.deepEqual(component.render(100), before, "same width+revision+tick hits the cache");
    assert.ok(before.some((line) => line.includes("⠋")));

    // P2-4(3): only the shared 100ms frame advances the running card.
    runtime.advanceSpinnerTick();
    const ticked = component.render(100);
    assert.ok(ticked.some((line) => line.includes("⠙")), "spinner frame advanced with spinnerTick");

    // cardRevision still invalidates content without an explicit invalidate().
    runtime.recordToolStart("call-2", "bash", { args: ["echo hi"] });
    const after = component.render(100);
    assert.ok(after.join("\n").includes("bash"), "new revision refreshes the cached card");
  });

  test("P2-4(3): a closed card ignores spinnerTick and keeps its cache hit", () => {
    const runtime = createSessionRuntime();
    const activate = roleEntry("role-1", "activate", "planner");
    runtime.rehydrateFromBranch([activate]);
    const card = runtime.getCard("role-1") as OrchestratorPhaseCardEntry;
    card.closed = true;
    const renderer = createRoleEntryRenderer(runtime);
    const component = renderer(activate, OPTIONS, HOST_THEME);
    assert.ok(component !== undefined);
    const before = component.render(100);
    runtime.advanceSpinnerTick();
    assert.deepEqual(component.render(100), before, "static card must remain cache-hittable");
  });

  test("P2-4(1): a running card with phaseSteps 0 shows the live step counter", () => {
    const runtime = createSessionRuntime();
    const activate = roleEntry("role-1", "activate", "planner");
    runtime.rehydrateFromBranch([activate]);
    const card = runtime.getCard("role-1") as OrchestratorPhaseCardEntry;
    card.phaseSteps = 0;
    (runtime.getState() as { turnSteps: number }).turnSteps = 7;

    const renderer = createRoleEntryRenderer(runtime);
    const component = renderer(activate, OPTIONS, HOST_THEME);
    assert.ok(component !== undefined);
    const lines = component.render(140).join("\n");
    assert.match(lines, /steps 7/, "live steps must replace the stale zero");
    assert.doesNotMatch(lines, /steps 0/);
  });

  test("render always reads the latest card snapshot from the runtime", () => {
    const runtime = createSessionRuntime();
    const activate = roleEntry("role-1", "activate", "planner", {
      selection: { provider: "anthropic", model: "claude-opus-4-6", effort: "" },
    });
    runtime.rehydrateFromBranch([activate]);
    const renderer = createRoleEntryRenderer(runtime);
    const component = renderer(activate, OPTIONS, HOST_THEME);
    assert.ok(component !== undefined);
    const before = component.render(100).join("\n");

    runtime.recordToolStart("call-9", "git_inspect", { args: ["status"] });
    const after = component.render(100).join("\n");
    assert.notEqual(after, before, "new tool snapshot must be visible without rebuild()");
    assert.ok(after.includes("git_inspect"));
  });

  test("rebuild() re-call and invalidate() keep identical state", () => {
    const runtime = createSessionRuntime();
    const activate = roleEntry("role-1", "activate", "planner");
    runtime.rehydrateFromBranch([activate]);
    const renderer = createRoleEntryRenderer(runtime);
    const first = renderer(activate, OPTIONS, HOST_THEME);
    const rebuilt = renderer(activate, OPTIONS, HOST_THEME);
    assert.ok(first !== undefined && rebuilt !== undefined);
    assert.deepEqual(rebuilt.render(90), first.render(90));
    first.invalidate();
    assert.deepEqual(first.render(90), rebuilt.render(90));
  });

  test("control records and non-visual entries return undefined (zero lines)", () => {
    const runtime = createSessionRuntime();
    const renderer = createRoleEntryRenderer(runtime);
    assert.equal(renderer(roleEntry("off-1", "off", null), OPTIONS, HOST_THEME), undefined);
    assert.equal(
      renderer(roleEntry("model-1", "model-changed", null), OPTIONS, HOST_THEME),
      undefined,
    );
    assert.equal(
      renderer(roleEntry("activate-1", "activate", null), OPTIONS, HOST_THEME),
      undefined,
    );
    assert.equal(renderer(sealEntry("seal-1"), OPTIONS, HOST_THEME), undefined);
    assert.equal(
      createPhaseSealEntryRenderer(runtime)(sealEntry("seal-2"), OPTIONS, HOST_THEME),
      undefined,
    );
    assert.equal(createNoticeMessageRenderer()(
      {
        role: "custom",
        customType: "orchestrator:notice",
        content: "anchor",
        display: false,
        timestamp: 0,
      },
      MESSAGE_OPTIONS,
      HOST_THEME,
    ), undefined);
  });
});
