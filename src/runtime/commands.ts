/**
 * `/orchestrator` slash command and argument completions (WP-08a).
 *
 * Commands are the only user-facing activation entry point besides selecting
 * the virtual model with `/model`. Every state change is persisted as an
 * `orchestrator:role` entry and immediately mirrored into the runtime with
 * `applyCommittedEntry()` so TUI and non-TUI sessions behave identically
 * (architecture §3.2 unified write protocol, §6.6).
 *
 * Model switches are wrapped by `switchToVirtualModel()` /
 * `switchToPhysicalFallback()`, which own the `internalModelSwitch` try/finally
 * guard and the boolean-result fallback chain. No module-level mutable state.
 */

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { RouteConfig, RoleEntryData } from "../core/types.ts";
import { ENTRY_ROLE } from "../core/types.ts";
import { validateEffectiveConfig } from "../core/config-model.ts";
import type { SessionRuntime } from "./session-runtime.ts";
import {
  switchToPhysicalFallback,
  switchToVirtualModel,
  validateActivationPreconditions,
} from "./virtual-model.ts";

// ---------------------------------------------------------------------------
// Public contracts
// ---------------------------------------------------------------------------

export interface OrchestratorCommandCallbacks {
  /** Open the three-tab Inspector overlay (empty state is allowed). */
  readonly openInspector: (ctx: ExtensionContext) => void | Promise<void>;
  /** Open the global / workspace config overlay. */
  readonly openConfig: (ctx: ExtensionContext) => void | Promise<void>;
  /** Re-register the virtual model when its computed capacity changed. */
  readonly syncVirtualModelCapacity: (ctx: ExtensionContext) => void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Constants / total readers
// ---------------------------------------------------------------------------

const SUBCOMMANDS = ["on", "off", "status", "view", "config"] as const;
type Subcommand = (typeof SUBCOMMANDS)[number];

const SUBCOMMAND_DESCRIPTIONS: Readonly<Record<Subcommand, string>> = {
  on: "Activate the Planner -> Executor orchestration loop",
  off: "Deactivate orchestration and restore a physical model",
  status: "Show orchestration status (default)",
  view: "Open the orchestration inspector",
  config: "Edit Planner / Executor model configuration",
};

const COMMAND_DESCRIPTION = "Orchestrator loop: on | off | status | view | config";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function routeLabel(route: RouteConfig): string {
  if (route.provider === "" || route.model === "") return "not configured";
  const base = `${route.provider}/${route.model}`;
  return route.effort === "" ? base : `${base} (${route.effort})`;
}

function showCacheMissNoticesEnabled(pi: ExtensionAPI): boolean {
  try {
    const settings = asRecord(pi.getSettings() as unknown);
    if (settings === null) return false;
    // pi 1.6.1+ / 1.7.0 moved this setting to `notices.cacheMisses` and drop
    // the legacy key; 1.5.2 still uses `showCacheMissNotices`.
    const cacheMisses = asRecord(settings.notices)?.cacheMisses;
    if (typeof cacheMisses === "boolean") return cacheMisses;
    return settings.showCacheMissNotices === true;
  } catch {
    return false;
  }
}

/** P1-9: surface one config-degradation warning per command entry point. */
function notifyConfigWarning(runtime: SessionRuntime, ctx: ExtensionContext): void {
  const warning = runtime.consumeConfigWarning();
  if (warning !== null) ctx.ui.notify(warning, "warning");
}

function parseSubcommand(args: string): Subcommand | null {
  const normalized = args.trim().toLowerCase();
  if (normalized === "") return "status";
  return SUBCOMMANDS.find((candidate) => candidate === normalized) ?? null;
}

function getArgumentCompletions(argumentPrefix: string): AutocompleteItem[] {
  const prefix = argumentPrefix.trim().toLowerCase();
  return SUBCOMMANDS.filter((name) => name.startsWith(prefix)).map((name) => ({
    value: name,
    label: name,
    description: SUBCOMMAND_DESCRIPTIONS[name],
  }));
}

// ---------------------------------------------------------------------------
// Status rendering
// ---------------------------------------------------------------------------

function statusText(pi: ExtensionAPI, runtime: SessionRuntime, ctx: ExtensionContext): string {
  const state = runtime.getState();
  const config = runtime.getEffectiveConfig(ctx.cwd);
  const validation = validateEffectiveConfig(config);
  const lines: string[] = [];

  if (state.role === null) {
    lines.push("Orchestrator: inactive. Run /orchestrator on or select orchestrator/orchestrator with /model.");
  } else {
    lines.push(`Orchestrator: active (${state.role}, ${state.reason}).`);
  }
  lines.push(`Planner route: ${routeLabel(config.planner)}`);
  lines.push(`Executor route: ${routeLabel(config.executor)}`);
  lines.push(`Review round: ${state.reviewRound}`);
  lines.push(
    `Steps: executor ${state.executorSteps}, turn ${state.turnSteps}, session ${state.sessionSteps}`,
  );
  lines.push(
    validation.valid
      ? "Config warnings: none"
      : `Config warnings: ${validation.errors.map((item) => item.message).join(" ")} Run /orchestrator config.`,
  );
  lines.push(
    showCacheMissNoticesEnabled(pi)
      ? "Cache-miss notices are enabled; you can turn them off in /settings."
      : "Model switches may show cache-miss notices; they can be turned off in /settings.",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerOrchestratorCommands(
  pi: ExtensionAPI,
  runtime: SessionRuntime,
  callbacks: OrchestratorCommandCallbacks,
): void {
  pi.registerCommand("orchestrator", {
    description: COMMAND_DESCRIPTION,
    getArgumentCompletions,
    handler: async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
      const subcommand = parseSubcommand(args);
      if (subcommand === null) {
        ctx.ui.notify(`Unknown /orchestrator argument "${args.trim()}". Use: ${COMMAND_DESCRIPTION}.`, "warning");
        return;
      }

      if (subcommand === "view") {
        // P2-6: inspector / config overlays are terminal-only components.
        if (ctx.mode !== "tui" || !ctx.hasUI) {
          ctx.ui.notify("Orchestrator view/config requires interactive TUI mode.", "info");
          return;
        }
        await callbacks.openInspector(ctx);
        return;
      }
      if (subcommand === "config") {
        if (ctx.mode !== "tui" || !ctx.hasUI) {
          ctx.ui.notify("Orchestrator view/config requires interactive TUI mode.", "info");
          return;
        }
        notifyConfigWarning(runtime, ctx);
        await callbacks.openConfig(ctx);
        await callbacks.syncVirtualModelCapacity(ctx);
        return;
      }
      if (subcommand === "status") {
        notifyConfigWarning(runtime, ctx);
        ctx.ui.notify(statusText(pi, runtime, ctx), "info");
        return;
      }

      if (subcommand === "on") {
        runtime.pendingOff = false;
        notifyConfigWarning(runtime, ctx);
        const validation = validateActivationPreconditions(pi, runtime, ctx);
        if (!validation.ok) {
          ctx.ui.notify(validation.error ?? "Orchestrator activation failed.", "warning");
          return;
        }
        if (runtime.isRunning) {
          runtime.pendingActivate = true;
          ctx.ui.notify("Orchestrator will activate after the current step.", "info");
          return;
        }

        await callbacks.syncVirtualModelCapacity(ctx);
        const previousRole = runtime.getState().role;
        const entry: RoleEntryData = {
          v: 1,
          role: "planner",
          reason: "activate",
          plan: null,
          notes: null,
          reviewRound: 0,
          prev: previousRole,
          selection: {
            provider: validation.config.planner.provider,
            model: validation.config.planner.model,
            ...(validation.config.planner.effort === ""
              ? {}
              : { effort: validation.config.planner.effort }),
          },
        };
        // P1-2: the model switch is the commit point. Never leave an active
        // role entry behind when `setModel` refuses the virtual model.
        const switched = await switchToVirtualModel(pi, runtime, ctx);
        if (!switched) return;
        pi.appendEntry(ENTRY_ROLE, entry);
        runtime.applyCommittedEntry(ctx.sessionManager.getBranch().at(-1));
        runtime.setHiddenThinkingActive(ctx.ui, true);
        runtime.requestRender();
        return;
      }

      // subcommand === "off"
      runtime.pendingActivate = false;
      if (runtime.isRunning) {
        runtime.pendingOff = true;
        ctx.ui.notify("Orchestrator will turn off after the current step.", "info");
        return;
      }
      if (runtime.getState().role === null) {
        ctx.ui.notify("Orchestrator is already inactive.", "info");
        return;
      }

      const previousRole = runtime.getState().role;
      const entry: RoleEntryData = {
        v: 1,
        role: null,
        reason: "off",
        plan: null,
        notes: null,
        reviewRound: 0,
        prev: previousRole,
        selection: null,
      };
      pi.appendEntry(ENTRY_ROLE, entry);
      runtime.applyCommittedEntry(ctx.sessionManager.getBranch().at(-1));
      await switchToPhysicalFallback(pi, runtime, ctx);
      runtime.setHiddenThinkingActive(ctx.ui, false);
      runtime.requestRender();
    },
  });
}
