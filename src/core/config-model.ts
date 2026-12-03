/**
 * Pure configuration model: workspace key normalization, global/workspace
 * field-level merge with per-field provenance, routing validation and scope
 * patching with empty-override cleanup.
 *
 * Zero Pi / TUI / Node runtime dependencies (architecture §8 Layer 1).
 * Only local, pure modules are imported; no module-level mutable state.
 */

import { DEFAULT_ORCHESTRATOR_CONFIG, DEFAULT_ROUTE_CONFIG, isEffortValue } from "./schema.ts";
import { EXECUTOR_STEP_CAP, MAX_REVIEW_ROUNDS, TOOL_FAIL_THRESHOLD } from "./types.ts";
import type { OrchestratorConfigFile, RouteConfig, WorkspaceOverride } from "./types.ts";

// ---------------------------------------------------------------------------
// Virtual model identity (architecture §4.1)
// ---------------------------------------------------------------------------

export const VIRTUAL_PROVIDER = "orchestrator" as const;
export const VIRTUAL_MODEL_ID = "orchestrator" as const;

// ---------------------------------------------------------------------------
// Effective config shapes
// ---------------------------------------------------------------------------

/** Which layer supplied one effective leaf: the global file or the cwd override. */
export type ConfigFieldSource = "global" | "workspace";

export interface RouteFieldSources {
  readonly provider: ConfigFieldSource;
  readonly model: ConfigFieldSource;
  readonly effort: ConfigFieldSource;
}

/** Provenance map parallel to `EffectiveConfig` (for the Config Overlay). */
export interface ConfigFieldSources {
  readonly enabled: ConfigFieldSource;
  readonly workspaceScoped: ConfigFieldSource;
  readonly planner: RouteFieldSources;
  readonly executor: RouteFieldSources;
  readonly executorStepCap: ConfigFieldSource;
  readonly toolFailThreshold: ConfigFieldSource;
  readonly maxReviewRounds: ConfigFieldSource;
}

/**
 * Fully resolved config for one cwd. Values are plain (usable by the runtime);
 * `sources` annotates every leaf for display and dirty-diffing in WP-14.
 */
export interface EffectiveConfig {
  readonly enabled: boolean;
  readonly workspaceScoped: boolean;
  readonly planner: RouteConfig;
  readonly executor: RouteConfig;
  readonly executorStepCap: number;
  readonly toolFailThreshold: number;
  readonly maxReviewRounds: number;
  /** Normalized cwd this snapshot was resolved for. */
  readonly workspaceKey: string;
  readonly hasWorkspaceOverride: boolean;
  readonly sources: ConfigFieldSources;
}

// ---------------------------------------------------------------------------
// Path normalization / lookup (architecture §3.3 rule 1)
// ---------------------------------------------------------------------------

/**
 * Unify separators to `/` and strip trailing separators except for the root.
 * `/a/b/` and `/a\b` both become `/a/b`; `/` stays `/`; `""` stays `""`.
 */
export function normalizeWorkspaceKey(cwd: string): string {
  if (cwd === "") return "";
  const unified = cwd.replace(/\\/g, "/");
  const trimmed = unified.replace(/\/+$/, "");
  return trimmed === "" ? unified.slice(0, 1) : trimmed;
}

/** Exact key first, then tolerate a trailing-separator difference in a saved key. */
function findWorkspaceEntryKey(
  workspaces: Readonly<Record<string, WorkspaceOverride>>,
  cwd: string,
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(workspaces, cwd)) return cwd;
  const wanted = normalizeWorkspaceKey(cwd);
  return Object.keys(workspaces).find((key) => normalizeWorkspaceKey(key) === wanted);
}

// ---------------------------------------------------------------------------
// Field-level merge
// ---------------------------------------------------------------------------

interface MergedRoute {
  readonly route: RouteConfig;
  readonly sources: RouteFieldSources;
}

