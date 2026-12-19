/**
 * Offline unit tests for the WP-14 configuration overlay (Layer 1).
 *
 * Pure draft/validation/diff helpers are tested directly. The interactive
 * component is exercised through a fake `ctx.ui.custom()` that captures the
 * factory (same harness shape as `inspector.test.ts`), so keyboard state
 * transitions and width invariants need no real terminal.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  stripTerminalSequences,
  visibleWidth,
  type TUI,
} from "@earendil-works/pi-tui";

/** `matchesKey()` consumes real terminal byte sequences, not symbolic ids. */
const ESC = String.fromCharCode(27);
const KEYS = {
  escape: ESC,
  space: " ",
  tab: "\t",
  up: `${ESC}[A`,
  down: `${ESC}[B`,
  left: `${ESC}[D`,
  right: `${ESC}[C`,
  enter: "\r",
  backspace: "\x7f",
  leftbracket: "[",
  rightbracket: "]",
} as const;

import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import type {
  ConfigDraft,
  ConfigDraftScope,
  ConfigOverlayContext,
  ConfigOverlayStore,
  DraftRoute,
  DraftValues,
  ModelChoiceInput,
} from "../../src/tui/config-overlay.ts";
import {
  buildConfigDraft,
  draftToPatch,
  EFFORT_CHOICES,
  EXECUTOR_STEP_CAP_VALUE_HINT,
  isDraftDirty,
  listModelChoices,
  openConfigOverlay,
  validateDraft,
} from "../../src/tui/config-overlay.ts";
import { plainStyleTheme, type TuiStyleTheme } from "../../src/tui/theme.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function file(patch: Partial<OrchestratorConfigFile> = {}): OrchestratorConfigFile {
  return {
    version: 1,
    enabled: true,
    workspaceScoped: true,
    planner: { provider: "anthropic", model: "claude-opus-4-6", effort: "high" },
    executor: { provider: "openai", model: "gpt-5", effort: "low" },
    executorStepCap: 0, // the built-in default: 0 = unlimited (WP-06c)
    toolFailThreshold: 2,
    maxReviewRounds: 10,
    workspaces: {},
    ...patch,
  };
}

const CWD = "/workspace/demo";

function withValues(draft: ConfigDraft, patch: Partial<DraftValues>): ConfigDraft {
  return { ...draft, values: { ...draft.values, ...patch } };
}

function withRoute(draft: ConfigDraft, role: "planner" | "executor", route: DraftRoute): ConfigDraft {
  return withValues(draft, { [role]: route } as Partial<DraftValues>);
}

function withNumber(draft: ConfigDraft, field: keyof DraftValues, value: number): ConfigDraft {
  return withValues(draft, { [field]: value } as Partial<DraftValues>);
}

