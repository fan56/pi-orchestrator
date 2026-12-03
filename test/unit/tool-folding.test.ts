/**
 * Unit tests for WP-12 tool folding (hydrated gate, in-place 0-line fold,
 * single shared Box, image degradation) and the P0-1 renderer-update contract.
 * Pi host packages resolve through `test/register-host-loader.mjs`; the real
 * read/bash/edit renderers are imported from the installed host by absolute
 * path, so the second/third `updateDisplay()` cycle is tested against their
 * actual `lastComponent` / `state.callComponent` assumptions.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { Box, Container, Text } from "@earendil-works/pi-tui";
// @ts-ignore pure ESM helper, no declaration file needed at runtime
import { resolveHostPkgDir } from "../../scripts/host-resolver.mjs";
import type {
  Theme,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";

import { ENTRY_ROLE } from "../../src/core/types.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";
import {
  createToolRendererResolver,
  shouldFoldToolCall,
  WRAP_KEY,
  type FoldRenderState,
  type ToolResultLike,
} from "../../src/tui/tool-folding.ts";
import { plainStyleTheme } from "../../src/tui/theme.ts";

type RenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
type ResultOptions = Parameters<NonNullable<ToolRenderers["renderResult"]>>[1];
type Rendered = ReturnType<NonNullable<ToolRenderers["renderCall"]>>;

const THEME = plainStyleTheme() as unknown as Theme;
const RESULT_OPTIONS: ResultOptions = { expanded: false, isPartial: false };
const HOST_RENDERER_DIR: string = join(
  resolveHostPkgDir(),
  "dist/core/tools/renderers",
);

function makeCtx(toolCallId: string): RenderContext {
  return {
    args: {},
    toolCallId,
    invalidate: () => {},
    lastComponent: undefined,
    state: {},
    cwd: "/tmp",
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: true,
    isError: false,
    durationMs: undefined,
    outputPad: 1,
    keyText: () => "",
    keyHint: () => "",
  } as unknown as RenderContext;
}

/** Wrapper state now lives in an isolated namespace on the host-shared state. */
function wrapOf(ctx: RenderContext): FoldRenderState {
  const state = (ctx.state as Record<string, unknown>)[WRAP_KEY];
  assert.ok(state !== undefined, "wrapper state must exist in its own namespace");
  return state as FoldRenderState;
}

function activateEntry(): Record<string, unknown> {
  return {
    type: "custom",
    customType: ENTRY_ROLE,
    id: "activate-1",
    parentId: null,
    timestamp: new Date(1_700_000_000_000).toISOString(),
    data: {
      v: 1,
      role: "planner",
      reason: "activate",
      plan: null,
      notes: null,
      reviewRound: 0,
      prev: null,
      selection: null,
    },
  };
}

const NATIVE: ToolRenderers = { renderShell: "default" };

// ---------------------------------------------------------------------------
// Host renderer fixtures and update simulation
// ---------------------------------------------------------------------------

async function hostRenderers(file: string, exportName: string): Promise<unknown> {
  const url = pathToFileURL(join(HOST_RENDERER_DIR, `${file}.js`)).href;
  const module = (await import(url)) as Record<string, unknown>;
  const value = module[exportName];
  assert.ok(value !== undefined, `${exportName} must be exported by ${url}`);
  return value;
}

interface Update {
  readonly args: unknown;
  readonly result?: ToolResultLike;
}

interface Driven {
  readonly shell: Rendered;
  readonly resultComponent: Rendered;
}

/**
 * Mirrors `ToolExecutionComponent.updateDisplay()`: each call passes the
 * component returned by the PREVIOUS update as `ctx.lastComponent`, while the
 * renderer state object is shared across all updates of one toolCallId.
 */
function driveUpdates(
  renderers: ToolRenderers,
  ctx: RenderContext,
  updates: readonly Update[],
): Driven {
  let callComponent: Rendered | undefined;
  let resultComponent: Rendered | undefined;
  let shell: Rendered | undefined;
  for (const update of updates) {
    (ctx as unknown as Record<string, unknown>)["args"] = update.args;
    const callCtx = {
      ...ctx,
      state: ctx.state,
      lastComponent: callComponent,
    } as RenderContext;
    shell = renderers.renderCall?.(update.args, THEME, callCtx);
    callComponent = shell;
    if (update.result !== undefined) {
      const resultCtx = {
        ...ctx,
        state: ctx.state,
        lastComponent: resultComponent,
      } as RenderContext;
      resultComponent = renderers.renderResult?.(
        update.result as Parameters<NonNullable<ToolRenderers["renderResult"]>>[0],
        RESULT_OPTIONS,
        THEME,
        resultCtx,
      );
    }
    assert.ok(shell !== undefined, "wrapper must return a shell component");
  }
  return { shell: shell as Rendered, resultComponent: resultComponent as Rendered };
}