function mergeRoute(base: RouteConfig, override: Partial<RouteConfig> | undefined): MergedRoute {
  if (override === undefined) {
    return {
      route: { ...base },
      sources: { provider: "global", model: "global", effort: "global" },
    };
  }
  const provider = override.provider;
  const model = override.model;
  const effort = override.effort;
  return {
    route: {
      provider: provider === undefined ? base.provider : provider,
      model: model === undefined ? base.model : model,
      effort: effort === undefined ? base.effort : effort,
    },
    sources: {
      provider: provider === undefined ? "global" : "workspace",
      model: model === undefined ? "global" : "workspace",
      effort: effort === undefined ? "global" : "workspace",
    },
  };
}

/** `global ⊕ (workspaceScoped ? workspaces[cwd] : undefined)`, leaf by leaf. */
export function resolveEffectiveConfig(
  file: OrchestratorConfigFile,
  cwd: string,
): EffectiveConfig {
  const workspaceKey = normalizeWorkspaceKey(cwd);
  const overrideKey =
    file.workspaceScoped && cwd !== "" ? findWorkspaceEntryKey(file.workspaces, cwd) : undefined;
  const override = overrideKey === undefined ? undefined : file.workspaces[overrideKey];

  const planner = mergeRoute(file.planner, override?.planner);
  const executor = mergeRoute(file.executor, override?.executor);

  return {
    enabled: override?.enabled ?? file.enabled,
    workspaceScoped: file.workspaceScoped,
    planner: planner.route,
    executor: executor.route,
    executorStepCap: override?.executorStepCap ?? file.executorStepCap,
    toolFailThreshold: override?.toolFailThreshold ?? file.toolFailThreshold,
    maxReviewRounds: override?.maxReviewRounds ?? file.maxReviewRounds,
    workspaceKey,
    hasWorkspaceOverride: override !== undefined,
    sources: {
      enabled: override?.enabled !== undefined ? "workspace" : "global",
      workspaceScoped: "global",
      planner: planner.sources,
      executor: executor.sources,
      executorStepCap: override?.executorStepCap !== undefined ? "workspace" : "global",
      toolFailThreshold: override?.toolFailThreshold !== undefined ? "workspace" : "global",
      maxReviewRounds: override?.maxReviewRounds !== undefined ? "workspace" : "global",
    },
  };
}

/** Planner and Executor must differ as a full `provider + model + effort` triple. */
export function sameRouteConfig(a: RouteConfig, b: RouteConfig): boolean {
  return a.provider === b.provider && a.model === b.model && a.effort === b.effort;
}

// ---------------------------------------------------------------------------
// Validation (architecture §3.3 rule 2, §9.2 item 1)
// ---------------------------------------------------------------------------

export interface ConfigValidationError {
  /** Dotted field name, e.g. `planner.provider` or `executorStepCap`. */
  readonly field: string;
  readonly message: string;
}

export interface ConfigValidationResult {
  readonly valid: boolean;
  readonly errors: readonly ConfigValidationError[];
}

const ROLES = ["planner", "executor"] as const;
const ROUTE_FIELDS = ["provider", "model", "effort"] as const;

function routeHasAnyValue(route: RouteConfig): boolean {
  return ROUTE_FIELDS.some((field) => route[field] !== "");
}

function pushRangeError(
  errors: ConfigValidationError[],
  field: string,
  value: number,
  boundary: { readonly min: number; readonly max: number },
): void {
  if (!Number.isInteger(value) || value < boundary.min || value > boundary.max) {
    errors.push({
      field,
      message: `${field} must be an integer between ${boundary.min} and ${boundary.max}.`,
    });
  }
}

