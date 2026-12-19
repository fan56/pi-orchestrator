/**
 * Two-phase tool registration (WP-10).
 *
 * `orchestrator_handoff` is registered synchronously during the extension
 * factory (load time). The three optional helpers are probed once per session
 * instance at `session_start`, when `pi.getAllTools()` is finally populated.
 *
 * The single-shot guard lives on the session runtime instance, never at module
 * scope: the Pi host re-runs the extension factory on `/new`, `/resume` and
 * `/fork` while jiti may reuse the module cache. An instance-local
 * `toolsProbed` is therefore the only safe home (P1-5).
 */

import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { SessionRuntime } from "../runtime/session-runtime.ts";

/** Factories for the three conflict-yielding optional tools. */
export interface OptionalToolFactories {
  readonly gitInspect: () => ToolDefinition;
  readonly todoWrite: () => ToolDefinition;
  readonly askUserQuestion: () => ToolDefinition;
}

/**
 * Load-time registration of the conflict-free orchestration tools: the
 * handoff tool plus any `extra` load-time tools (WP-10 passes the task
 * update tool here). Every registered name is claimed as owned so the
 * visibility layer (Planner hiding) and hooks see a consistent set.
 */
export function registerLoadTimeTools(
  pi: ExtensionAPI,
  runtime: SessionRuntime,
  handoffTool: ToolDefinition,
  extra: readonly ToolDefinition[] = [],
): void {
  pi.registerTool(handoffTool);
  runtime.ownedTools.add("orchestrator_handoff");
  for (const tool of extra) {
    pi.registerTool(tool);
    runtime.ownedTools.add(tool.name);
  }
}

/**
 * Probe once and register only the optional tools that are not already
 * provided by another extension. Existing tools are never overwritten and
 * never claimed as owned (their visibility and hooks stay untouched).
 */
export function probeAndRegisterOptionalTools(
  pi: ExtensionAPI,
  runtime: SessionRuntime,
  factories: OptionalToolFactories,
): void {
  if (runtime.toolsProbed) return;
  runtime.toolsProbed = true;

  const tools = pi.getAllTools();
  const handoff = tools.find((tool) => tool.name === "orchestrator_handoff");
  runtime.extensionSourcePath = handoff?.sourceInfo?.path ?? null;

  const existing = new Set<string>(tools.map((tool) => tool.name));
  const candidates: readonly { readonly name: string; readonly factory: () => ToolDefinition }[] = [
    { name: "git_inspect", factory: factories.gitInspect },
    { name: "todo_write", factory: factories.todoWrite },
    { name: "ask_user_question", factory: factories.askUserQuestion },
  ];

  for (const candidate of candidates) {
    if (existing.has(candidate.name)) continue;
    pi.registerTool(candidate.factory());
    runtime.ownedTools.add(candidate.name);
  }

  // P1-5: `orchestrator_handoff` may have been filtered out by the CLI, so
  // derive the extension path from any tool we actually registered instead.
  if (runtime.extensionSourcePath === null) {
    const registered = pi.getAllTools();
    for (const name of runtime.ownedTools) {
      const path = registered.find((tool) => tool.name === name)?.sourceInfo?.path;
      if (path !== undefined && path !== "") {
        runtime.extensionSourcePath = path;
        break;
      }
    }
  }
}
