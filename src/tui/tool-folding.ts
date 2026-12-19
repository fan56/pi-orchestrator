/**
 * Zero-line tool folding via the public `registerToolRenderer` resolver (WP-12).
 *
 * Pi 1.5.2 resolves tool renderers by tool NAME, before it knows the
 * `toolCallId`, and `/resume` / `/fork` / `/reload` mount history components
 * BEFORE `session_start` hydrates the branch (architecture §6.3, R1 / §9.3
 * weak point 1). The resolver therefore takes over every tool while
 * `!runtime.hydrated` and returns a `renderShell: "self"` wrapper whose
 * `render(width)` decides at render time whether this exact call is muted.
 *
 * Only public extension APIs are used; no host prototype / private field is
 * touched (ADR-0001). All wrapper state lives under an isolated key on the
 * host-shared `ctx.state`; native renderers keep receiving their own state
 * object so fields such as `state.callComponent` (used by Pi's `edit`
 * renderer) can never collide with ours.
 */

import { Box, Container, Text } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import type {
  Theme,
  ToolRendererResolver,
  ToolRenderers,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";

import type { SessionRuntime } from "../runtime/session-runtime.ts";

/** Derive the (unexported) render-context shape purely from public types. */
type RenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
type AgentToolResultLike = Parameters<NonNullable<ToolRenderers["renderResult"]>>[0];

/** Structural view of a tool result: enough for image detection and output. */
export interface ToolResultLike {
  content?: readonly unknown[];
  details?: unknown;
  isError?: boolean;
}

/**
 * Isolated namespace on the host's per-tool-call `ctx.state`. Never write
 * wrapper fields (notably `callComponent`) directly onto the top level: Pi's
 * built-in `edit` renderer uses that name for its own Box.
 */
export const WRAP_KEY = "__piOrchestratorFold";

/** Wrapper-owned state, stored at `ctx.state[WRAP_KEY]`. */
export interface FoldRenderState {
  /** Legacy read-only alias of `container` when it is a Box (see `stateOf`). */
  readonly box?: Box;
  /** The single native-looking shell; created once per toolCallId. */
  container?: Box | Container;
  /** Component returned to Pi by `renderCall`; reused on every update. */
  shell?: Component;
  /** The native shell mode: `"self"` already carries its own Box/padding. */
  baseShell?: "default" | "self";
  toolName: string;
  args: unknown;
  result: ToolResultLike | null;
  hasImage: boolean;
  /** State object handed to the native `renderCall` / `renderResult`. */
  delegateState: Record<string, unknown>;
  /** Last component returned by the native call renderer. */
  delegateCallComponent?: Component;
  /** Last component returned by the native result renderer. */
  delegateResultComponent?: Component;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Pi initialises `ctx.state` to `{}` and reuses the same object for the call
 * and result renderers of one toolCallId. Normalise in place (never replace)
 * and expose one non-enumerable legacy `box` getter for existing consumers.
 */
function stateOf(ctx: RenderContext): FoldRenderState {
  const hostState: Record<string, unknown> = isRecord(ctx.state)
    ? ctx.state as Record<string, unknown>
    : {};
  if (!isRecord(ctx.state)) ctx.state = hostState;

  let wrap = hostState[WRAP_KEY];
  if (!isRecord(wrap)) {
    wrap = {};
    hostState[WRAP_KEY] = wrap;
  }
  const state = wrap as unknown as FoldRenderState;

  if (!Object.prototype.hasOwnProperty.call(hostState, "box")) {
    Object.defineProperty(hostState, "box", {
      configurable: true,
      enumerable: false,
      get: () => (state.container instanceof Box ? state.container : undefined),
    });
  }

  if (state.toolName === undefined) state.toolName = "";
  if (state.args === undefined) state.args = {};
  if (state.result === undefined) state.result = null;
  if (state.hasImage === undefined) state.hasImage = false;
  if (!isRecord(state.delegateState)) state.delegateState = {};
  return state;
}

function hasImageBlock(result: ToolResultLike | null): boolean {
  if (result === null || !Array.isArray(result.content)) return false;
  return result.content.some(
    (block) => isRecord(block) && block.type === "image",
  );
}

function backgroundOf(
  ctx: RenderContext,
  theme: Theme,
): (text: string) => string {
  if (ctx.isPartial) return (text) => theme.bg("toolPendingBg", text);
  if (ctx.isError) return (text) => theme.bg("toolErrorBg", text);
  return (text) => theme.bg("toolSuccessBg", text);
}

/** Native-like call fallback: bold `toolTitle` + pretty-printed arguments. */
function callFallback(
  toolName: string,
  args: unknown,
  theme: Theme,
  expanded: boolean,
): Component {
  const title = theme.fg("toolTitle", theme.bold(toolName));
  let body: string;
  try {
    body = JSON.stringify(args, null, 2) ?? "";
  } catch {
    body = "[unserializable]";
  }
  if (!expanded && body.length > 600) body = `${body.slice(0, 600)}\n...`;
  return new Text(`${title}\n\n${body}`, 0, 0);
}

/** Native-like result fallback: plain text blocks tinted with `toolOutput`. */
function resultFallback(result: ToolResultLike, theme: Theme): Component | undefined {
  const content = Array.isArray(result.content) ? result.content : [];
  const chunks: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      chunks.push(block.text);
    }
  }
  if (chunks.length === 0) return undefined;
  const text = chunks
    .join("\n")
    .split("\n")
    .map((line) => theme.fg("toolOutput", line))
    .join("\n");
  return new Text(text, 0, 0);
}

