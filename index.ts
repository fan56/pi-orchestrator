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

import { decisionCaller } from "./src/core/decision/caller.ts";
import type { DecisionCallerDeps, DecisionRegistryLike } from "./src/core/decision/caller.ts";
import { DecisionLog } from "./src/core/decision/log.ts";
import { quotaRouteKey, QuotaService } from "./src/runtime/quota-service.ts";
import type { QuotaWindow } from "./src/core/quota.ts";
import { ENTRY_PHASE_SEAL, ENTRY_ROLE, MSG_NOTICE } from "./src/core/types.ts";
import { ConfigStore } from "./src/infra/config-store.ts";
import { registerOrchestratorCommands } from "./src/runtime/commands.ts";
import { createBeforeFirstHandoff } from "./src/runtime/decision-style-ask.ts";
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
import { commitHandoff, createHandoffTool } from "./src/tools/handoff.ts";
import { probeAndRegisterOptionalTools, registerLoadTimeTools } from "./src/tools/registry.ts";
import { createTaskUpdateTool } from "./src/tools/task-update.ts";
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
import { createAssistantBodyMuter } from "./src/tui/text-mute-transformer.ts";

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

    // 3. Load-time tools (conflict-free handoff + the task ledger updater).
    //    WP-15: the one-time decision-style first ask rides the handoff tool's
    //    `beforeFirstHandoff` hook (sync-v2 §4.8) — it fires only while
    //    `state.plan === null`, so review send-backs never re-trigger it.
    //    `orchestrator_task_update` registers here so executor turns can
    //    update the task ledger.
    registerLoadTimeTools(
      pi,
      runtime,
      createHandoffTool(pi, runtime, {
        beforeFirstHandoff: createBeforeFirstHandoff(pi, runtime),
      }),
      [createTaskUpdateTool(pi, runtime)],
    );

    // 4. Renderers (entry / hidden notice / tool folding).
    pi.registerEntryRenderer(ENTRY_ROLE, createRoleEntryRenderer(runtime));
    pi.registerEntryRenderer(ENTRY_PHASE_SEAL, createPhaseSealEntryRenderer(runtime));
    pi.registerMessageRenderer(MSG_NOTICE, createNoticeMessageRenderer());
    pi.registerToolRenderer(createToolRendererResolver(runtime));
    // ADR-0005: native assistant-body muting while orchestration is active.
    // Registered at load because the host snapshots the transformer registry
    // per component; the mute verdict reads live runtime state per call.
    // Config is a global-only leaf, so `getEffectiveConfig("")` is exact.
    pi.registerMarkdownTransformer(createAssistantBodyMuter(runtime), {
      messageTypes: ["assistant"],
    });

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
      getDecisionStats: () => decisionCallerInstance.getStats(),
    });

    // 7. Lifecycle hooks. All sibling modules are injected as closures bound
    //    to this runtime; `hooks.ts` never imports them directly.
    //
    //    Decision layer (dsh-orchestrator 0.8.0 alignment): one log + one
    //    caller per extension instance. `ctx.cwd` is captured by every hook
    //    callback below, so the caller's config getter can resolve the
    //    effective config lazily; the host registry is picked up on first
    //    sight and then served to the caller through a mutable cell.
    let lastRegistry: DecisionRegistryLike | null = null;
    let lastQuotaRegistry: unknown = null;
    let lastCwd = "";
    const decisionLog = new DecisionLog();
    const callerDeps: DecisionCallerDeps = {
      config: () => {
        const cfg = runtime.getEffectiveConfig(lastCwd);
        return {
          decisionEnabled: cfg.decisionEnabled,
          decisionClassify: cfg.decisionClassify,
          decisionReview: cfg.decisionReview,
          decisionGoal: cfg.decisionGoal,
          decisionBackend: cfg.decisionBackend,
          decisionModel: cfg.decisionModel,
          decisionTimeoutMs: cfg.decisionTimeoutMs,
        };
      },
      registry: null,
    };
    const decisionCallerInstance = decisionCaller(callerDeps);

    // Quota chip service (0.2.0): master switch from the effective config;
    // the route is the current role's selection resolved through the host
    // registry. Off = the service answers empty with zero I/O.
    const quotaService = new QuotaService({
      enabled: () => runtime.getEffectiveConfig(lastCwd).quotaEnabled,
      // A3 (oldfox): the route is resolved FROM the routeKey so a cached
      // bucket always queries its own provider/model — never the live
      // call-time selection of whichever role happens to be active.
      route: (routeKey: string) => {
        const registry = lastQuotaRegistry as import("./src/runtime/quota-service.ts").QuotaRegistryLike | null;
        if (registry === null) return null;
        const separator = routeKey.indexOf("/");
        if (separator <= 0 || separator === routeKey.length - 1) return null;
        return { registry, provider: routeKey.slice(0, separator), modelId: routeKey.slice(separator + 1) };
      },
    });
    // A bounded per-frame snapshot for the dock chip: refreshed at most once
    // per 30s window, otherwise the last windows are reused. B4: the cache
    // is keyed by routeKey — a provider/model switch invalidates it instead
    // of showing the previous route's numbers.
    let quotaCache:
      | { readonly at: number; readonly routeKey: string; readonly windows: readonly QuotaWindow[] }
      | undefined;
    const quotaWindowsForDock = (): readonly QuotaWindow[] | undefined => {
      if (runtime.getEffectiveConfig(lastCwd).quotaEnabled !== true) return undefined;
      const provider = runtime.getState().selection?.provider ?? "";
      const modelId = runtime.getState().selection?.model ?? "";
      if (provider === "" || modelId === "") return undefined;
      const routeKey = quotaRouteKey(provider, modelId);
      const now = Date.now();
      if (quotaCache === undefined || quotaCache.routeKey !== routeKey || now - quotaCache.at > 30_000) {
        void quotaService
          .quotaFor(routeKey)
          .then((reply) => {
            quotaCache = { at: Date.now(), routeKey, windows: reply.windows };
          })
          .catch(() => {});
        if (quotaCache === undefined || quotaCache.routeKey !== routeKey) return undefined;
      }
      return quotaCache.windows;
    };

    registerOrchestratorHooks(pi, runtime, {
      probeOptionalTools: () => {
        probeAndRegisterOptionalTools(pi, runtime, {
          gitInspect: () => createGitInspectTool(pi, runtime),
          todoWrite: () => createTodoWriteTool(runtime),
          askUserQuestion: () => createAskUserQuestionTool(runtime),
        });
      },
      syncVirtualModelCapacity: (ctx) => {
        lastCwd = ctx.cwd ?? lastCwd;
        if (lastRegistry === null) {
          lastRegistry = ctx.modelRegistry as unknown as DecisionRegistryLike;
          callerDeps.registry = lastRegistry;
        }
        if (lastQuotaRegistry === null) {
          lastQuotaRegistry = ctx.modelRegistry as unknown;
        }
        syncVirtualModelCapacity(pi, runtime, ctx);
      },
      ensureDockMounted: (ctx) => {
        lastCwd = ctx.cwd ?? lastCwd;
        ensureDockMounted(ctx, runtime, quotaWindowsForDock);
      },
      validateActivationPreconditions: (ctx): ActivationPreconditionResult => {
        lastCwd = ctx.cwd ?? lastCwd;
        const result = validateActivationPreconditions(pi, runtime, ctx);
        return result.ok ? true : { valid: false, reason: result.error };
      },
      switchToPhysicalFallback: (ctx) => switchToPhysicalFallback(pi, runtime, ctx),
      // P1-1: deferred activation must commit the virtual model before the
      // role entry lands; hooks.ts awaits this callback.
      switchToVirtualModel: (ctx) => switchToVirtualModel(pi, runtime, ctx),
      isVirtualModel: (model) => isVirtualModel(model),
      decisionCaller: () => decisionCallerInstance,
      decisionLog: () => decisionLog,
      // WP-14c (hooks D, sync-v2 §4.11): the slash-skill direct path commits
      // through the same programmatic entry the handoff tool uses.
      commitHandoff: (ctx, input, options) => commitHandoff(pi, runtime, ctx, input, options),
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
