/**
 * `orchestrator/orchestrator` virtual model registration and routing (WP-08a).
 *
 * Verified public API surface of `@earendil-works/pi-coding-agent@1.5.2`:
 *   - `ExtensionAPI.registerVirtualModel(definition)` (`types.d.ts:1447`):
 *     every call replaces the provider/id entry and triggers a full async
 *     `refresh()` in `model-runtime.js:703-723`. Re-register only when the
 *     computed `{ contextWindow, maxTokens }` actually changes (P1-5).
 *   - `ExtensionVirtualModel.route(request, ctx)` (`types.d.ts:1454-1457`)
 *     receives the extension context; state-bearing routes append a
 *     `pi.virtual-model-state` entry, so this router always returns
 *     `state: undefined` (single source of truth = `orchestrator:role`).
 *   - `ModelRegistry.find/getAvailable/hasConfiguredAuth` (`model-registry.d.ts:28-32`).
 *     A virtual-only provider is marked configured (`model-runtime.js:714-719`),
 *     so `pi.setModel(virtualModel)` returns `true` without fake credentials.
 *   - `ExtensionAPI.setModel(model): Promise<boolean>` (`types.d.ts:1343`) returns
 *     `false` when the provider has no configured auth.
 *
 * All state lives on `SessionRuntime` / the Pi extension closure: no module-level
 * mutable state (architecture §2.3).
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  ModelRoute,
  ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { EffectiveConfig } from "../core/config-model.ts";
import {
  comboValuesOf,
  sameRouteConfig,
  usableComboNames,
  validateEffectiveConfig,
  VIRTUAL_MODEL_ID,
  VIRTUAL_PROVIDER,
} from "../core/config-model.ts";
import { THINKING_LEVELS } from "../core/types.ts";
import type { OrchestratorRole, RouteConfig } from "../core/types.ts";
import type { SessionCapacity, SessionRuntime } from "./session-runtime.ts";

// ---------------------------------------------------------------------------
// Constants and public contracts
// ---------------------------------------------------------------------------

/** `pi-ai` API id of virtual catalog entries (host `virtual-models.d.ts:16`). */
const VIRTUAL_MODEL_API = "pi-virtual";
const HANDOFF_TOOL = "orchestrator_handoff";

/** Explicitly declare all 7 levels: the host default is only `["off"]`. */
export const ALL_THINKING_LEVELS = THINKING_LEVELS;

/** Structural view of `ModelRegistry` used by this module (mockable in tests). */
export interface VirtualModelRegistryLike {
  find(provider: string, modelId: string): Model<Api> | undefined;
  getAvailable(): readonly Model<Api>[];
  hasConfiguredAuth(model: Model<Api>): boolean;
}

export interface ActivationPreconditionsResult {
  readonly ok: boolean;
  /** Actionable English message; defined only when `ok === false`. */
  readonly error: string | undefined;
  /** Effective config resolved for `ctx.cwd`; always available. */
  readonly config: EffectiveConfig;
}