describe("tool-folding.ts - hydrated gate", () => {
  test("!hydrated takes over every tool name", () => {
    const runtime = createSessionRuntime();
    const resolver = createToolRendererResolver(runtime);
    assert.equal(shouldFoldToolCall(runtime, "bash"), true);
    assert.equal(shouldFoldToolCall(runtime, "read"), true);
    for (const name of ["bash", "read", "orchestrator_handoff", "todo_write"]) {
      const renderers = resolver(name, () => NATIVE);
      assert.equal(renderers?.renderShell, "self");
      assert.ok(renderers?.renderCall);
      assert.ok(renderers?.renderResult);
    }
  });

  test("hydrated + inactive + unmuted passes through to next()", () => {
    const runtime = createSessionRuntime();
    runtime.rehydrateFromBranch([]);
    assert.equal(runtime.hydrated, true);
    assert.equal(runtime.getState().role, null);
    assert.equal(shouldFoldToolCall(runtime, "read"), false);
    const resolver = createToolRendererResolver(runtime);
    assert.strictEqual(resolver("read", () => NATIVE), NATIVE);
  });

  test("hydrated + active or muted-by-name takes over", () => {
    const runtime = createSessionRuntime();
    const resolver = createToolRendererResolver(runtime);
    runtime.rehydrateFromBranch([activateEntry()]);
    assert.equal(shouldFoldToolCall(runtime, "read"), true);
    assert.equal(resolver("read", () => NATIVE)?.renderShell, "self");

    runtime.rehydrateFromBranch([]);
    runtime.registerMutedToolCall("ignored-id", "read");
    assert.equal(shouldFoldToolCall(runtime, "read"), true);
    assert.equal(resolver("read", () => NATIVE)?.renderShell, "self");
    assert.equal(shouldFoldToolCall(runtime, "bash"), false);
  });
});

describe("tool-folding.ts - render-time folding and single Box", () => {
  test("pre-mounted component folds in place once hydrated + registered muted", () => {
    const runtime = createSessionRuntime();
    const resolver = createToolRendererResolver(runtime);
    const renderers = resolver("read", () => undefined);
    const ctx = makeCtx("call-1");
    const component = renderers?.renderCall?.({ path: "/tmp/a" }, THEME, ctx);
    assert.ok(component !== undefined);
    const before = component.render(80);
    assert.ok(before.length > 0, "unmuted call renders the native-like shell");

    // Simulates session_start: rehydrate flips `hydrated`, then the real call
    // is registered as muted. No component remount / rebuild is performed.
    runtime.rehydrateFromBranch([activateEntry()]);
    runtime.registerMutedToolCall("call-1", "read");
    assert.deepEqual(component.render(80), [], "muted call folds to strict 0 lines");
  });

  test("muted call with a finalized text result also folds", () => {
    const runtime = createSessionRuntime();
    const resolver = createToolRendererResolver(runtime);
    const renderers = resolver("read", () => undefined);
    const ctx = makeCtx("call-2");
    const component = renderers?.renderCall?.({ path: "/tmp/b" }, THEME, ctx);
    assert.ok(component !== undefined);
    const empty = renderers?.renderResult?.(
      { content: [{ type: "text", text: "ok" }], details: {} },
      RESULT_OPTIONS,
      THEME,
      ctx,
    );
    assert.ok(empty !== undefined);
    assert.deepEqual(empty.render(80), []);
    runtime.rehydrateFromBranch([activateEntry()]);
    runtime.registerMutedToolCall("call-2", "read");
    assert.deepEqual(component.render(80), []);
  });

  test("non-muted call/result share one Box and renderResult adds no second frame", () => {
    const runtime = createSessionRuntime();
    const resolver = createToolRendererResolver(runtime);
    const renderers = resolver("read", () => undefined);
    const ctx = makeCtx("call-3");
    const shell = renderers?.renderCall?.({ path: "/tmp/c" }, THEME, ctx);
    assert.ok(shell !== undefined);

    const state = wrapOf(ctx);
    assert.ok(state.container instanceof Box);
    const box = state.container;
    // Legacy non-enumerable alias kept for the pre-existing integration test.
    assert.strictEqual((ctx.state as FoldRenderState).box, box);

    const empty = renderers?.renderResult?.(
      { content: [{ type: "text", text: "done" }], details: {} },
      RESULT_OPTIONS,
      THEME,
      ctx,
    );
    assert.ok(empty !== undefined);
    assert.deepEqual(empty.render(80), [], "result renderer is an empty component");
    assert.strictEqual(wrapOf(ctx).container, box, "Box identity preserved");
    assert.deepEqual(shell.render(80), box.render(80), "shell delegates to the single Box");
    assert.ok(shell.render(80).length > 0);
  });

  test("image result is never folded even when the call is muted", () => {
    const runtime = createSessionRuntime();
    runtime.rehydrateFromBranch([activateEntry()]);
    const resolver = createToolRendererResolver(runtime);
    const renderers = resolver("read", () => undefined);
    const ctx = makeCtx("call-4");
    const shell = renderers?.renderCall?.({ path: "/tmp/image.png" }, THEME, ctx);
    assert.ok(shell !== undefined);
    const empty = renderers?.renderResult?.(
      {
        content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
        details: {},
      },
      RESULT_OPTIONS,
      THEME,
      ctx,
    );
    assert.ok(empty !== undefined);
    assert.equal(wrapOf(ctx).hasImage, true);

    runtime.registerMutedToolCall("call-4", "read");
    assert.equal(runtime.isToolCallMuted("call-4"), true);
    const lines = shell.render(80);
    assert.ok(lines.length > 0, "image result must still show the native tool shell");
  });
});

