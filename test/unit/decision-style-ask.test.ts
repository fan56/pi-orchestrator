import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";

import { DECISION_STYLE_ID, decisionStyleQuestion } from "../../src/core/decision-style.ts";
import { ENTRY_ROLE } from "../../src/core/types.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";
import { createBeforeFirstHandoff, persistAskStyle } from "../../src/runtime/decision-style-ask.ts";
import { DECISION_STYLE_ASK_CALL_ID } from "../../src/runtime/decision-style-ask.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";
import type { SessionRuntime } from "../../src/runtime/session-runtime.ts";
import type { AskOverlayResult } from "../../src/tui/ask-overlay.ts";

/**
 * WP-14b unit tests. The TUI panel (`runAskOverlay`) is driven through a stub
 * `ui.custom` (same pattern as ask-helper.test.ts); `ConfigStore` runs against
 * a real file in a per-test temp directory; `SessionRuntime` is the real class
 * over that store, so config resolution and the phase-card ask row are real.
 */

interface PiHandle {
  messages: { content: string; display: boolean; customType: string }[];
}

function stubPi(): ExtensionAPI & PiHandle {
  const pi = {
    messages: [] as PiHandle["messages"],
    sendMessage(message: { customType: string; content: string; display: boolean }) {
      pi.messages.push({
        content: message.content,
        display: message.display,
        customType: message.customType,
      });
      return Promise.resolve();
    },
  };
  return pi as unknown as ExtensionAPI & PiHandle;
}

interface CtxHandle {
  calls: () => number;
}

function stubCtx(
  impl: () => Promise<AskOverlayResult>,
  cwd: string,
  overrides: { hasUI?: boolean; mode?: string } = {},
): ExtensionToolContext & CtxHandle {
  let calls = 0;
  const ui = {
    custom: (_factory: unknown, _options: unknown) => {
      calls += 1;
      return impl();
    },
  };
  const ctx = {
    hasUI: overrides.hasUI ?? true,
    mode: overrides.mode ?? "tui",
    cwd,
    ui,
  } as unknown as ExtensionToolContext & CtxHandle;
  ctx.calls = () => calls;
  return ctx;
}