const MODELS: readonly ModelChoiceInput[] = [
  { provider: "orchestrator", id: "orchestrator", name: "Orchestrator", api: "pi-virtual", reasoning: true },
  { provider: "custom", id: "helper", name: "Virtual helper", api: "pi-virtual", reasoning: true },
  { provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6", api: "anthropic-messages", reasoning: true },
  { provider: "openai", id: "gpt-5", name: "GPT-5", api: "openai-responses", reasoning: true },
];

// ---------------------------------------------------------------------------
// buildConfigDraft — provenance
// ---------------------------------------------------------------------------

describe("buildConfigDraft - field provenance", () => {
  test("global scope marks non-default global values as global", () => {
    const draft = buildConfigDraft(file(), "global", CWD);
    assert.equal(draft.scope, "global");
    assert.equal(draft.workspaceKey, CWD);
    assert.equal(draft.sources.planner.provider, "global");
    assert.equal(draft.sources.planner.effort, "global");
  assert.equal(draft.sources.executor.model, "global");
  // `enabled: true` is itself the built-in default.
  assert.equal(draft.sources.enabled, "default");
});

  test("global scope marks built-in default values as default", () => {
    const draft = buildConfigDraft(file(), "global", CWD);
    assert.equal(draft.sources.executorStepCap, "default");
    assert.equal(draft.sources.toolFailThreshold, "default");
    assert.equal(draft.sources.maxReviewRounds, "default");
  });

  test("the Executor Step Cap row documents the built-in default 0 = unlimited", () => {
    const draft = buildConfigDraft(file(), "global", CWD);
    assert.equal(draft.values.executorStepCap, 0);
    assert.equal(EXECUTOR_STEP_CAP_VALUE_HINT, "0-500, 0 = unlimited");
  });

  test("workspace scope marks overridden leaves as workspace and inherited ones as global/default", () => {
    const config = file({
      workspaces: {
        [CWD]: {
          planner: { effort: "low" },
          executorStepCap: 50,
        },
      },
    });
    const draft = buildConfigDraft(config, "workspace", CWD);
    assert.equal(draft.sources.planner.effort, "workspace");
    assert.equal(draft.sources.executorStepCap, "workspace");
    // Not overridden: provider comes from the global file (non-default).
    assert.equal(draft.sources.planner.provider, "global");
    // Not overridden and equal to the built-in default.
    assert.equal(draft.sources.maxReviewRounds, "default");
    // Effective values merge the two layers.
    assert.equal(draft.values.planner.effort, "low");
    assert.equal(draft.values.planner.provider, "anthropic");
    assert.equal(draft.values.executorStepCap, 50);
    assert.equal(draft.values.maxReviewRounds, 10);
  });

  test("workspace draft normalizes a trailing separator in cwd", () => {
    const config = file({ workspaces: { [CWD]: { enabled: false } } });
    const draft = buildConfigDraft(config, "workspace", `${CWD}/`);
    assert.equal(draft.workspaceKey, CWD);
    assert.equal(draft.values.enabled, false);
    assert.equal(draft.sources.enabled, "workspace");
    assert.equal(isDraftDirty(draft), false);
  });

  test("a workspace override is ignored when workspaceScoped is off", () => {
    const config = file({
      workspaceScoped: false,
      workspaces: { [CWD]: { enabled: false } },
    });
    const draft = buildConfigDraft(config, "workspace", CWD);
    assert.equal(draft.values.enabled, true);
    assert.notEqual(draft.sources.enabled, "workspace");
    assert.equal(draft.sources.enabled, "default");
  });
});

// ---------------------------------------------------------------------------
// validateDraft — every error path
// ---------------------------------------------------------------------------

describe("validateDraft - error paths", () => {
  test("a complete draft is valid and reports no errors", () => {
    assert.deepEqual(validateDraft(buildConfigDraft(file(), "global", CWD), "global"), []);
    assert.deepEqual(validateDraft(buildConfigDraft(file(), "workspace", CWD), "workspace"), []);
  });

  test("disabled with no routes skips route checks", () => {
    const draft = withValues(buildConfigDraft(file(), "global", CWD), {
      enabled: false,
      planner: { provider: "", model: "", effort: "" },
      executor: { provider: "", model: "", effort: "" },
    });
    assert.deepEqual(validateDraft(draft, "global"), []);
  });

  test("required provider and model are enforced when enabled", () => {
    const draft = withRoute(buildConfigDraft(file(), "global", CWD), "planner", {
      provider: "",
      model: "",
      effort: "",
    });
    const errors = validateDraft(draft, "global");
    assert.ok(errors.some(e => e.includes("planner: provider is required.")));
    assert.ok(errors.some(e => e.includes("planner: model is required.")));
  });

  test("the virtual orchestrator provider is rejected as self-recursion", () => {
    const draft = withRoute(buildConfigDraft(file(), "global", CWD), "executor", {
      provider: "orchestrator",
      model: "orchestrator",
      effort: "",
    });
    const errors = validateDraft(draft, "global");
    assert.ok(errors.some(e => e.includes("virtual 'orchestrator' provider cannot be used as a route")));
  });

  test("planner and executor must differ as a full route triple", () => {
    const same: DraftRoute = { provider: "anthropic", model: "claude-opus-4-6", effort: "high" };
    const draft = withRoute(buildConfigDraft(file(), "global", CWD), "executor", same);
    const errors = validateDraft(draft, "global");
    assert.ok(errors.some(e => e.includes("Planner and Executor must use different provider/model/effort routes.")));
  });

  test("the same physical model with a different effort is allowed", () => {
    const draft = withRoute(buildConfigDraft(file(), "global", CWD), "executor", {
      provider: "anthropic",
      model: "claude-opus-4-6",
      effort: "low",
    });
    assert.deepEqual(validateDraft(draft, "global"), []);
  });

  test("an illegal effort value is rejected", () => {
    const draft = withRoute(buildConfigDraft(file(), "global", CWD), "planner", {
      provider: "anthropic",
      model: "claude-opus-4-6",
      effort: "bogus",
    });
    const errors = validateDraft(draft, "global");
    assert.ok(errors.some(e => e.includes("effort must be empty or one of the seven thinking levels")));
  });

  test("all three numeric limits enforce their integer bounds", () => {
    const cases: readonly [keyof DraftValues, number, number][] = [
      ["executorStepCap", 0, 500],
      ["toolFailThreshold", 1, 20],
      ["maxReviewRounds", 1, 20],
    ];
    for (const [field, min, max] of cases) {
      const below = validateDraft(withNumber(buildConfigDraft(file(), "global", CWD), field, min - 1), "global");
      assert.ok(below.some(e => e.includes(`${String(field)} must be an integer between ${min} and ${max}.`)));
      const above = validateDraft(withNumber(buildConfigDraft(file(), "global", CWD), field, max + 1), "global");
      assert.ok(above.some(e => e.includes(`${String(field)} must be an integer between ${min} and ${max}.`)));
    }
    const fractional = validateDraft(withNumber(buildConfigDraft(file(), "global", CWD), "executorStepCap", 30.5), "global");
    assert.ok(fractional.some(e => e.includes("executorStepCap must be an integer")));
  });

  test("errors are prefixed with the edited scope", () => {
    const draft = withRoute(buildConfigDraft(file(), "workspace", CWD), "planner", {
      provider: "",
      model: "",
      effort: "",
    });
    assert.ok(validateDraft(draft, "workspace").every(e => e.startsWith("Workspace: ")));
  });
});

// ---------------------------------------------------------------------------
// draftToPatch — minimal diff and null clearing
// ---------------------------------------------------------------------------

describe("draftToPatch - minimal diff", () => {
  test("an untouched draft yields an empty patch", () => {
    const draft = buildConfigDraft(file(), "global", CWD);
    assert.deepEqual(draftToPatch(draft, "global"), {});
    assert.equal(isDraftDirty(draft), false);
  });

  test("only the edited leaf is emitted", () => {
    const draft = withRoute(buildConfigDraft(file(), "global", CWD), "planner", {
      provider: "openai",
      model: "claude-opus-4-6",
      effort: "high",
    });
    const patch = draftToPatch(draft, "global");
    assert.deepEqual(patch, { planner: { provider: "openai" } });
  });

  test("global scope emits null to restore a built-in default", () => {
    const config = file({ executorStepCap: 45 });
    const draft = withNumber(buildConfigDraft(config, "global", CWD), "executorStepCap", 0);
    assert.deepEqual(draftToPatch(draft, "global"), { executorStepCap: null });
  });

  test("workspace scope emits null to revert an inherited leaf", () => {
    const config = file({
      workspaces: { [CWD]: { planner: { effort: "low" }, toolFailThreshold: 7 } },
    });
    const draft = buildConfigDraft(config, "workspace", CWD);
    const reverted = withRoute(draft, "planner", {
      provider: "anthropic",
      model: "claude-opus-4-6",
      effort: "high", // equals the global layer -> clear the override
    });
    assert.deepEqual(draftToPatch(reverted, "workspace"), { planner: { effort: null } });

    const clearedNumber = withNumber(draft, "toolFailThreshold", 2);
    assert.deepEqual(draftToPatch(clearedNumber, "workspace"), { toolFailThreshold: null });
  });

  test("workspace scope emits concrete values for new overrides", () => {
    const draft = withNumber(buildConfigDraft(file(), "workspace", CWD), "maxReviewRounds", 4);
    assert.deepEqual(draftToPatch(draft, "workspace"), { maxReviewRounds: 4 });
  });
});

// ---------------------------------------------------------------------------
// Model picker — virtual models excluded, fuzzy filter applied
// ---------------------------------------------------------------------------

describe("listModelChoices", () => {
  test("excludes the virtual self-recursion provider and all pi-virtual entries", () => {
    const choices = listModelChoices(MODELS);
    assert.deepEqual(choices.map(c => `${c.provider}/${c.id}`), [
      "anthropic/claude-opus-4-6",
      "openai/gpt-5",
    ]);
    assert.ok(choices.every(c => c.provider !== "orchestrator"));
  });

  test("fuzzy-filters by provider/id and name", () => {
    assert.deepEqual(listModelChoices(MODELS, "gpt").map(c => c.id), ["gpt-5"]);
    assert.deepEqual(listModelChoices(MODELS, "anthropic/claude").map(c => c.id), ["claude-opus-4-6"]);
    assert.deepEqual(listModelChoices(MODELS, "opus 4.6").map(c => c.id), ["claude-opus-4-6"]);
    assert.deepEqual(listModelChoices(MODELS, "virtual"), []);
  });

  test("effort choices are the inherit sentinel plus seven thinking levels", () => {
    assert.deepEqual(
      EFFORT_CHOICES.map(choice => choice.value),
      ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
    );
    assert.equal(EFFORT_CHOICES[0]?.label, "default (inherit)");
  });
});

// ---------------------------------------------------------------------------
// Interactive component — mount harness
// ---------------------------------------------------------------------------

interface Captured {
  readonly component: {
    focused: boolean;
    render(width: number): string[];
    handleInput?(data: string): void;
    invalidate(): void;
    dispose?(): void;
  };
  readonly options: Record<string, unknown>;
  readonly closed: () => number;
  readonly chars: (text: string) => void;
  readonly key: (name: keyof typeof KEYS) => void;
  readonly lines: (width: number) => string[];
  readonly notifications: readonly string[];
}

function fakeStore(config: OrchestratorConfigFile = file()): ConfigOverlayStore {
  return {
    load: () => ({ config, revision: null }),
    save: () => ({ ok: true, revision: { mtimeMs: 1, size: 1 } }),
  };
}

function mount(
  store: ConfigOverlayStore = fakeStore(),
  models: readonly ModelChoiceInput[] = MODELS,
  cwd = CWD,
  theme: TuiStyleTheme = plainStyleTheme(),
  rows = 24,
): Captured {
  let factory: ((tui: TUI, theme: TuiStyleTheme, kb: unknown, done: () => void) => Captured["component"]) | undefined;
  let options: Record<string, unknown> | undefined;
  let closed = 0;
  const notifications: string[] = [];
  const ctx = {
    ui: {
      custom: (capturedFactory: unknown, capturedOptions: unknown): Promise<void> => {
        factory = capturedFactory as typeof factory;
        options = capturedOptions as Record<string, unknown>;
        return Promise.resolve();
      },
      notify: (message: string, type = "info"): void => {
        notifications.push(`${type}:${message}`);
      },
    },
    cwd,
    modelRegistry: { getAvailable: () => models },
  } as unknown as ConfigOverlayContext;
  void openConfigOverlay(ctx, { configStore: store });
  assert.ok(factory, "ui.custom factory must be supplied");
  assert.ok(options, "ui.custom options must be supplied");
  const tui = { requestRender: (): void => {}, terminal: { rows } } as unknown as TUI;
  const component = (factory as NonNullable<typeof factory>)(tui, theme, {}, () => { closed += 1; });
  return {
    component,
    options: options as Record<string, unknown>,
    closed: () => closed,
    chars: (text: string): void => {
      for (const ch of text) component.handleInput?.(ch);
    },
    key: (name: keyof typeof KEYS): void => {
      component.handleInput?.(KEYS[name]);
    },
    lines: (width: number): string[] => component.render(width),
    notifications,
  };
}

function plainLines(lines: readonly string[]): string[] {
  return lines.map(line => stripTerminalSequences(line));
}

// ---------------------------------------------------------------------------
// Overlay contract + Esc two-step protection
// ---------------------------------------------------------------------------

describe("openConfigOverlay - contract and Esc guard", () => {
  test("uses a centered 88% overlay", () => {
    const mounted = mount();
    assert.equal(mounted.options["overlay"], true);
    assert.deepEqual(mounted.options["overlayOptions"], {
      width: "88%",
      maxHeight: "88%",
      anchor: "center",
    });
  });

  test("Esc closes immediately when there are no unsaved changes", () => {
    const mounted = mount();
    mounted.key("escape");
    assert.equal(mounted.closed(), 1);
  });

  test("the first Esc only warns, the second Esc discards and closes", () => {
    const mounted = mount();
    // Move to the Executor Step Cap row (index 3) and raise it: dirty.
    mounted.key("down");
    mounted.key("down");
    mounted.key("down");
    mounted.key("right");
    assert.ok(mounted.lines(100).join("\n").includes("[unsaved]"));

    mounted.key("escape");
    assert.equal(mounted.closed(), 0);
    assert.ok(
      mounted.lines(100).join("\n").includes("Unsaved changes. Press Esc again to discard."),
    );

    mounted.key("escape");
    assert.equal(mounted.closed(), 1);
  });

  test("'r' discards an unconfirmed draft so Esc closes in one step", () => {
    const mounted = mount();
    mounted.key("down");
    mounted.key("down");
    mounted.key("down");
    mounted.key("right");
    mounted.chars("r");
    assert.ok(!mounted.lines(100).join("\n").includes("[unsaved]"));
    mounted.key("escape");
    assert.equal(mounted.closed(), 1);
  });

  test("Tab and [ / ] switch scope", () => {
    const mounted = mount();
    assert.ok(mounted.lines(100).join("\n").includes("Global"));
    mounted.key("tab");
    assert.ok(mounted.lines(100).join("\n").includes("Workspace: workspace/demo"));
    mounted.key("leftbracket");
    assert.ok(mounted.lines(100).join("\n").includes("Global"));
  });

  test("the model picker filters virtual models and supports effort", () => {
    const mounted = mount();
    mounted.key("down");
    mounted.key("enter"); // open Planner model picker
    mounted.chars("gpt");
    const filtered = plainLines(mounted.lines(100)).join("\n");
    assert.ok(filtered.includes("openai/gpt-5"));
    assert.ok(!filtered.includes("orchestrator/orchestrator"));
    mounted.key("enter"); // select GPT-5 -> reasoning -> effort mode
    mounted.chars("max");
    const effortLines = plainLines(mounted.lines(100)).join("\n");
    assert.ok(effortLines.includes("Effort") === false || effortLines.includes("max"));
    mounted.key("down");
    mounted.key("enter");
    const rendered = plainLines(mounted.lines(100)).join("\n");
    assert.ok(rendered.includes("openai/gpt-5"));
  });

  test("a save conflict shows the reload hint and 'r' reloads from disk", () => {
    let loadCount = 0;
    let expectedAtSave: unknown;
    const store: ConfigOverlayStore = {
      load: () => {
        loadCount += 1;
        return {
          config: file({ executorStepCap: loadCount >= 2 ? 42 : 30 }),
          revision: { mtimeMs: loadCount, size: 1 },
        };
      },
      save: (_next, expected) => {
        expectedAtSave = expected;
        return {
          ok: false,
          conflict: true,
          expected,
          actual: { mtimeMs: 99, size: 1 },
          message: "Configuration changed on disk; reload before saving.",
        };
      },
    };
    const mounted = mount(store);
    mounted.key("down");
    mounted.key("down");
    mounted.key("down");
    mounted.key("right"); // dirty
    mounted.chars("s");
    // The lock must fence on the revision observed when the overlay opened.
    assert.deepEqual(expectedAtSave, { mtimeMs: 1, size: 1 });
    const conflictText = plainLines(mounted.lines(100)).join("\n");
    assert.ok(conflictText.includes("Save conflict"));
    assert.ok(conflictText.includes("Press 'r' to reload"));

    mounted.chars("r");
    const reloadedText = plainLines(mounted.lines(100)).join("\n");
    assert.ok(reloadedText.includes("Reloaded configuration from disk."));
    assert.ok(reloadedText.includes("42"));
    assert.ok(!reloadedText.includes("[unsaved]"));
    assert.equal(mounted.closed(), 0);
  });

  test("saving a valid draft reports Saved and calls onSaved", async () => {
    let savedCalls = 0;
    const store = fakeStore();
    const originalSave = store.save;
    (store as { save: typeof store.save }).save = (next, expected) => {
      savedCalls += 1;
      return originalSave(next, expected);
    };
    let onSavedCalls = 0;
    let factory: ((tui: TUI, theme: TuiStyleTheme, kb: unknown, done: () => void) => Captured["component"]) | undefined;
    const ctx = {
      ui: { custom: (f: unknown): Promise<void> => { factory = f as typeof factory; return Promise.resolve(); } },
      cwd: CWD,
      modelRegistry: { getAvailable: () => MODELS },
    } as unknown as ConfigOverlayContext;
    void openConfigOverlay(ctx, { configStore: store }, () => { onSavedCalls += 1; });
    const component = (factory as NonNullable<typeof factory>)(
      { requestRender: (): void => {} } as unknown as TUI,
      plainStyleTheme(),
      {},
      () => {},
    );
    component.handleInput?.("s");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(savedCalls, 0, "an unchanged draft is not persisted");

    component.handleInput?.(KEYS.down);
    component.handleInput?.(KEYS.down);
    component.handleInput?.(KEYS.down);
    component.handleInput?.("+");
    component.handleInput?.("s");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(savedCalls, 1);
    assert.equal(onSavedCalls, 1);
    assert.ok(plainLines(component.render(100)).join("\n").includes("Saved"));
  });
});

// ---------------------------------------------------------------------------
// Width invariants — 140 / 100 / 70 / 40 columns, all modes
// ---------------------------------------------------------------------------

describe("config overlay - width invariants", () => {
  for (const width of [140, 100, 70, 40]) {
    test(`no line exceeds ${width} columns (list and status states)`, () => {
      const mounted = mount();
      for (const data of mounted.lines(width)) {
        assert.ok(visibleWidth(stripTerminalSequences(data)) <= width, data);
      }
      // Validation-error status line after an invalid save attempt.
      const invalid = mount();
      invalid.chars("s");
      for (const data of invalid.lines(width)) {
        assert.ok(visibleWidth(stripTerminalSequences(data)) <= width, data);
      }
    });

    test(`no line exceeds ${width} columns (model and effort pickers)`, () => {
      const mounted = mount();
      mounted.key("down");
      mounted.key("enter");
      for (const data of mounted.lines(width)) {
        assert.ok(visibleWidth(stripTerminalSequences(data)) <= width, data);
      }
      mounted.key("enter");
      for (const data of mounted.lines(width)) {
        assert.ok(visibleWidth(stripTerminalSequences(data)) <= width, data);
      }
    });
  }

  test("very narrow widths stay within the column budget", () => {
    const mounted = mount();
    for (const width of [0, 1, 2, 8, 16]) {
      for (const data of mounted.lines(width)) {
        assert.ok(visibleWidth(stripTerminalSequences(data)) <= width, data);
      }
    }
  });

  test("every ESC byte starts a complete terminal sequence", () => {
    const mounted = mount();
    for (const data of mounted.lines(70)) {
      for (let i = 0; i < data.length; i += 1) {
        if (data[i] === "\u001b") assert.equal(data[i + 1], "[");
      }
      assert.ok(!data.endsWith("\u001b"));
    }
  });
});

// ---------------------------------------------------------------------------
// P1-13 / P1-9 / P2-1 / P2-6 regressions
// ---------------------------------------------------------------------------

describe("config overlay - P1-13 / P1-9 / P2-1 / P2-6 regressions", () => {
  test("workspace source lookup tolerates a trailing slash in the stored key", () => {
    const config = file({
      workspaces: { [`${CWD}/`]: { planner: { effort: "low" } } },
    });
    const draft = buildConfigDraft(config, "workspace", CWD);
    assert.equal(draft.values.planner.effort, "low");
    assert.equal(draft.sources.planner.effort, "workspace");
    assert.equal(draft.sources.planner.provider, "global", "unoverridden leaves keep global provenance");
  });

  test("commitModel followed by Esc preserves the previous model and effort", () => {
    const mounted = mount();
    mounted.key("down");
    mounted.key("enter"); // planner model picker; fixture effort = high
    mounted.chars("gpt");
    mounted.key("enter"); // select reasoning GPT-5 -> Effort picker
    const effortText = plainLines(mounted.lines(100)).join("\n");
    assert.ok(effortText.includes("Planner Effort"));
    assert.match(effortText, />\s+high\b/, "Effort cursor starts on the existing effort");

    mounted.key("escape");
    const listText = plainLines(mounted.lines(100)).join("\n");
    const plannerRow = listText.split("\n").find(line => line.includes("Planner Model")) ?? "";
    assert.ok(plannerRow.includes("anthropic/claude-opus-4-6 (high)"), "original route and effort remain");
    assert.ok(!plannerRow.includes("gpt-5"), "pending model must not be committed on Esc");
    assert.ok(!listText.includes("[unsaved]"));
  });

  test("model picker keeps a bounded window and the cursor visible for 65 models", () => {
    const many: ModelChoiceInput[] = Array.from({ length: 65 }, (_, index) => ({
      provider: "anthropic",
      id: `m${String(index).padStart(2, "0")}`,
      name: `Model ${index}`,
      api: "anthropic-messages",
      reasoning: false,
    }));
    const mounted = mount(fakeStore(), many, CWD, plainStyleTheme(), 24);
    mounted.key("down");
    mounted.key("enter");
    const first = plainLines(mounted.lines(100)).join("\n");
    assert.ok(first.includes("showing 1-12 of 65"));
    assert.ok(!first.includes("m60"), "the first window must not overflow the terminal");
    assert.ok(mounted.lines(100).length <= 24);

    for (let index = 0; index < 50; index += 1) mounted.key("down");
    const scrolled = plainLines(mounted.lines(100)).join("\n");
    const match = scrolled.match(/showing (\d+)-(\d+) of 65/);
    assert.ok(match !== null, "scrolling hint must be visible");
    const from = Number(match[1]);
    const to = Number(match[2]);
    assert.ok(from <= 51 && to >= 51, "row 51 (0-based cursor 50) must be inside the window");
    assert.ok(scrolled.includes("m50"), "the cursor entry itself must be rendered");
    assert.ok(mounted.lines(100).length <= 24);
  });

  test("Kitty CSI-u printable keys feed the model search", () => {
    const mounted = mount();
    mounted.key("down");
    mounted.key("enter");
    for (const ch of "gpt") {
      mounted.component.handleInput?.(`\x1b[${ch.codePointAt(0) ?? 0}u`);
    }
    const text = plainLines(mounted.lines(100)).join("\n");
    assert.ok(text.includes("Query: gpt"));
    assert.ok(text.includes("openai/gpt-5"));
    assert.ok(!text.includes("anthropic/claude-opus-4-6"));
  });

  test("a load warning is notified to the user", () => {
    const warning = "executorStepCap was out of range and reset to the default.";
    const store: ConfigOverlayStore = {
      ...fakeStore(),
      load: () => ({ config: file(), revision: null, warning }),
    };
    const mounted = mount(store);
    assert.deepEqual(mounted.notifications, [`warning:${warning}`]);
  });

  test("Global scope toggles Workspace Overrides and persists it; Workspace scope cannot", () => {
    let savedNext: OrchestratorConfigFile | undefined;
    const store: ConfigOverlayStore = {
      load: () => ({ config: file(), revision: null }),
      save: (next) => {
        savedNext = next;
        return { ok: true, revision: { mtimeMs: 1, size: 1 } };
      },
    };
    const mounted = mount(store);
    for (let index = 0; index < 7; index += 1) mounted.key("down");
    assert.match(plainLines(mounted.lines(100)).join("\n"), /Workspace Overrides\s+On/);

    mounted.key("space");
    const dirty = plainLines(mounted.lines(100)).join("\n");
    assert.ok(dirty.includes("[unsaved]"));
    assert.match(dirty, /Workspace Overrides\s+Off/);
    mounted.chars("s");
    assert.equal(savedNext?.workspaceScoped, false);

    mounted.key("tab"); // Workspace scope: the switch is read-only here.
    for (let index = 0; index < 7; index += 1) mounted.key("down");
    mounted.key("space");
    assert.ok(
      plainLines(mounted.lines(100)).join("\n").includes("can only be changed in the Global scope"),
    );
  });
});

// ---------------------------------------------------------------------------
// ADR-0005 — muteIntermediateText Global toggle row
// ---------------------------------------------------------------------------

describe("config overlay - muteIntermediateText toggle row", () => {
  test("draft provenance: absent = default On, explicit false = global", () => {
    const on = buildConfigDraft(file(), "global", CWD);
    assert.equal(on.values.muteIntermediateText, true);
    assert.equal(on.sources.muteIntermediateText, "default");

    const off = buildConfigDraft(file({ muteIntermediateText: false }), "global", CWD);
    assert.equal(off.values.muteIntermediateText, false);
    assert.equal(off.sources.muteIntermediateText, "global");
  });

  test("renders Mute Intermediates, toggles Off, saves false, then reverts to default true", () => {
    const saved: OrchestratorConfigFile[] = [];
    const store: ConfigOverlayStore = {
      load: () => ({ config: file(), revision: null }),
      save: (next) => {
        saved.push(next);
        return { ok: true, revision: { mtimeMs: 1, size: 1 } };
      },
    };
    const mounted = mount(store, MODELS, CWD, plainStyleTheme(), 36);
    for (let index = 0; index < 10; index += 1) mounted.key("down");
    assert.match(
      plainLines(mounted.lines(100)).join("\n"),
      /Mute Intermediates\s+On/,
      "the Mute row sits at index 10 and is On by default",
    );

    mounted.key("space");
    const dirty = plainLines(mounted.lines(100)).join("\n");
    assert.ok(dirty.includes("[unsaved]"));
    assert.match(dirty, /Mute Intermediates\s+Off/);
    mounted.chars("s");
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.muteIntermediateText, false, "Off persists false to the global file");
    assert.ok(mounted.lines(100).join("\n").includes("Saved"));

    // Revert to On: the default value emits null and the store receives a
    // normalized file with muteIntermediateText back to true.
    mounted.key("space");
    mounted.chars("s");
    assert.equal(saved.length, 2);
    assert.equal(saved[1]?.muteIntermediateText, true, "On restores the built-in default true");
  });

  test("Workspace scope cannot toggle the Global-only Mute row", () => {
    const store = fakeStore();
    const mounted = mount(store, MODELS, CWD, plainStyleTheme(), 36);
    mounted.key("tab"); // Workspace scope resets the cursor to row 0.
    for (let index = 0; index < 10; index += 1) mounted.key("down");
    assert.match(plainLines(mounted.lines(100)).join("\n"), /Mute Intermediates\s+On/);
    mounted.key("space");
    assert.ok(
      plainLines(mounted.lines(100)).join("\n").includes("Global-only"),
      "the Mute switch is read-only in the Workspace scope",
    );
  });
});

