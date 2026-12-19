import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

import { askUserQuestions, createAskUserQuestionTool } from "../../src/tools/ask-user-question.ts";
import type { AskUserQuestionDetails } from "../../src/tools/ask-user-question.ts";
import type { AskOverlayResult } from "../../src/tui/ask-overlay.ts";

/**
 * WP-11 unit tests for the `askUserQuestions` helper. The TUI panel
 * (`runAskOverlay`) is driven through a stub `ui.custom` that resolves with a
 * scripted `AskOverlayResult`, so no real overlay or keyboard input is needed.
 */

const QUESTIONS = [
  {
    id: "style",
    question: "Which decision style should I use?",
    multiSelect: true,
    options: [{ label: "Ask me first" }, { label: "Decide yourself" }],
  },
  {
    id: "scope",
    question: "How wide should the change scope be?",
    options: [{ label: "Minimal" }, { label: "Full" }],
  },
];

interface StubHandle {
  calls: () => number;
}

interface PanelSpy {
  calls: () => number;
  hides: () => number;
}

/**
 * Stub whose `ui.custom` emulates the real host wiring: the factory runs with a
 * `done` that settles the returned promise, and `onHandle` receives a handle
 * whose `hide()` calls are recorded. Tests observe a programmatic panel close
 * (timeout / caller abort) through `hides()`.
 */
function stubPanelCtx(): ExtensionToolContext & PanelSpy {
  let calls = 0;
  let hides = 0;
  const ui = {
    custom: (
      factory: (
        tui: unknown,
        theme: unknown,
        keybindings: unknown,
        done: (result: AskOverlayResult) => void,
      ) => unknown,
      options?: { onHandle?: (handle: { hide(): void }) => void },
    ): Promise<AskOverlayResult> => {
      calls += 1;
      const promise = new Promise<AskOverlayResult>((resolve) => {
        factory(undefined, undefined, undefined, resolve);
      });
      options?.onHandle?.({ hide: () => { hides += 1; } });
      return promise;
    },
  };
  const ctx = { hasUI: true, mode: "tui", ui } as unknown as ExtensionToolContext & PanelSpy;
  ctx.calls = () => calls;
  ctx.hides = () => hides;
  return ctx;
}

/** Build a fake tool context whose `ui.custom` resolves via `impl`. */
function stubCtx(impl: () => Promise<AskOverlayResult>): ExtensionToolContext & StubHandle {
  let calls = 0;
  const ui = {
    custom: (_factory: unknown, _options: unknown) => {
      calls += 1;
      return impl();
    },
  };
  const ctx = { hasUI: true, mode: "tui", ui } as unknown as ExtensionToolContext & StubHandle;
  ctx.calls = () => calls;
  return ctx;
}