// ---------------------------------------------------------------------------
// Total readers (partial / hostile mock shapes never throw)
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function read(record: Record<string, unknown>, key: string): unknown {
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

function readString(value: unknown, key: string): string {
  const record = asRecord(value);
  if (record === null) return "";
  const raw = read(record, key);
  return typeof raw === "string" ? raw : "";
}

function readNumber(value: unknown, key: string): number {
  const record = asRecord(value);
  if (record === null) return 0;
  const raw = read(record, key);
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function readActiveTools(pi: ExtensionAPI): readonly string[] {
  try {
    const tools = pi.getActiveTools();
    return Array.isArray(tools) ? tools : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Model identity / resolution
// ---------------------------------------------------------------------------

/** True for any virtual catalog entry of this provider (default or named combo). */
export function isVirtualModel(model: unknown): boolean {
  const record = asRecord(model);
  if (record === null) return false;
  if (read(record, "api") === VIRTUAL_MODEL_API && read(record, "provider") === VIRTUAL_PROVIDER) return true;
  if (read(record, "provider") !== VIRTUAL_PROVIDER) return false;
  const id = read(record, "id");
  if (id === VIRTUAL_MODEL_ID) return true;
  return typeof id === "string" && id.startsWith(`${VIRTUAL_MODEL_ID}-`) && id.length > VIRTUAL_MODEL_ID.length + 1;
}

function resolvePhysical(
  registry: VirtualModelRegistryLike,
  route: RouteConfig,
): Model<Api> | undefined {
  if (route.provider === "" || route.model === "" || route.provider === VIRTUAL_PROVIDER) {
    return undefined;
  }
  let physical: Model<Api> | undefined;
  try {
    physical = registry.find(route.provider, route.model);
  } catch {
    return undefined;
  }
  return physical === undefined || isVirtualModel(physical) ? undefined : physical;
}

function routeLabel(route: RouteConfig): string {
  const base = `${route.provider}/${route.model}`;
  return route.effort === "" ? base : `${base} (${route.effort})`;
}

/** Min positive value across both physical routes; `0` when neither is known. */
function computeCapacity(registry: VirtualModelRegistryLike, cfg: EffectiveConfig): SessionCapacity {
  const contextWindows: number[] = [];
  const maxTokens: number[] = [];
  for (const role of ["planner", "executor"] as const) {
    const physical = resolvePhysical(registry, cfg[role]);
    if (physical === undefined) continue;
    const contextWindow = readNumber(physical, "contextWindow");
    const maxTokensValue = readNumber(physical, "maxTokens");
    if (contextWindow > 0) contextWindows.push(contextWindow);
    if (maxTokensValue > 0) maxTokens.push(maxTokensValue);
  }
  return {
    contextWindow: contextWindows.length === 0 ? 0 : Math.min(...contextWindows),
    maxTokens: maxTokens.length === 0 ? 0 : Math.min(...maxTokens),
  };
}

function sameCapacity(a: SessionCapacity | null, b: SessionCapacity): boolean {
  return (
    a !== null && a.contextWindow === b.contextWindow && a.maxTokens === b.maxTokens
  );
}

// ---------------------------------------------------------------------------
// Registration / capacity sync (P1-5: change-gated re-registration)
// ---------------------------------------------------------------------------

function virtualDefinition(
  runtime: SessionRuntime,
  capacity: SessionCapacity,
  modelId: string = VIRTUAL_MODEL_ID,
) {
  return {
    provider: VIRTUAL_PROVIDER,
    id: modelId,
    name: modelId === VIRTUAL_MODEL_ID ? "Orchestrator" : `Orchestrator · ${modelId.slice(VIRTUAL_MODEL_ID.length + 1)}`,
    thinkingLevels: [...ALL_THINKING_LEVELS],
    input: ["text", "image"] as ("text" | "image")[],
    contextWindow: capacity.contextWindow,
    maxTokens: capacity.maxTokens,
    route: (request: ModelRouteRequest, ctx: ExtensionContext): ModelRoute =>
      route(request, ctx, runtime),
  };
}

/** Structural slice of the host API this module registers against. */
export interface VirtualModelRegistrar {
  registerVirtualModel<TState = unknown>(model: unknown): void;
  unregisterVirtualModel?(provider: string, id: string): void;
}

/** Load-time synchronous registration so `/resume` restores the selection. */
export function registerInitialVirtualModel(pi: ExtensionAPI, runtime: SessionRuntime): void {
  const capacity: SessionCapacity = runtime.lastVirtualCapacity ?? {
    contextWindow: 0,
    maxTokens: 0,
  };
  runtime.lastVirtualCapacity = capacity;
  pi.registerVirtualModel<unknown>(virtualDefinition(runtime, capacity));
}

/**
 * Recompute from the effective config and re-register only when the metadata
 * really changed. Never call this inside `route()` — every call triggers a
 * full host `refresh()`.
 *
 * Named combos are diff-registered: each usable `combos[name]` gains an
 * `orchestrator-<name>` virtual model (pi 1.8.0 keeps virtual models in a
 * per-provider Map keyed by id), and a combo removed from the config is
 * unregistered through the 1.8.0 `unregisterVirtualModel` API.
 */
export function syncVirtualModelCapacity(
  pi: ExtensionAPI,
  runtime: SessionRuntime,
  ctx: ExtensionContext,
): boolean {
  const cfg = runtime.getEffectiveConfig(ctx.cwd);
  const next = computeCapacity(ctx.modelRegistry as VirtualModelRegistryLike, cfg);

  const registrar = pi as unknown as VirtualModelRegistrar;
  const wanted = new Set(usableComboNames(cfg).map((name) => `${VIRTUAL_MODEL_ID}-${name}`));
  const previous = runtime.registeredComboIds;
  const stale = [...previous].filter((id) => !wanted.has(id));
  const fresh = [...wanted].filter((id) => !previous.has(id));
  const capacityChanged = !sameCapacity(runtime.lastVirtualCapacity, next);

  if (stale.length === 0 && fresh.length === 0 && !capacityChanged) return false;

  runtime.lastVirtualCapacity = next;
  // B5 (oldfox): a fresh combo alone must not re-register the DEFAULT virtual
  // model — each registration triggers a full host `refresh()`, so N new
  // combos would otherwise cost N+1 refreshes. Only a real capacity change
  // re-registers the default model.
  if (capacityChanged) {
    pi.registerVirtualModel<unknown>(virtualDefinition(runtime, next));
  }
  // A1 (oldfox): a stale combo that is CURRENTLY routed (`ctx.model`) must
  // stay registered — unregistering it would make the very next host request
  // throw ("Unknown model"), ending the whole run with an error. Keep such
  // ids in `registeredComboIds` (via `retained`) so the next sync retries.
  // B6: the same retention applies when the host lacks
  // `unregisterVirtualModel` (pi < 1.8.0) or the call throws — a removed id
  // must never leave `registeredComboIds` while its model is still live.
  const activeId =
    isVirtualModel(ctx.model) && typeof (ctx.model as { id?: unknown }).id === "string"
      ? ((ctx.model as { id: string }).id as string)
      : null;
  const retained = new Set<string>();
  for (const id of stale) {
    if (id === activeId) {
      retained.add(id);
      continue;
    }
    try {
      if (registrar.unregisterVirtualModel === undefined) {
        retained.add(id);
        continue;
      }
      registrar.unregisterVirtualModel(VIRTUAL_PROVIDER, id);
    } catch {
      // Unknown id is harmless (the route can no longer resolve it), but the
      // id must stay registered for the host: keep it for the next sync.
      retained.add(id);
    }
  }
  for (const id of fresh) {
    // `fresh` already carries full ids (`orchestrator-<name>`).
    pi.registerVirtualModel<unknown>(virtualDefinition(runtime, next, id));
  }
  runtime.registeredComboIds = new Set([...wanted, ...retained]);
  return true;
}

// ---------------------------------------------------------------------------
// Activation preconditions (P1-5: hard tool / config / credentials checks)
// ---------------------------------------------------------------------------

/**
 * Full pre-activation check. Callers must not write an `activate` role entry
 * unless `ok === true`; `error` is an actionable English message for `notify`.
 */
export function validateActivationPreconditions(
  pi: ExtensionAPI,
  runtime: SessionRuntime,
  ctx: ExtensionContext,
): ActivationPreconditionsResult {
  const config = runtime.getEffectiveConfig(ctx.cwd);
  const fail = (error: string): ActivationPreconditionsResult => ({ ok: false, error, config });

  if (!config.enabled) {
    return fail("Orchestrator is disabled in configuration. Run /orchestrator config.");
  }

  const validation = validateEffectiveConfig(config);
  if (!validation.valid) {
    return fail(
      `Orchestrator configuration is invalid: ${validation.errors.map((item) => item.message).join(" ")} Run /orchestrator config.`,
    );
  }
  if (sameRouteConfig(config.planner, config.executor)) {
    return fail("Planner and Executor must use different routes. Run /orchestrator config.");
  }

  const registry = ctx.modelRegistry as VirtualModelRegistryLike;
  for (const role of ["planner", "executor"] as const) {
    const route = config[role];
    if (route.provider === "" || route.model === "" || route.provider === VIRTUAL_PROVIDER) {
      return fail(`Orchestrator ${role} model is not configured. Run /orchestrator config.`);
    }
    const physical = resolvePhysical(registry, route);
    if (physical === undefined) {
      return fail(
        `Orchestrator ${role} model "${routeLabel(route)}" was not found in the model catalog. Run /orchestrator config.`,
      );
    }
    let configured = false;
    try {
      configured = registry.hasConfiguredAuth(physical);
    } catch {
      configured = false;
    }
    if (!configured) {
      return fail(
        `No credentials configured for "${route.provider}" (${role} model). Run /login ${route.provider} or update /orchestrator config.`,
      );
    }
  }

  // R5: --tools / --exclude-tools / --no-tools can filter the handoff tool even
  // though it is registered at load time. Activation is impossible without it.
  if (!readActiveTools(pi).includes(HANDOFF_TOOL)) {
    return fail(
      `Orchestrator requires the '${HANDOFF_TOOL}' tool, but it is not active. ` +
        "Remove any --tools / --exclude-tools / --no-tools filter that excludes it and reload.",
    );
  }

  return { ok: true, error: undefined, config };
}

/** Preconditions for activating one named combo (routes + credentials). */
export function validateComboActivationPreconditions(
  pi: ExtensionAPI,
  runtime: SessionRuntime,
  ctx: ExtensionContext,
  comboName: string,
): ActivationPreconditionsResult {
  const config = runtime.getEffectiveConfig(ctx.cwd);
  const fail = (error: string): ActivationPreconditionsResult => ({ ok: false, error, config });

  if (!config.enabled) {
    return fail("Orchestrator is disabled in configuration. Run /orchestrator config.");
  }
  const combo = config.combos[comboName];
  if (combo === undefined) {
    const names = usableComboNames(config);
    return fail(
      names.length === 0
        ? `Unknown combination "${comboName}". No usable combinations are configured; run /orchestrator config.`
        : `Unknown combination "${comboName}". Available: ${names.join(", ")}.`,
    );
  }

  const registry = ctx.modelRegistry as VirtualModelRegistryLike;
  for (const role of ["planner", "executor"] as const) {
    const route = combo[role];
    if (route.provider === "" || route.model === "" || route.provider === VIRTUAL_PROVIDER) {
      return fail(`Orchestrator ${role} model is not configured. Run /orchestrator config.`);
    }
    const physical = resolvePhysical(registry, route);
    if (physical === undefined) {
      return fail(
        `Orchestrator ${role} model "${routeLabel(route)}" was not found in the model catalog. Run /orchestrator config.`,
      );
    }
    let configured = false;
    try {
      configured = registry.hasConfiguredAuth(physical);
    } catch {
      configured = false;
    }
    if (!configured) {
      return fail(
        `No credentials configured for "${route.provider}" (${role} model). Run /login ${route.provider} or update /orchestrator config.`,
      );
    }
  }
  return { ok: true, error: undefined, config };
}

// ---------------------------------------------------------------------------
// Model switching (P2-5: try/finally internalModelSwitch + boolean result)
// ---------------------------------------------------------------------------

/** Switch into the virtual model; remember the physical model for later `off`. */
export async function switchToVirtualModel(
  pi: ExtensionAPI,
  runtime: SessionRuntime,
  ctx: ExtensionContext,
  modelId: string = VIRTUAL_MODEL_ID,
): Promise<boolean> {
  const current = ctx.model;
  if (current !== undefined && !isVirtualModel(current)) {
    runtime.previousModel = {
      provider: readString(current, "provider"),
      model: readString(current, "id"),
      effort: "",
    };
  }

  let virtual: Model<Api> | undefined;
  try {
    virtual = ctx.modelRegistry.find(VIRTUAL_PROVIDER, modelId);
  } catch {
    virtual = undefined;
  }
  if (virtual === undefined) {
    ctx.ui.notify("Orchestrator virtual model is not registered. Run /reload.", "warning");
    return false;
  }

  try {
    runtime.internalModelSwitch = true;
    const switched = await pi.setModel(virtual);
    if (!switched) {
      ctx.ui.notify("Could not switch to the Orchestrator virtual model.", "warning");
    }
    return switched;
  } finally {
    runtime.internalModelSwitch = false;
  }
}

/**
 * Leave the virtual model. Fallback order: `previousModel` -> Planner physical
 * model -> first non-virtual available model. All failures produce one warning
 * asking the user to pick a model manually with `/model`.
 */
export async function switchToPhysicalFallback(
  pi: ExtensionAPI,
  runtime: SessionRuntime,
  ctx: ExtensionContext,
): Promise<boolean> {
  const config = runtime.getEffectiveConfig(ctx.cwd);
  const registry = ctx.modelRegistry as VirtualModelRegistryLike;
  const candidates: Model<Api>[] = [];
  const seen = new Set<string>();

  const push = (model: Model<Api> | undefined): void => {
    if (model === undefined || isVirtualModel(model)) return;
    const key = `${readString(model, "provider")}/${readString(model, "id")}`;
    if (key === "/" || seen.has(key)) return;
    seen.add(key);
    candidates.push(model);
  };

  const previous = runtime.previousModel;
  if (previous !== null && previous.provider !== "" && previous.model !== "") {
    try {
      push(registry.find(previous.provider, previous.model));
    } catch {
      // Fall through to the next candidate.
    }
  }
  push(resolvePhysical(registry, config.planner));

  try {
    for (const model of registry.getAvailable()) push(model);
  } catch {
    // Available-model lookup is best effort; earlier candidates still stand.
  }

  try {
    runtime.internalModelSwitch = true;
    for (const model of candidates) {
      let configured = true;
      try {
        configured = registry.hasConfiguredAuth(model);
      } catch {
        configured = false;
      }
      if (!configured) continue;
      if (await pi.setModel(model)) return true;
    }
  } finally {
    runtime.internalModelSwitch = false;
  }

  ctx.ui.notify(
    "Orchestrator could not restore a physical model. Select one manually with /model.",
    "warning",
  );
  return false;
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

/**
 * Host `route` callback (bound to one runtime by `registerInitialVirtualModel`).
 * The branch dirty draft is reconciled first so a boundary role change made in
 * this same turn is visible before the target role is chosen.
 */
export function route(
  request: ModelRouteRequest,
  ctx: ExtensionContext,
  runtime: SessionRuntime,
): ModelRoute {
  runtime.reconcilePendingBoundary(ctx.sessionManager.getBranch());

  const state = runtime.getState();
  const targetRole: OrchestratorRole =
    request.reason === "direct" || state.role !== "executor" ? "planner" : "executor";

  // Hot re-read: config changes take effect on the next request without reload.
  const config = runtime.getEffectiveConfig(ctx.cwd);
  // The selected virtual model names the combination: `orchestrator` reads
  // the workspace-folded top-level routes, `orchestrator-<name>` reads
  // `combos[name]` while sharing the global switch and thresholds.
  const comboRoutes = comboValuesOf(config, request.model?.id ?? VIRTUAL_MODEL_ID);
  if (comboRoutes === undefined) {
    throw new Error(
      `Orchestrator combination "${request.model?.id ?? VIRTUAL_MODEL_ID}" is not configured. Run /orchestrator config.`,
    );
  }
  const routeConfig = comboRoutes[targetRole];
  if (
    routeConfig.provider === "" ||
    routeConfig.model === "" ||
    routeConfig.provider === VIRTUAL_PROVIDER
  ) {
    throw new Error(`Orchestrator ${targetRole} model is not configured. Run /orchestrator config.`);
  }

  const physical = resolvePhysical(ctx.modelRegistry as VirtualModelRegistryLike, routeConfig);
  if (physical === undefined) {
    throw new Error(
      `Orchestrator ${targetRole} model "${routeLabel(routeConfig)}" was not found in the model catalog. Run /orchestrator config.`,
    );
  }
  if (!ctx.modelRegistry.hasConfiguredAuth(physical)) {
    throw new Error(
      `No credentials configured for "${routeConfig.provider}" (${targetRole} model). Run /login ${routeConfig.provider} or update /orchestrator config.`,
    );
  }

  const thinkingLevel =
    routeConfig.effort === ""
      ? request.thinkingLevel
      : (routeConfig.effort as ModelRoute["thinkingLevel"]);
  return { model: physical, thinkingLevel, state: undefined };
}