describe("tool-folding.ts - P0-1 host renderer update contract", () => {
  test("real read renderer survives three call/result update cycles", async () => {
    const base = (await hostRenderers("read", "readRenderers")) as ToolRenderers;
    const runtime = createSessionRuntime();
    const renderers = createToolRendererResolver(runtime)("read", () => base);
    assert.ok(renderers !== undefined);
    const ctx = makeCtx("read-three-updates");
    const updates: Update[] = [0, 1, 2].map(index => ({
      args: { path: `/tmp/read-${index}.txt` },
      result: { content: [{ type: "text", text: `output ${index}` }] },
    }));
    driveUpdates(renderers, ctx, updates);

    const wrap = wrapOf(ctx);
    // Real read.js calls `context.lastComponent.setText(...)`; the delegate
    // must be the Text it created, never our shell component.
    assert.ok(wrap.delegateCallComponent instanceof Text);
    assert.equal(typeof (wrap.delegateCallComponent as unknown as { setText: unknown }).setText, "function");
    assert.ok(wrap.delegateResultComponent instanceof Text);
    assert.equal(typeof (wrap.delegateResultComponent as unknown as { setText: unknown }).setText, "function");
    assert.ok((wrap.container?.render(80) ?? []).length > 0);

    runtime.rehydrateFromBranch([activateEntry()]);
    runtime.registerMutedToolCall("read-three-updates", "read");
    const shell = renderers.renderCall?.(updates[2]?.args, THEME, {
      ...ctx,
      state: ctx.state,
      lastComponent: wrap.shell,
    } as RenderContext);
    assert.ok(shell !== undefined);
    assert.deepEqual(shell.render(80), [], "muted call folds to strict 0 lines after updates");
  });

  test("real bash result renderer survives three clear() update cycles", async () => {
    // bash.js reads the host's global theme (not the `theme` argument).
    const themeUrl = pathToFileURL(
      join(resolveHostPkgDir(), "dist/modes/interactive/theme/theme.js"),
    ).href;
    const { initTheme } = (await import(themeUrl)) as { initTheme(): void };
    initTheme();
    const factory = (await hostRenderers("bash", "createShellRenderers")) as (
      prompt: string,
    ) => ToolRenderers;
    const base = factory("$");
    const runtime = createSessionRuntime();
    const renderers = createToolRendererResolver(runtime)("bash", () => base);
    assert.ok(renderers !== undefined);
    const ctx = makeCtx("bash-three-updates");
    driveUpdates(renderers, ctx, [0, 1, 2].map(index => ({
      args: { command: `echo ${index}` },
      result: { content: [{ type: "text", text: `${index}\n` }] },
    })));
    const wrap = wrapOf(ctx);
    // Real bash.js calls `context.lastComponent.clear()` then `addChild()`.
    assert.equal(typeof (wrap.delegateResultComponent as unknown as { clear: unknown }).clear, "function");
    assert.ok((wrap.container?.render(80) ?? []).length > 0);
  });

  test("edit (renderShell self) uses one Container, no host state pollution, and mutes to 0 lines", async () => {
    const native = (await hostRenderers("edit", "editRenderers")) as ToolRenderers;
    const base: ToolRenderers = { ...native, renderShell: "self" };
    assert.equal(base.renderShell, "self");

    const runtime = createSessionRuntime();
    const renderers = createToolRendererResolver(runtime)("edit", () => base);
    assert.ok(renderers !== undefined);
    const ctx = makeCtx("edit-three-updates");
    (ctx.state as Record<string, unknown>)["callComponent"] = "host-owned";
    const updates: Update[] = [0, 1, 2].map(index => ({
      args: { path: `/tmp/edit-${index}.txt` },
      result: { content: [{ type: "text", text: `ok ${index}` }] },
    }));
    const { shell } = driveUpdates(renderers, ctx, updates);

    const wrap = wrapOf(ctx);
    assert.ok(wrap.container instanceof Container);
    assert.ok(!(wrap.container instanceof Box), "no second Box around edit's own Box");
    assert.ok(wrap.delegateCallComponent instanceof Box, "native edit renderer owns one Box");
    assert.ok((wrap.delegateState as Record<string, unknown>)["callComponent"] instanceof Box);
    assert.equal(
      (ctx.state as Record<string, unknown>)["callComponent"],
      "host-owned",
      "host renderer field must not be touched",
    );
    assert.ok(shell.render(80).length > 0);

    runtime.rehydrateFromBranch([activateEntry()]);
    runtime.registerMutedToolCall("edit-three-updates", "edit");
    assert.deepEqual(shell.render(80), [], "muted edit folds to strict 0 lines");
  });
});