// ---------------------------------------------------------------------------
// WP-12 — askStyle / plannerExtraTools rows (Global + Workspace)
// ---------------------------------------------------------------------------

describe("config overlay - askStyle and plannerExtraTools rows (WP-12)", () => {
  test("draft provenance: absent leaves are default, configured leaves are global", () => {
    const draft = buildConfigDraft(file(), "global", CWD);
    assert.equal(draft.values.askStyle, "");
    assert.deepEqual(draft.values.plannerExtraTools, []);
    assert.equal(draft.sources.askStyle, "default");
    assert.equal(draft.sources.plannerExtraTools, "default");

    const configured = buildConfigDraft(
      file({ askStyle: "none", plannerExtraTools: ["web_search"] }),
      "global",
      CWD,
    );
    assert.equal(configured.values.askStyle, "none");
    assert.deepEqual(configured.values.plannerExtraTools, ["web_search"]);
    assert.equal(configured.sources.askStyle, "global");
    assert.equal(configured.sources.plannerExtraTools, "global");
  });

  test("workspace provenance: an override wins, otherwise the global layer shows through", () => {
    const overridden = file({
      askStyle: "none",
      plannerExtraTools: ["base_tool"],
      workspaces: { [CWD]: { askStyle: "categories", plannerExtraTools: ["extra_tool"] } },
    });
    const draft = buildConfigDraft(overridden, "workspace", CWD);
    assert.equal(draft.values.askStyle, "categories");
    assert.deepEqual(draft.values.plannerExtraTools, ["extra_tool"]);
    assert.equal(draft.sources.askStyle, "workspace");
    assert.equal(draft.sources.plannerExtraTools, "workspace");

    const inherited = file({ askStyle: "none", plannerExtraTools: ["base_tool"] });
    const notOverridden = buildConfigDraft(inherited, "workspace", CWD);
    assert.equal(notOverridden.values.askStyle, "none");
    assert.deepEqual(notOverridden.values.plannerExtraTools, ["base_tool"]);
    assert.equal(notOverridden.sources.askStyle, "global");
    assert.equal(notOverridden.sources.plannerExtraTools, "global");
  });

  test("draftToPatch emits the WP-06 leaves and null on revert to the default", () => {
    const draft = buildConfigDraft(file(), "global", CWD);
    assert.deepEqual(
      draftToPatch(withValues(draft, { askStyle: "none", plannerExtraTools: ["a", "b"] }), "global"),
      { askStyle: "none", plannerExtraTools: ["a", "b"] },
    );
    const configured = buildConfigDraft(
      file({ askStyle: "none", plannerExtraTools: ["a"] }),
      "global",
      CWD,
    );
    assert.deepEqual(
      draftToPatch(withValues(configured, { askStyle: "", plannerExtraTools: [] }), "global"),
      { askStyle: null, plannerExtraTools: null },
    );
  });

  test("workspace scope emits null (inherit global) when an override is reverted", () => {
    const config = file({
      askStyle: "none",
      plannerExtraTools: ["base_tool"],
      workspaces: { [CWD]: { askStyle: "categories", plannerExtraTools: ["extra_tool"] } },
    });
    const draft = buildConfigDraft(config, "workspace", CWD);
    assert.deepEqual(
      draftToPatch(withValues(draft, { askStyle: "none", plannerExtraTools: ["base_tool"] }), "workspace"),
      { askStyle: null, plannerExtraTools: null },
    );
    // An explicit clear that differs from the global list stays concrete.
    const clear = buildConfigDraft(file({ plannerExtraTools: ["base_tool"] }), "workspace", CWD);
    assert.deepEqual(
      draftToPatch(withValues(clear, { plannerExtraTools: [] }), "workspace"),
      { plannerExtraTools: [] },
    );
  });

  test("a blank workspace askStyle is not a workspace override (S-6a/S-6b)", () => {
    const config = file({
      askStyle: "none",
      workspaces: { [CWD]: { askStyle: "   " } },
    });
    const draft = buildConfigDraft(config, "workspace", CWD);
    // The global leaf shows through in both value and provenance...
    assert.equal(draft.values.askStyle, "none");
    assert.equal(draft.sources.askStyle, "global");
    // ...and the untouched draft is not dirty against its baseline.
    assert.equal(draft.values.askStyle, draft.baseline.askStyle);
    assert.equal(isDraftDirty(draft), false);

    const empty = file({ askStyle: "none", workspaces: { [CWD]: { askStyle: "" } } });
    const emptyDraft = buildConfigDraft(empty, "workspace", CWD);
    assert.equal(emptyDraft.values.askStyle, "none");
    assert.equal(emptyDraft.sources.askStyle, "global");
  });

  test("clearing a workspace askStyle emits null, never a blank override (S-6c)", () => {
    const config = file({
      askStyle: "none",
      workspaces: { [CWD]: { askStyle: "categories" } },
    });
    const draft = buildConfigDraft(config, "workspace", CWD);
    // The user empties the field while the global value is non-empty: the
    // workspace leaf must be deleted (null), not rewritten as an explicit "".
    assert.deepEqual(draftToPatch(withValues(draft, { askStyle: "" }), "workspace"), {
      askStyle: null,
    });
    assert.deepEqual(draftToPatch(withValues(draft, { askStyle: "   " }), "workspace"), {
      askStyle: null,
    });
  });

  test("both rows render in the Global scope and typed values persist", () => {
    let savedNext: OrchestratorConfigFile | undefined;
    const store: ConfigOverlayStore = {
      load: () => ({ config: file(), revision: null }),
      save: (next) => {
        savedNext = next;
        return { ok: true, revision: { mtimeMs: 1, size: 1 } };
      },
    };
    const mounted = mount(store, MODELS, CWD, plainStyleTheme(), 36);

    // Global scope renders both rows with their empty placeholders.
    const globalText = plainLines(mounted.lines(100)).join("\n");
    assert.match(globalText, /Ask Style\s+Not set — ask once; "none" = agent decides/);
    assert.match(globalText, /Planner Extra Tools\s+\(none\)/);

    // askStyle: open the editor, type, commit, save.
    for (let index = 0; index < 21; index += 1) mounted.key("down");
    mounted.key("enter");
    assert.ok(plainLines(mounted.lines(100)).join("\n").includes("Edit Ask Style"));
    mounted.chars("none");
    mounted.key("enter");
    const dirty = plainLines(mounted.lines(100)).join("\n");
    assert.ok(dirty.includes("[unsaved]"));
    assert.match(dirty, /Ask Style\s+none/);
    mounted.chars("s");
    assert.equal(savedNext?.askStyle, "none");
    assert.ok(mounted.lines(100).join("\n").includes("Saved"));

    // plannerExtraTools: CSV input commits as a trimmed list.
    for (let index = 0; index < 22; index += 1) mounted.key("down");
    mounted.key("enter");
    assert.ok(plainLines(mounted.lines(100)).join("\n").includes("Edit Planner Extra Tools"));
    mounted.chars("t1,t2");
    mounted.key("enter");
    assert.match(plainLines(mounted.lines(100)).join("\n"), /Planner Extra Tools\s+t1, t2/);
    mounted.chars("s");
    assert.deepEqual(savedNext?.plannerExtraTools, ["t1", "t2"]);
  });

  test("workspace scope shows Inherit global and reverting the text clears the override", () => {
    const config = file({
      askStyle: "none",
      plannerExtraTools: ["base_tool"],
      workspaces: { [CWD]: { askStyle: "categories", plannerExtraTools: ["extra_tool"] } },
    });
    let savedNext: OrchestratorConfigFile | undefined;
    const store: ConfigOverlayStore = {
      load: () => ({ config, revision: null }),
      save: (next) => {
        savedNext = next;
        return { ok: true, revision: { mtimeMs: 1, size: 1 } };
      },
    };
    const mounted = mount(store, MODELS, CWD, plainStyleTheme(), 36);
    mounted.key("tab"); // Workspace scope: cursor resets to row 0.

    // Overridden rows show the workspace value with a [workspace] source;
    // reverting to the global layer's value marks them Inherit global.
    for (let index = 0; index < 21; index += 1) mounted.key("down");
    assert.match(plainLines(mounted.lines(100)).join("\n"), /Ask Style\s+categories\s+\[workspace\]/);
    mounted.key("down");
    assert.match(
      plainLines(mounted.lines(100)).join("\n"),
      /Planner Extra Tools\s+extra_tool\s+\[workspace\]/,
    );
    mounted.key("up");

    // The editor starts from the current value; Esc cancels unchanged.
    mounted.key("enter");
    const editor = plainLines(mounted.lines(100)).join("\n");
    assert.ok(editor.includes("Edit Ask Style"));
    assert.ok(editor.includes("categories_"));
    mounted.key("escape");
    assert.ok(!plainLines(mounted.lines(100)).join("\n").includes("[unsaved]"));

    // Clear the buffer, type the global value back, commit, save: the
    // override leaf is deleted so the global layer supplies askStyle.
    mounted.key("enter");
    for (let index = 0; index < 10; index += 1) mounted.key("backspace");
    mounted.chars("none");
    mounted.key("enter");
    // Source annotations reflect the on-disk snapshot until the save lands.
    assert.match(plainLines(mounted.lines(100)).join("\n"), /Ask Style\s+none\s+\[workspace\]/);
    mounted.chars("s");
    const savedOverride = savedNext?.workspaces?.[CWD];
    assert.equal(savedOverride?.askStyle, undefined, "the override is cleared (inherit global)");
    assert.deepEqual(savedOverride?.plannerExtraTools, ["extra_tool"], "unrelated leaves survive");
    // After the save the rebuilt draft shows the inherited global value.
    assert.match(
      plainLines(mounted.lines(100)).join("\n"),
      /Ask Style\s+none\s+\[global\]/,
      "the row shows the inherited global value after the save",
    );
  });
});