/**
 * Rebuild the one shared shell from the current call/result delegate
 * components. A native `renderShell: "self"` renderer (e.g. `edit`) already
 * returns its own Box, so it is hosted in a plain Container: wrapping it in a
 * second Box would double the frame and inner padding.
 */
function refreshShell(ctx: RenderContext, state: FoldRenderState, theme: Theme): void {
  if (state.container === undefined) {
    state.container =
      state.baseShell === "self"
        ? new Container()
        : new Box(ctx.outputPad, 1, backgroundOf(ctx, theme));
  }
  const container = state.container;
  if (container instanceof Box) {
    container.setBgFn(backgroundOf(ctx, theme));
    container.setPaddingX(Number.isFinite(ctx.outputPad) ? Math.max(0, ctx.outputPad) : 1);
  }
  container.clear();
  container.addChild(
    state.delegateCallComponent ?? callFallback(state.toolName, state.args, theme, ctx.expanded),
  );
  if (state.delegateResultComponent !== undefined) {
    container.addChild(state.delegateResultComponent);
  } else if (state.result !== null) {
    const fallback = resultFallback(state.result, theme);
    if (fallback !== undefined) container.addChild(fallback);
  }
  container.invalidate();
}

/** The wrapper that performs the render-time mute decision. */
function createShellComponent(
  runtime: SessionRuntime,
  ctx: RenderContext,
  state: FoldRenderState,
): Component {
  return {
    render(width: number): ReturnType<Component["render"]> {
      if (runtime.isToolCallMuted(ctx.toolCallId) && !state.hasImage) return [];
      return state.container === undefined ? [] : state.container.render(width);
    },
    invalidate(): void {
      state.container?.invalidate();
    },
  };
}

/**
 * Pure gate: `true` means this tool name must be taken over by our wrapper.
 */
export function shouldFoldToolCall(runtime: SessionRuntime, toolName: string): boolean {
  if (!runtime.hydrated) return true;
  return runtime.getState().role !== null || runtime.isToolNameMutedInSession(toolName);
}

/**
 * Resolver for `pi.registerToolRenderer()`.
 */
export function createToolRendererResolver(runtime: SessionRuntime): ToolRendererResolver {
  return (toolName, next): ToolRenderers | undefined => {
    if (!shouldFoldToolCall(runtime, toolName)) return next();
    runtime.toolRendererEngaged = true; // C-11 status observation (F8)

    // Capture the remaining renderers once; they are the native appearance we
    // restore inside our single shell for non-muted calls.
    const base = next();

    const renderCall = (
      args: unknown,
      theme: Theme,
      ctx: RenderContext,
    ): Component => {
      const state = stateOf(ctx);
      state.toolName = toolName;
      state.args = args;
      state.baseShell = base?.renderShell;
      // Pi hands us its previous wrapper component as `lastComponent`. Native
      // renderers expect THEIR OWN previous component there; give each one an
      // isolated state object and its own delegate component.
      const delegated = base?.renderCall?.(args, theme, {
        ...ctx,
        state: state.delegateState,
        lastComponent: state.delegateCallComponent,
      });
      state.delegateCallComponent =
        delegated ?? callFallback(toolName, args, theme, ctx.expanded);
      refreshShell(ctx, state, theme);
      if (state.shell === undefined) {
        state.shell = createShellComponent(runtime, ctx, state);
      }
      return state.shell;
    };

    const renderResult = (
      result: ToolResultLike,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx: RenderContext,
    ): Component => {
      const state = stateOf(ctx);
      state.result = result;
      state.hasImage = hasImageBlock(result);
      const delegated = base?.renderResult?.(
        result as unknown as AgentToolResultLike,
        options,
        theme,
        {
          ...ctx,
          state: state.delegateState,
          lastComponent: state.delegateResultComponent,
        },
      );
      state.delegateResultComponent = delegated ?? resultFallback(result, theme);
      refreshShell(ctx, state, theme);
      // Only the call renderer returns the shell; adding a second frame here
      // would stack two native-looking shells.
      return { render: () => [], invalidate: () => {} };
    };

    return { renderShell: "self", renderCall, renderResult };
  };
}