/** Full pre-save / pre-activation check on one effective snapshot. */
export function validateEffectiveConfig(effective: EffectiveConfig): ConfigValidationResult {
  const errors: ConfigValidationError[] = [];
  const needsRoutes = effective.enabled || ROLES.some((role) => routeHasAnyValue(effective[role]));

  if (needsRoutes) {
    for (const role of ROLES) {
      const route = effective[role];
      if (route.provider === VIRTUAL_PROVIDER) {
        errors.push({
          field: `${role}.provider`,
          message: `${role}: the virtual '${VIRTUAL_PROVIDER}' provider cannot be used as a route.`,
        });
      } else if (route.provider === "") {
        errors.push({ field: `${role}.provider`, message: `${role}: provider is required.` });
      }
      if (route.model === "") {
        errors.push({ field: `${role}.model`, message: `${role}: model is required.` });
      }
      if (!isEffortValue(route.effort)) {
        errors.push({
          field: `${role}.effort`,
          message: `${role}: effort must be empty or one of the seven thinking levels.`,
        });
      }
    }

    const planner = effective.planner;
    const executor = effective.executor;
    const bothReady =
      planner.provider !== "" &&
      planner.model !== "" &&
      executor.provider !== "" &&
      executor.model !== "" &&
      planner.provider !== VIRTUAL_PROVIDER &&
      executor.provider !== VIRTUAL_PROVIDER;
    if (bothReady && sameRouteConfig(planner, executor)) {
      errors.push({
        field: "planner/executor",
        message: "Planner and Executor must use different provider/model/effort routes.",
      });
    }
  }

  pushRangeError(errors, "executorStepCap", effective.executorStepCap, EXECUTOR_STEP_CAP);
  pushRangeError(errors, "toolFailThreshold", effective.toolFailThreshold, TOOL_FAIL_THRESHOLD);
  pushRangeError(errors, "maxReviewRounds", effective.maxReviewRounds, MAX_REVIEW_ROUNDS);

  return { valid: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Scope patching (architecture §3.3 rule 1: prune inherited / empty leaves)
// ---------------------------------------------------------------------------

export type ConfigScope = "global" | "workspace";

/** `null` means "delete this leaf / revert to global"; `undefined` means untouched. */
export interface RoutePatch {
  readonly provider?: string | null;
  readonly model?: string | null;
  readonly effort?: string | null;
}

export interface ConfigPatch {
  readonly enabled?: boolean | null;
  readonly workspaceScoped?: boolean | null;
  readonly planner?: RoutePatch | null;
  readonly executor?: RoutePatch | null;
  readonly executorStepCap?: number | null;
  readonly toolFailThreshold?: number | null;
  readonly maxReviewRounds?: number | null;
}

interface MutableRouteOverride {
  provider?: string;
  model?: string;
  effort?: string;
}

interface MutableOverride {
  enabled?: boolean;
  planner?: MutableRouteOverride;
  executor?: MutableRouteOverride;
  executorStepCap?: number;
  toolFailThreshold?: number;
  maxReviewRounds?: number;
}

const NUMBER_PATCH_KEYS = ["executorStepCap", "toolFailThreshold", "maxReviewRounds"] as const;

function mutableOverrideOf(override: WorkspaceOverride | undefined): MutableOverride {
  const out: MutableOverride = {};
  if (override === undefined) return out;
  if (override.enabled !== undefined) out.enabled = override.enabled;
  for (const role of ROLES) {
    const source = override[role];
    if (source === undefined) continue;
    const route: MutableRouteOverride = {};
    for (const field of ROUTE_FIELDS) {
      if (source[field] !== undefined) route[field] = source[field];
    }
    if (Object.keys(route).length > 0) out[role] = route;
  }
  for (const key of NUMBER_PATCH_KEYS) {
    if (override[key] !== undefined) out[key] = override[key];
  }
  return out;
}

function applyRoutePatch(route: MutableRouteOverride, patch: RoutePatch | null | undefined): void {
  if (patch === null) {
    for (const field of ROUTE_FIELDS) delete route[field];
    return;
  }
  if (patch === undefined) return;
  for (const field of ROUTE_FIELDS) {
    const value = patch[field];
    if (value === undefined) continue;
    if (value === null) delete route[field];
    else route[field] = value;
  }
}

/** Drop every leaf equal to the global layer; return undefined when nothing is left. */
function pruneOverride(
  override: MutableOverride,
  global: OrchestratorConfigFile,
): MutableOverride | undefined {
  const out: MutableOverride = {};
  if (override.enabled !== undefined && override.enabled !== global.enabled) {
    out.enabled = override.enabled;
  }
  for (const role of ROLES) {
    const source = override[role];
    if (source === undefined) continue;
    const route: MutableRouteOverride = {};
    for (const field of ROUTE_FIELDS) {
      const value = source[field];
      if (value !== undefined && value !== global[role][field]) route[field] = value;
    }
    if (Object.keys(route).length > 0) out[role] = route;
  }
  for (const key of NUMBER_PATCH_KEYS) {
    const value = override[key];
    if (value !== undefined && value !== global[key]) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function globalRouteWithPatch(base: RouteConfig, patch: RoutePatch | null | undefined): RouteConfig {
  const out: MutableRouteOverride = { ...base };
  applyRoutePatch(out, patch);
  return {
    provider: out.provider ?? DEFAULT_ROUTE_CONFIG.provider,
    model: out.model ?? DEFAULT_ROUTE_CONFIG.model,
    effort: out.effort ?? DEFAULT_ROUTE_CONFIG.effort,
  };
}

function globalNumberWithPatch(base: number, patch: number | null | undefined, fallback: number): number {
  if (patch === undefined) return base;
  if (patch === null) return fallback;
  return patch;
}

/**
 * Apply a scope edit to a config file without mutating the input.
 *
 * Global edits may prune workspaces whose overrides have become redundant;
 * workspace edits prune the edited override and delete its key when empty.
 */
export function applyScopePatch(
  file: OrchestratorConfigFile,
  scope: ConfigScope,
  cwd: string,
  patch: ConfigPatch,
): OrchestratorConfigFile {
  if (scope === "global" || normalizeWorkspaceKey(cwd) === "") {
    const workspaces: Record<string, WorkspaceOverride> = {};
    const nextGlobal: OrchestratorConfigFile = {
      version: file.version,
      enabled: patch.enabled === null ? DEFAULT_ORCHESTRATOR_CONFIG.enabled : patch.enabled ?? file.enabled,
      workspaceScoped:
        patch.workspaceScoped === null
          ? DEFAULT_ORCHESTRATOR_CONFIG.workspaceScoped
          : patch.workspaceScoped ?? file.workspaceScoped,
      planner: globalRouteWithPatch(file.planner, patch.planner),
      executor: globalRouteWithPatch(file.executor, patch.executor),
      executorStepCap: globalNumberWithPatch(
        file.executorStepCap,
        patch.executorStepCap,
        EXECUTOR_STEP_CAP.default,
      ),
      toolFailThreshold: globalNumberWithPatch(
        file.toolFailThreshold,
        patch.toolFailThreshold,
        TOOL_FAIL_THRESHOLD.default,
      ),
      maxReviewRounds: globalNumberWithPatch(
        file.maxReviewRounds,
        patch.maxReviewRounds,
        MAX_REVIEW_ROUNDS.default,
      ),
      workspaces,
    };
    for (const [key, override] of Object.entries(file.workspaces)) {
      const kept = pruneOverride(mutableOverrideOf(override), nextGlobal);
      if (kept !== undefined) workspaces[key] = kept;
    }
    return nextGlobal;
  }

  const workspaces: Record<string, WorkspaceOverride> = { ...file.workspaces };
  const existingKey = findWorkspaceEntryKey(workspaces, cwd);
  const key = normalizeWorkspaceKey(cwd);
  const edited = mutableOverrideOf(workspaces[existingKey ?? key]);
  // P2-6: always write under the normalized key and remove a legacy key such
  // as `/proj/` so the same override cannot exist twice.
  if (existingKey !== undefined && existingKey !== key) delete workspaces[existingKey];
  if (patch.enabled !== undefined) {
    if (patch.enabled === null) delete edited.enabled;
    else edited.enabled = patch.enabled;
  }
  for (const role of ROLES) {
    const rolePatch = patch[role];
    if (rolePatch === undefined) continue;
    if (rolePatch === null) {
      delete edited[role];
      continue;
    }
    const route: MutableRouteOverride = { ...edited[role] };
    applyRoutePatch(route, rolePatch);
    if (Object.keys(route).length > 0) edited[role] = route;
    else delete edited[role];
  }
  for (const field of NUMBER_PATCH_KEYS) {
    const value = patch[field];
    if (value === undefined) continue;
    if (value === null) delete edited[field];
    else edited[field] = value;
  }

  const kept = pruneOverride(edited, file);
  if (kept === undefined) delete workspaces[key];
  else workspaces[key] = kept;
  return { ...file, workspaces };
}