describe("askUserQuestions", () => {
  test("folds answers (incl. multiSelect) into { selected, custom } keyed by question id", async () => {
    const ctx = stubCtx(() =>
      Promise.resolve({
        cancelled: false,
        answers: [
          {
            id: "1",
            question: "Which decision style should I use?",
            selected: ["Ask me first", "Decide yourself"],
            custom: "",
          },
          { id: "2", question: "How wide should the change scope be?", selected: [], custom: "keep it small" },
        ],
      }),
    );

    const result = await askUserQuestions(ctx, QUESTIONS);

    assert.equal(result.status, "answered");
    assert.deepEqual(result.answers["style"], {
      selected: ["Ask me first", "Decide yourself"],
      custom: "",
    });
    assert.deepEqual(result.answers["scope"], { selected: [], custom: "keep it small" });
    assert.deepEqual(Object.keys(result.answers), ["style", "scope"]);
  });

  test("timeoutMs that elapses first yields status timeout", async () => {
    const ctx = stubCtx(() => new Promise<AskOverlayResult>(() => {}));

    const result = await askUserQuestions(ctx, QUESTIONS, { timeoutMs: 20 });

    assert.equal(result.status, "timeout");
    assert.deepEqual(result.answers, {});
  });

  test("an already-aborted signal yields status cancelled without opening the UI", async () => {
    const ctx = stubCtx(() => Promise.resolve({ cancelled: false, answers: [] }));
    const controller = new AbortController();
    controller.abort();

    const result = await askUserQuestions(ctx, QUESTIONS, { signal: controller.signal });

    assert.equal(result.status, "cancelled");
    assert.deepEqual(result.answers, {});
    assert.equal(ctx.calls(), 0);
  });

  test("!ctx.hasUI yields status unavailable without opening the UI", async () => {
    let calls = 0;
    const ui = {
      custom: () => {
        calls += 1;
        return Promise.resolve({ cancelled: false, answers: [] });
      },
    };
    const ctx = { hasUI: false, mode: "print", ui } as unknown as ExtensionToolContext;

    const result = await askUserQuestions(ctx, QUESTIONS);

    assert.equal(result.status, "unavailable");
    assert.deepEqual(result.answers, {});
    assert.equal(calls, 0);
  });

  // --- R-2: a rejecting UI stack must degrade to cancelled, never throw ---

  test("a rejecting ui.select degrades to cancelled without throwing (rpc path)", async () => {
    let selectCalls = 0;
    const ui = {
      select: () => {
        selectCalls += 1;
        return Promise.reject(new Error("rpc pipe broke"));
      },
      input: () => Promise.reject(new Error("rpc pipe broke")),
    };
    const ctx = { hasUI: true, mode: "rpc", ui } as unknown as ExtensionToolContext;

    const result = await askUserQuestions(ctx, QUESTIONS);

    assert.equal(result.status, "cancelled");
    assert.deepEqual(result.answers, {});
    assert.equal(selectCalls, 1, "the select path was reached exactly once");
  });

  test("a rejecting ui.input degrades to cancelled without throwing (rpc path)", async () => {
    let inputCalls = 0;
    const ui = {
      // "Other..." routes to the free-text input, whose rejection must not throw.
      select: () => Promise.resolve("Other..."),
      input: () => {
        inputCalls += 1;
        return Promise.reject(new Error("rpc pipe broke"));
      },
    };
    const ctx = { hasUI: true, mode: "rpc", ui } as unknown as ExtensionToolContext;

    const result = await askUserQuestions(ctx, QUESTIONS);

    assert.equal(result.status, "cancelled");
    assert.deepEqual(result.answers, {});
    assert.equal(inputCalls, 1, "the input path was reached exactly once");
  });

  // --- WP-11b: the panel is closed when the helper settles without an answer ---

  test("WP-11b: timeoutMs hides the still-visible panel before reporting timeout", async () => {
    const ctx = stubPanelCtx();

    const result = await askUserQuestions(ctx, QUESTIONS, { timeoutMs: 20 });

    assert.equal(result.status, "timeout");
    assert.deepEqual(result.answers, {});
    assert.equal(ctx.calls(), 1);
    assert.equal(ctx.hides(), 1);
  });

  test("WP-11b: an aborting caller signal hides the still-visible panel and yields cancelled", async () => {
    const ctx = stubPanelCtx();
    const controller = new AbortController();

    const pending = askUserQuestions(ctx, QUESTIONS, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(ctx.calls(), 1);
    assert.equal(ctx.hides(), 0);

    controller.abort();
    const result = await pending;

    assert.equal(result.status, "cancelled");
    assert.deepEqual(result.answers, {});
    assert.equal(ctx.hides(), 1);
  });

  test("WP-11b: without timeoutMs the helper never hides the panel on its own", async () => {
    const ctx = stubPanelCtx();
    const controller = new AbortController();

    const pending = askUserQuestions(ctx, QUESTIONS, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(ctx.calls(), 1);
    assert.equal(ctx.hides(), 0);

    controller.abort();
    const result = await pending;

    assert.equal(result.status, "cancelled");
    assert.equal(ctx.hides(), 1);
  });
});

// --- R-2 on the tool side: the two execute-path catches must swallow a
// --- rejecting UI stack and return the cancelled result instead of throwing.

describe("createAskUserQuestionTool execute UI-failure fallbacks", () => {
  const toolRuntime = {
    getState: () => ({ role: "planner" as const }),
    recordAskBatch: () => {},
  };

  function execute(ctx: ExtensionToolContext): Promise<{ details?: AskUserQuestionDetails; isError?: boolean }> {
    const tool = createAskUserQuestionTool(toolRuntime);
    return tool.execute("ask-tool-fallback", { questions: QUESTIONS }, undefined, undefined, ctx);
  }

  test("rpc path: a rejecting ui.select must not throw and yields the cancelled result", async () => {
    let selectCalls = 0;
    const ui = {
      select: () => {
        selectCalls += 1;
        return Promise.reject(new Error("rpc pipe broke"));
      },
      input: () => Promise.reject(new Error("rpc pipe broke")),
    };
    const ctx = { hasUI: true, mode: "rpc", ui } as unknown as ExtensionToolContext;

    const result = await execute(ctx);

    assert.equal(result.isError, undefined, "the rejection must be swallowed, not surfaced");
    assert.equal(result.details?.cancelled, true);
    assert.deepEqual(result.details?.answers, []);
    assert.equal(result.details?.reason, "user-cancelled");
    assert.equal(selectCalls, 1, "the select path was reached exactly once");
  });

  test("tui path: a rejecting overlay AND select chain must not throw and yields the cancelled result", async () => {
    let customCalls = 0;
    let selectCalls = 0;
    const ui = {
      custom: () => {
        customCalls += 1;
        return Promise.reject(new Error("overlay blew up"));
      },
      select: () => {
        selectCalls += 1;
        return Promise.reject(new Error("rpc pipe broke"));
      },
      input: () => Promise.reject(new Error("rpc pipe broke")),
    };
    const ctx = { hasUI: true, mode: "tui", ui } as unknown as ExtensionToolContext;

    const result = await execute(ctx);

    assert.equal(result.isError, undefined, "the rejection must be swallowed, not surfaced");
    assert.equal(result.details?.cancelled, true);
    assert.deepEqual(result.details?.answers, []);
    assert.equal(result.details?.reason, "user-cancelled");
    assert.equal(customCalls, 1, "the overlay path was tried exactly once");
    assert.equal(selectCalls, 1, "the select fallback was reached exactly once");
  });
});
