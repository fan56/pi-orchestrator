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
import { validateEffectiveConfig, VIRTUAL_MODEL_ID, VIRTUAL_PROVIDER } from "../core/config-model.ts";
import { effectivePlannerExtraTools } from "../core/policy.ts";
import type { DecisionStats } from "../core/decision/caller.ts";
import { styleFromAskStyle } from "../core/decision-style.ts";
import type { SessionRuntime } from "./session-runtime.ts";
import { isDurableHost, reviewContinuationBudget } from "./continuation-budget.ts";
import {
  switchToPhysicalFallback,
  switchToVirtualModel,
  validateActivationPreconditions,
  validateComboActivationPreconditions,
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
  /** Decision-layer counters for the status line; undefined = layer absent. */
  readonly getDecisionStats?: () => DecisionStats | undefined;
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

function parseSubcommand(args: string): { readonly subcommand: Subcommand; readonly comboName: string } | null {
  const trimmed = args.trim();
  if (trimmed === "") return { subcommand: "status", comboName: "" };
  const parts = trimmed.split(/\s+/);
  const head = (parts[0] ?? "").toLowerCase();
  const subcommand = SUBCOMMANDS.find((candidate) => candidate === head);
  if (subcommand === undefined) return null;
  // Only `on` takes an optional combo name; other subcommands ignore extras.
  const comboName = subcommand === "on" ? (parts[1] ?? "").toLowerCase() : "";
  return { subcommand, comboName };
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

function decisionStatusLine(stats: DecisionStats | undefined): string {
  if (
    stats === undefined ||
    (stats.calls === 0 && stats.failures === 0 && stats.skipped === 0)
  ) {
    return "decision: off";
  }
  const ok = Math.max(0, stats.calls - stats.failures);
  const sites = stats.bySite;
  return `decision: ${stats.calls} calls (${ok} ok, ${stats.failures} failed, ${stats.skipped} skipped) · classify ${sites.classify} / review ${sites.review} / goal ${sites.goal}`;
}

/**
 * WP-15 status value for `Decision style:`. The session's first-ask result
 * (`runtime.decisionStyle`, sync-v2 §4.8) wins over the configured `askStyle`;
 * an unanswered degrade (cancelled / timed-out panel, no UI) reads as
 * "not answered (no more asks this session)", distinct from an explicit empty
 * selection's `none`. Without either, the next first handoff asks once.
 */
function decisionStyleStatusValue(runtime: SessionRuntime, askStyle: string): string {
  const session = runtime.decisionStyle;
  if (session !== null) {
    if (!session.answered) {
      return "not answered (no more asks this session)";
    }
    return session.categories.length > 0 ? session.categories.join(", ") : "none";
  }
  const configured = styleFromAskStyle(askStyle);
  if (configured === undefined) return "not set (asks once)";
  return configured.categories.length > 0 ? configured.categories.join(", ") : "none";
}

function statusText(pi: ExtensionAPI, runtime: SessionRuntime, ctx: ExtensionContext, stats?: DecisionStats): string {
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
  const comboNames = Object.keys(config.combos);
  if (comboNames.length > 0) {
    lines.push(`Combinations: ${comboNames.sort((a, b) => a.localeCompare(b)).join(", ")}`);
  }
  lines.push(`Review round: ${state.reviewRound}`);
  lines.push(
    `Steps: executor ${state.executorSteps}, turn ${state.turnSteps}, session ${state.sessionSteps}`,
  );
  lines.push(decisionStatusLine(stats));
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
  // Host-dependent tail (C-11): observed values only, never guessed from the
  // host name (`isDurableHost` reads the env fresh on every call).
  const durable = isDurableHost(process.env);
  if (durable) {
    lines.push("Host: pi-durable-tui");
  }
  lines.push(
    runtime.toolRendererEngaged
      ? "Tool folding: engaged"
      : "Tool folding: not engaged (host renders tool rows)",
  );
  const continuationBudget = reviewContinuationBudget({
    used: runtime.chainContinues,
    queuedInputs: runtime.queuedInputsInChain,
    durable,
  });
  if (continuationBudget !== Number.POSITIVE_INFINITY) {
    lines.push(`Continuations: ${runtime.chainContinues}/${continuationBudget}`);
  }
  // WP-15: decision-style gate and the effective planner extra tools. The
  // C-11 host-dependent tail above is untouched; these two lines append after
  // it and read only plain runtime/config fields, so non-TUI modes are safe.
  lines.push(`Decision style: ${decisionStyleStatusValue(runtime, config.askStyle)}`);
  const extraTools = effectivePlannerExtraTools(config.plannerExtraTools);
  lines.push(
    extraTools.length > 0
      ? `Planner extra tools: ${extraTools.join(", ")}`
      : "Planner extra tools: none",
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
      const parsed = parseSubcommand(args);
      if (parsed === null) {
        ctx.ui.notify(`Unknown /orchestrator argument "${args.trim()}". Use: ${COMMAND_DESCRIPTION}.`, "warning");
        return;
      }
      const subcommand = parsed.subcommand;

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
        ctx.ui.notify(statusText(pi, runtime, ctx, callbacks.getDecisionStats?.()), "info");
        return;
      }

      if (subcommand === "on") {
        runtime.pendingOff = false;
        notifyConfigWarning(runtime, ctx);
        // Named combination: `/orchestrator on <name>` routes through the
        // `orchestrator-<name>` virtual model; an unknown name reports the
        // usable names instead of activating.
        const comboName = parsed.comboName;
        const validation =
          comboName === ""
            ? validateActivationPreconditions(pi, runtime, ctx)
            : validateComboActivationPreconditions(pi, runtime, ctx, comboName);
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
        const selection = validation.config.planner;
        const entry: RoleEntryData = {
          v: 1,
          role: "planner",
          reason: "activate",
          plan: null,
          notes: null,
          reviewRound: 0,
          prev: previousRole,
          selection: {
            provider: selection.provider,
            model: selection.model,
            ...(selection.effort === "" ? {} : { effort: selection.effort }),
          },
        };
        // P1-2: the model switch is the commit point. Never leave an active
        // role entry behind when `setModel` refuses the virtual model.
        const switched = await switchToVirtualModel(
          pi,
          runtime,
          ctx,
          comboName === "" ? VIRTUAL_MODEL_ID : `orchestrator-${comboName}`,
        );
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
      // WP-13b (M8): the immediate off is one of the four unified off
      // landing points; clear every session-scoped feature field.
      runtime.resetSessionScopedState();
      await switchToPhysicalFallback(pi, runtime, ctx);
      runtime.setHiddenThinkingActive(ctx.ui, false);
      runtime.requestRender();
    },
  });
}
