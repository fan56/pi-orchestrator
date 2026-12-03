/**
 * `@aiwayds/pi-orchestrator` extension entry (WP-15a composition root).
 *
 * HARD RULE (architecture §2.3): zero module-level mutable state. Every call
 * to `createOrchestratorExtension()` produces a factory whose invocation
 * builds a brand-new `SessionRuntime` and binds every callback to that one
 * instance. The Pi host re-runs the extension factory on `/new`, `/resume`
 * and `/fork` while jiti may reuse the module cache, so instance state is the
 * only safe home for hydration flags, tool probes, timers and card indexes.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { ENTRY_PHASE_SEAL, ENTRY_ROLE, MSG_NOTICE } from "./src/core/types.ts";
import { ConfigStore } from "./src/infra/config-store.ts";
import { registerOrchestratorCommands } from "./src/runtime/commands.ts";
import type { ActivationPreconditionResult } from "./src/runtime/hooks.ts";
import { registerOrchestratorHooks } from "./src/runtime/hooks.ts";
import { createSessionRuntime } from "./src/runtime/session-runtime.ts";
import type { SessionRuntime } from "./src/runtime/session-runtime.ts";
import {
  isVirtualModel,
  registerInitialVirtualModel,
  switchToPhysicalFallback,
  switchToVirtualModel,
  syncVirtualModelCapacity,
  validateActivationPreconditions,
} from "./src/runtime/virtual-model.ts";
import { createAskUserQuestionTool } from "./src/tools/ask-user-question.ts";
import { createGitInspectTool } from "./src/tools/git-inspect.ts";
import { createHandoffTool } from "./src/tools/handoff.ts";
import { probeAndRegisterOptionalTools, registerLoadTimeTools } from "./src/tools/registry.ts";
import { createTodoWriteTool } from "./src/tools/todo-write.ts";
import {
  createNoticeMessageRenderer,
  createPhaseSealEntryRenderer,
  createRoleEntryRenderer,
} from "./src/tui/cards.ts";
import { openConfigOverlay } from "./src/tui/config-overlay.ts";
import { ensureDockMounted, syncDockSpinner } from "./src/tui/dock.ts";
import { openInspector } from "./src/tui/inspector.ts";
import { createToolRendererResolver } from "./src/tui/tool-folding.ts";

/** Injection point used by `MockPiHarness` to isolate config in a temp dir. */
export interface OrchestratorExtensionOptions {
  readonly configPath?: string;
}

/**
 * Build the Pi extension factory. No mutable binding outside the returned
 * function: `options` is read-only, and every registration closes over the
 * single `runtime` created when the factory is invoked for one session.
 */
export function createOrchestratorExtension(
  options: OrchestratorExtensionOptions = {},
): (pi: ExtensionAPI) => void {
  return function orchestratorExtension(pi: ExtensionAPI): void {
    // 1. One isolated runtime per factory invocation. `SessionRuntimeOptions`
    //    takes a `ConfigStore` (not a bare `configPath`), so map the injected
    //    path here; without it ConfigStore keeps its normal agent-dir default.
    const configStore =
      options.configPath === undefined ? undefined : new ConfigStore(options.configPath);
    const runtime: SessionRuntime = createSessionRuntime(
      configStore === undefined ? {} : { configStore },
    );

    // 2. Load-time synchronous registration (so /resume restores the model).
    registerInitialVirtualModel(pi, runtime);

    // 3. Load-time tools (conflict-free handoff).
    registerLoadTimeTools(pi, runtime, createHandoffTool(pi, runtime));

    // 4. Renderers (entry / hidden notice / tool folding).
    pi.registerEntryRenderer(ENTRY_ROLE, createRoleEntryRenderer(runtime));
    pi.registerEntryRenderer(ENTRY_PHASE_SEAL, createPhaseSealEntryRenderer(runtime));
    pi.registerMessageRenderer(MSG_NOTICE, createNoticeMessageRenderer());
    pi.registerToolRenderer(createToolRendererResolver(runtime));

    // 5. Shortcut. Pi 1.5.2 signature:
    //    registerShortcut(shortcut: KeyId, options: {
    //      description?: string;
    //      handler: (ctx: ExtensionContext) => Promise<void> | void;
    //    }): void;   (dist/core/extensions/types.d.ts:1275-1278)
    pi.registerShortcut("alt+o", {
      description: "Open Orchestrator Inspector",
      handler: async (ctx) => {
        await openInspector(ctx, runtime);
      },
    });

    // 6. Slash commands.
    registerOrchestratorCommands(pi, runtime, {
      openInspector: (ctx) => openInspector(ctx, runtime),
      openConfig: (ctx) =>
        openConfigOverlay(ctx, runtime, () => {
          syncVirtualModelCapacity(pi, runtime, ctx);
          runtime.requestRender();
        }),
      syncVirtualModelCapacity: (ctx) => {
        syncVirtualModelCapacity(pi, runtime, ctx);
      },
    });

    // 7. Lifecycle hooks. All sibling modules are injected as closures bound
    //    to this runtime; `hooks.ts` never imports them directly.
    registerOrchestratorHooks(pi, runtime, {
      probeOptionalTools: () => {
        probeAndRegisterOptionalTools(pi, runtime, {
          gitInspect: () => createGitInspectTool(pi, runtime),
          todoWrite: () => createTodoWriteTool(runtime),
          askUserQuestion: () => createAskUserQuestionTool(runtime),
        });
      },
      syncVirtualModelCapacity: (ctx) => {
        syncVirtualModelCapacity(pi, runtime, ctx);
      },
      ensureDockMounted: (ctx) => {
        ensureDockMounted(ctx, runtime);
      },
      validateActivationPreconditions: (ctx): ActivationPreconditionResult => {
        const result = validateActivationPreconditions(pi, runtime, ctx);
        return result.ok ? true : { valid: false, reason: result.error };
      },
      switchToPhysicalFallback: (ctx) => switchToPhysicalFallback(pi, runtime, ctx),
      // P1-1: deferred activation must commit the virtual model before the
      // role entry lands; hooks.ts awaits this callback.
      switchToVirtualModel: (ctx) => switchToVirtualModel(pi, runtime, ctx),
      isVirtualModel: (model) => isVirtualModel(model),
    });

    // 8. Spinner coupling. Start on `agent_start` (P1-10): a `_prepareRun()`
    //    failure between `before_agent_start` and `agent_start` then never
    //    leaves a timer behind. `agent_end` + `agent_settled` both stop it.
    //    TUI-only: rpc / print / json sessions must never allocate a timer.
    pi.on("agent_start", (_event, ctx) => {
      if (ctx.mode === "tui") syncDockSpinner(runtime);
    });
    pi.on("agent_end", () => {
      syncDockSpinner(runtime);
    });
    pi.on("agent_settled", () => {
      syncDockSpinner(runtime);
    });
  };
}

export default function orchestratorExtension(pi: ExtensionAPI): void {
  createOrchestratorExtension()(pi);
}