/** Real ConfigStore + SessionRuntime over a temp config file; `cleanup()` removes the directory. */
function tempRuntime(): {
  runtime: SessionRuntime;
  store: ConfigStore;
  configPath: string;
  dir: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "decision-style-ask-"));
  const configPath = join(dir, "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  const runtime = createSessionRuntime({ configStore: store });
  return {
    runtime,
    store,
    configPath,
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function overlayAnswer(selected: string[], custom = ""): AskOverlayResult {
  const question = decisionStyleQuestion();
  return {
    cancelled: false,
    // The overlay positions answers with 1-based ids; askUserQuestions re-keys
    // them onto the question id ("decision-style").
    answers: [{ id: "1", question: question.question, selected, custom }],
  };
}

describe("createBeforeFirstHandoff", () => {
  const dirs: string[] = [];
  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function track(runtime: ReturnType<typeof tempRuntime>): ReturnType<typeof tempRuntime> {
    dirs.push(runtime.dir);
    return runtime;
  }

  test("a configured askStyle skips the ask and records the style", async () => {
    const t = track(tempRuntime());
    writeFileSync(t.configPath, JSON.stringify({ version: 1, askStyle: "Technical decisions" }));
    const pi = stubPi();
    const ctx = stubCtx(() => Promise.resolve({ cancelled: true, answers: [] }), t.dir);

    const hook = createBeforeFirstHandoff(pi, t.runtime);
    const aborted = await hook(ctx, undefined);

    assert.equal(aborted, false);
    assert.equal(ctx.calls(), 0, "the panel must not open");
    assert.deepEqual(t.runtime.decisionStyle, {
      asked: true,
      answered: true,
      categories: ["Technical decisions"],
    });
    assert.equal(pi.messages.length, 0);
  });

  test("a configured askStyle 'none' records the explicit nothing", async () => {
    const t = track(tempRuntime());
    writeFileSync(t.configPath, JSON.stringify({ version: 1, askStyle: "none" }));
    const pi = stubPi();
    const ctx = stubCtx(() => Promise.resolve({ cancelled: true, answers: [] }), t.dir);

    const aborted = await createBeforeFirstHandoff(pi, t.runtime)(ctx, undefined);

    assert.equal(aborted, false);
    assert.equal(ctx.calls(), 0);
    assert.deepEqual(t.runtime.decisionStyle, { asked: true, answered: true, categories: [] });
  });

  test("first handoff asks once, records the style and persists it to the global layer", async () => {
    const t = track(tempRuntime());
    const pi = stubPi();
    const ctx = stubCtx(
      () => Promise.resolve(overlayAnswer(["Technical decisions", "Scope changes"])),
      t.dir,
    );
    const hook = createBeforeFirstHandoff(pi, t.runtime);

    const aborted = await hook(ctx, undefined);

    assert.equal(aborted, false);
    assert.equal(ctx.calls(), 1);
    assert.deepEqual(t.runtime.decisionStyle, {
      asked: true,
      answered: true,
      categories: ["Technical decisions", "Scope changes"],
    });
    assert.ok(existsSync(t.configPath), "the global config file is written");
    assert.equal(JSON.parse(readFileSync(t.configPath, "utf8")).askStyle, "Technical decisions、Scope changes");
    assert.equal(pi.messages.length, 0, "a clean persist must not notify");

    // Same session, later handoff attempts never ask again.
    const abortedAgain = await hook(ctx, undefined);
    assert.equal(abortedAgain, false);
    assert.equal(ctx.calls(), 1);
  });

  test("an empty selection persists 'none'", async () => {
    const t = track(tempRuntime());
    const ctx = stubCtx(() => Promise.resolve(overlayAnswer([])), t.dir);

    const aborted = await createBeforeFirstHandoff(stubPi(), t.runtime)(ctx, undefined);

    assert.equal(aborted, false);
    assert.deepEqual(t.runtime.decisionStyle, { asked: true, answered: true, categories: [] });
    assert.equal(JSON.parse(readFileSync(t.configPath, "utf8")).askStyle, "none");
  });

  test("a timeout degrades to unanswered without touching the config", async () => {
    const t = track(tempRuntime());
    const ctx = stubCtx(() => new Promise<AskOverlayResult>(() => {}), t.dir);

    const aborted = await createBeforeFirstHandoff(stubPi(), t.runtime, { timeoutMs: 20 })(
      ctx,
      undefined,
    );

    assert.equal(aborted, false, "a timeout must not abort the handoff");
    assert.deepEqual(t.runtime.decisionStyle, { asked: true, answered: false, categories: [] });
    assert.equal(existsSync(t.configPath), false, "no config write on a timeout");
  });

  test("no UI degrades to unanswered without opening the panel", async () => {
    const t = track(tempRuntime());
    const ctx = stubCtx(() => Promise.resolve({ cancelled: false, answers: [] }), t.dir, {
      hasUI: false,
      mode: "print",
    });

    const aborted = await createBeforeFirstHandoff(stubPi(), t.runtime)(ctx, undefined);

    assert.equal(aborted, false);
    assert.equal(ctx.calls(), 0);
    assert.deepEqual(t.runtime.decisionStyle, { asked: true, answered: false, categories: [] });
    assert.equal(existsSync(t.configPath), false);
  });

  test("a cancelled panel skips the ask and the handoff continues (user decision)", async () => {
    const t = track(tempRuntime());
    const ctx = stubCtx(() => Promise.resolve({ cancelled: true, answers: [] }), t.dir);

    const aborted = await createBeforeFirstHandoff(stubPi(), t.runtime)(ctx, undefined);

    assert.equal(aborted, false, "a cancel means skip-and-continue, not abort");
    assert.deepEqual(
      t.runtime.decisionStyle,
      { asked: true, answered: false, categories: [] },
      "the session records unanswered (agent decides from here on)",
    );
    assert.equal(existsSync(t.configPath), false, "a cancel must not write the config file");

    // Same session, a later handoff never asks again after a cancel.
    const abortedAgain = await createBeforeFirstHandoff(stubPi(), t.runtime)(ctx, undefined);
    assert.equal(abortedAgain, false);
    assert.equal(ctx.calls(), 1, "the panel must not open a second time in this session");
  });

  test("a cancelled panel resolves the pending phase-card row (no lingering pending)", async () => {
    const t = track(tempRuntime());
    const { roleEntry } = (() => {
      let sequence = 0;
      return {
        roleEntry: (): Record<string, unknown> => {
          sequence += 1;
          return {
            type: "custom",
            customType: ENTRY_ROLE,
            id: `role-${sequence}`,
            timestamp: sequence * 100,
            data: { v: 1, role: "planner", reason: "activate", plan: null, notes: null, reviewRound: 0, prev: null, selection: null },
          };
        },
      };
    })();
    t.runtime.rehydrateFromBranch([roleEntry()]);
    assert.equal(t.runtime.getState().role, "planner");

    const ctx = stubCtx(() => Promise.resolve({ cancelled: true, answers: [] }), t.dir);
    const aborted = await createBeforeFirstHandoff(stubPi(), t.runtime)(ctx, undefined);

    assert.equal(aborted, false);
    const card = t.runtime.getState().activeCard;
    assert.ok(card !== null && card.kind === "phase");
    assert.equal(card.card.asks.length, 1);
    assert.equal(card.card.asks[0].callId, DECISION_STYLE_ASK_CALL_ID);
    assert.notEqual(
      card.card.asks[0].items[0].status,
      "pending",
      "the pending ask row must be overwritten on a cancel",
    );
    assert.equal(card.card.asks[0].items[0].status, "cancelled");
    assert.equal(card.card.asks[0].items[0].answer, null);
  });

  test("an already-aborted signal aborts the handoff without asking", async () => {
    const t = track(tempRuntime());
    const controller = new AbortController();
    controller.abort();
    const ctx = stubCtx(() => Promise.resolve({ cancelled: false, answers: [] }), t.dir);

    const aborted = await createBeforeFirstHandoff(stubPi(), t.runtime)(ctx, controller.signal);

    assert.equal(aborted, true);
    assert.equal(ctx.calls(), 0);
    assert.equal(t.runtime.decisionStyle, null);
  });

  test("an abort DURING the panel wait aborts, resolves the row cancelled and writes no config", async () => {
    const t = track(tempRuntime());
    const { roleEntry } = (() => {
      let sequence = 0;
      return {
        roleEntry: (): Record<string, unknown> => {
          sequence += 1;
          return {
            type: "custom",
            customType: ENTRY_ROLE,
            id: `role-${sequence}`,
            timestamp: sequence * 100,
            data: { v: 1, role: "planner", reason: "activate", plan: null, notes: null, reviewRound: 0, prev: null, selection: null },
          };
        },
      };
    })();
    t.runtime.rehydrateFromBranch([roleEntry()]);
    assert.equal(t.runtime.getState().role, "planner");

    const controller = new AbortController();
    // The panel stays open until the abort reaches it: unlike `stubCtx`, this
    // stub honors `ui.custom`'s `onHandle` like the real host, where
    // `runAskOverlay`'s abort listener closes the panel through `handle.hide()`
    // and resolves it cancelled. Without `onHandle` a no-timeout ask can never
    // observe the signal (the helper awaits the panel promise directly).
    let calls = 0;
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
        return new Promise<AskOverlayResult>((resolve) => {
          factory(undefined, undefined, undefined, resolve);
          options?.onHandle?.({ hide: () => resolve({ cancelled: true, answers: [] }) });
        });
      },
    };
    const ctx = {
      hasUI: true,
      mode: "tui",
      cwd: t.dir,
      ui,
    } as unknown as ExtensionToolContext & CtxHandle;
    (ctx as CtxHandle).calls = () => calls;

    const pending = createBeforeFirstHandoff(stubPi(), t.runtime)(ctx, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(ctx.calls(), 1, "the panel is open while the signal is still live");
    controller.abort();

    const aborted = await pending;

    assert.equal(aborted, true, "the in-flight abort must abort the handoff");
    assert.equal(t.runtime.decisionStyle, null, "an aborted ask must not record a session style");
    const card = t.runtime.getState().activeCard;
    assert.ok(card !== null && card.kind === "phase");
    assert.equal(card.card.asks.length, 1);
    assert.equal(card.card.asks[0].callId, DECISION_STYLE_ASK_CALL_ID);
    assert.equal(card.card.asks[0].items[0].status, "cancelled", "the pending row must be resolved");
    assert.equal(card.card.asks[0].items[0].answer, null);
    assert.equal(existsSync(t.configPath), false, "no config write on an in-flight abort");
  });

  test("the ask registers a pending phase-card row under the fixed callId and resolves it in place", async () => {
    const t = track(tempRuntime());
    const { roleEntry } = (() => {
      let sequence = 0;
      return {
        roleEntry: (): Record<string, unknown> => {
          sequence += 1;
          return {
            type: "custom",
            customType: ENTRY_ROLE,
            id: `role-${sequence}`,
            timestamp: sequence * 100,
            data: { v: 1, role: "planner", reason: "activate", plan: null, notes: null, reviewRound: 0, prev: null, selection: null },
          };
        },
      };
    })();
    t.runtime.rehydrateFromBranch([roleEntry()]);
    assert.equal(t.runtime.getState().role, "planner");

    let pendingDuringAsk: unknown = "not inspected";
    const ctx = stubCtx(() => {
      const card = t.runtime.getState().activeCard;
      pendingDuringAsk =
        card !== null && card.kind === "phase" ? card.card.asks : "no active card";
      return Promise.resolve(overlayAnswer(["Technical decisions"]));
    }, t.dir);

    const aborted = await createBeforeFirstHandoff(stubPi(), t.runtime)(ctx, undefined);

    assert.equal(aborted, false);
    assert.ok(Array.isArray(pendingDuringAsk));
    const pending = pendingDuringAsk as { callId: string; items: { status: string }[] }[];
    assert.equal(pending.length, 1);
    assert.equal(pending[0].callId, DECISION_STYLE_ASK_CALL_ID);
    assert.equal(pending[0].items[0].status, "pending");

    const card = t.runtime.getState().activeCard;
    assert.ok(card !== null && card.kind === "phase");
    assert.equal(card.card.asks.length, 1, "the resolved row replaces the pending row in place");
    assert.equal(card.card.asks[0].callId, DECISION_STYLE_ASK_CALL_ID);
    assert.equal(card.card.asks[0].items[0].status, "answered");
    assert.equal(card.card.asks[0].items[0].answer, "Technical decisions");
  });
});

describe("persistAskStyle", () => {
  const dirs: string[] = [];
  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function track(t: ReturnType<typeof tempRuntime>): ReturnType<typeof tempRuntime> {
    dirs.push(t.dir);
    return t;
  }

  /** Patch `store.save` to fail the first `failures` calls with a fence conflict. */
  function conflictThenSucceed(store: ConfigStore, failures: number): () => number {
    type SaveFn = ConfigStore["save"];
    const realSave: SaveFn = store.save.bind(store);
    let calls = 0;
    store.save = ((file: Parameters<SaveFn>[0], revision: Parameters<SaveFn>[1]) => {
      calls += 1;
      if (calls <= failures) {
        const conflict: Extract<ReturnType<SaveFn>, { ok: false }> = {
          ok: false,
          conflict: true,
          expected: revision,
          actual: revision,
          message: "Configuration changed on disk; reload before saving.",
        };
        return conflict;
      }
      return realSave(file, revision);
    }) as SaveFn;
    return () => calls;
  }

  test("retries once after a revision fence conflict and succeeds", () => {
    const t = track(tempRuntime());
    writeFileSync(t.configPath, JSON.stringify({ version: 1 }));
    const pi = stubPi();
    const saveCalls = conflictThenSucceed(t.store, 1);

    const ok = persistAskStyle(pi, t.store, "Security decisions");

    assert.equal(ok, true);
    assert.equal(saveCalls(), 2, "exactly one retry after the conflict");
    assert.equal(JSON.parse(readFileSync(t.configPath, "utf8")).askStyle, "Security decisions");
    assert.equal(pi.messages.length, 0);
  });

  test("returns false and notifies the user when the conflict persists", () => {
    const t = track(tempRuntime());
    writeFileSync(t.configPath, JSON.stringify({ version: 1 }));
    const pi = stubPi();
    const saveCalls = conflictThenSucceed(t.store, Number.POSITIVE_INFINITY);

    const ok = persistAskStyle(pi, t.store, "Scope changes");

    assert.equal(ok, false);
    assert.equal(saveCalls(), 2, "at most one retry — never more");
    assert.equal(JSON.parse(readFileSync(t.configPath, "utf8")).askStyle, undefined, "the file stays untouched");
    assert.equal(pi.messages.length, 1);
    assert.equal(pi.messages[0].display, true);
    assert.match(pi.messages[0].content, /pi-orchestrator\.json/);
  });

  test("returns false and notifies when the store itself throws", () => {
    const t = track(tempRuntime());
    const pi = stubPi();
    t.store.load = () => {
      throw new Error("disk gone");
    };

    const ok = persistAskStyle(pi, t.store, "Technical decisions");

    assert.equal(ok, false, "persistAskStyle must never throw");
    assert.equal(pi.messages.length, 1);
  });

  test("an unchanged save keeps the rest of the file intact", () => {
    const t = track(tempRuntime());
    writeFileSync(
      t.configPath,
      JSON.stringify({
        version: 1,
        askStyle: "",
        toolFailThreshold: 4,
        planner: { provider: "prov-a", model: "m-a", effort: "high" },
      }),
    );
    const pi = stubPi();

    const ok = persistAskStyle(pi, t.store, "none");

    assert.equal(ok, true);
    const saved = JSON.parse(readFileSync(t.configPath, "utf8"));
    assert.equal(saved.askStyle, "none");
    assert.equal(saved.toolFailThreshold, 4);
    assert.equal(saved.planner.model, "m-a");
    assert.equal(saved.version, 1);
  });
});

describe("ask ids", () => {
  test("the panel id is stable and matches the phase-card callId constant", () => {
    assert.equal(DECISION_STYLE_ID, "decision-style");
    assert.equal(DECISION_STYLE_ASK_CALL_ID, "orchestrator:decision-style");
  });
});
