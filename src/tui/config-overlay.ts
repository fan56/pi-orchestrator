/**
 * Global + Workspace configuration overlay for `/orchestrator config` (WP-14).
 *
 * All draft/validation/diff logic is exposed as pure functions so it can be
 * unit-tested without a terminal. The interactive component keeps every bit
 * of its state inside the `ctx.ui.custom()` factory closure (zero module-level
 * mutable state, architecture §2.3), reads models only through the public
 * `ctx.modelRegistry` facade and persists only through the revision-fenced
 * `ConfigStore.save()` (ADR-0001).
 *
 * TUI iron rule (architecture §6): every plain string is clipped with
 * `truncateToWidth` (via `clipAndColor`) BEFORE semantic ANSI is applied.
 * All copy is English (Batch 1).
 */

import { decodeKittyPrintable, fuzzyFilter, Key, matchesKey } from "@earendil-works/pi-tui";
import type { Component, Focusable } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  applyScopePatch,
  normalizeWorkspaceKey,
  resolveEffectiveConfig,
  sameRouteConfig,
  VIRTUAL_PROVIDER,
} from "../core/config-model.ts";
import type { ConfigPatch, RoutePatch } from "../core/config-model.ts";
import { isEffortValue } from "../core/schema.ts";
import {
  DECISION_LOG_RETENTION_DAYS,
  DECISION_REVIEW_THRESHOLD,
  DECISION_TIMEOUT_MS,
  EFFORT_VALUES,
  EXECUTOR_STEP_CAP,
  MAX_REVIEW_ROUNDS,
  THINKING_LEVELS,
  TOOL_FAIL_THRESHOLD,
} from "../core/types.ts";
import type { ComboConfig, OrchestratorConfigFile, RouteConfig } from "../core/types.ts";
import type {
  ConfigLoadResult,
  ConfigRevision,
  ConfigSaveResult,
} from "../infra/config-store.ts";
import { clipAndColor } from "./text.ts";
import type { SemanticStyle, TuiStyleTheme } from "./theme.ts";
import {
  bold,
  completionStyle,
  dimStyle,
  errorStyle,
  fg,
  selectedStyle,
  separatorStyle,
  secondaryStyle,
  textStyle,
  warningStyle,
} from "./theme.ts";

// ---------------------------------------------------------------------------
// Pure draft contracts
// ---------------------------------------------------------------------------

/** Which layer supplied an effective leaf. `default` = built-in default. */
export type ConfigFieldSource = "global" | "workspace" | "default";
export type ConfigDraftScope = "global" | "workspace";

export interface DraftRoute {
  readonly provider: string;
  readonly model: string;
  readonly effort: string;
}

export interface RouteDraftSources {
  readonly provider: ConfigFieldSource;
  readonly model: ConfigFieldSource;
  readonly effort: ConfigFieldSource;
}

export interface DraftValues {
  readonly enabled: boolean;
  /** Global switch that allows `workspaces[cwd]` overrides to apply. */
  readonly workspaceScoped: boolean;
  readonly planner: DraftRoute;
  readonly executor: DraftRoute;
  readonly executorStepCap: number;
  readonly toolFailThreshold: number;
  readonly maxReviewRounds: number;
  /** '' = not set (ask once before the first handoff); "none" = agent decides. */
  readonly askStyle: string;
  /** Extra planner tools appended to the built-in list; [] = none. */
  readonly plannerExtraTools: readonly string[];
  /** Dock quota chip master switch (global-only). */
  readonly quotaEnabled: boolean;
  /** ADR-0005: mute native assistant bodies while orchestration is active (global-only). */
  readonly muteIntermediateText: boolean;
  /** Decision layer master switch; off = zero outbound classify calls. */
  readonly decisionEnabled: boolean;
  readonly decisionClassify: boolean;
  readonly decisionReview: boolean;
  readonly decisionGoal: boolean;
  /** '' = default backend (typesafe). */
  readonly decisionBackend: string;
  /** '' = the backend's own default model. */
  readonly decisionModel: string;
  readonly decisionTimeoutMs: number;
  readonly decisionReviewMode: string;
  readonly decisionReviewThreshold: number;
  readonly decisionLogRetentionDays: number;
}

export interface DraftSources {
  readonly enabled: ConfigFieldSource;
  readonly workspaceScoped: ConfigFieldSource;
  readonly planner: RouteDraftSources;
  readonly executor: RouteDraftSources;
  readonly executorStepCap: ConfigFieldSource;
  readonly toolFailThreshold: ConfigFieldSource;
  readonly maxReviewRounds: ConfigFieldSource;
  readonly askStyle: ConfigFieldSource;
  readonly plannerExtraTools: ConfigFieldSource;
  /** The 0.2.0 keys are global-layer only; source is always global/default. */
  readonly quotaEnabled: ConfigFieldSource;
  readonly muteIntermediateText: ConfigFieldSource;
  readonly decisionEnabled: ConfigFieldSource;
  readonly decisionClassify: ConfigFieldSource;
  readonly decisionReview: ConfigFieldSource;
  readonly decisionGoal: ConfigFieldSource;
  readonly decisionBackend: ConfigFieldSource;
  readonly decisionModel: ConfigFieldSource;
  readonly decisionTimeoutMs: ConfigFieldSource;
  readonly decisionReviewMode: ConfigFieldSource;
  readonly decisionReviewThreshold: ConfigFieldSource;
  readonly decisionLogRetentionDays: ConfigFieldSource;
}

/**
 * An editable snapshot. `baseline` is the accepted snapshot at build time
 * (used to find minimal diffs); `inherited` is the global layer (the revert
 * target for a workspace leaf); `sources` annotates every leaf for display.
 * `combos` is the global-layer named-combination map (global-only).
 */
export interface ConfigDraft {
  readonly scope: ConfigDraftScope;
  /** Normalized cwd of the workspace this draft was built for. */
  readonly workspaceKey: string;
  readonly values: DraftValues;
  readonly baseline: DraftValues;
  readonly inherited: DraftValues;
  readonly sources: DraftSources;
  /** Named combos from the global layer, edited through the combos subpage. */
  readonly combos: Readonly<Record<string, ComboConfig>>;
}

/** The global-layer combos dict (empty when the file carries none). */
function combosOf(file: OrchestratorConfigFile): Record<string, ComboConfig> {
  const out: Record<string, ComboConfig> = {};
  if (file.combos === undefined) return out;
  for (const [name, combo] of Object.entries(file.combos)) {
    out[name] = { planner: { ...combo.planner }, executor: { ...combo.executor } };
  }
  return out;
}

const ROLES = ["planner", "executor"] as const;
type Role = (typeof ROLES)[number];
const ROUTE_FIELDS = ["provider", "model", "effort"] as const;
type RouteField = (typeof ROUTE_FIELDS)[number];

const DEFAULT_VALUES: DraftValues = {
  enabled: true,
  workspaceScoped: true,
  planner: { provider: "", model: "", effort: "" },
  executor: { provider: "", model: "", effort: "" },
  executorStepCap: EXECUTOR_STEP_CAP.default,
  toolFailThreshold: TOOL_FAIL_THRESHOLD.default,
  maxReviewRounds: MAX_REVIEW_ROUNDS.default,
  askStyle: "",
  plannerExtraTools: [],
  quotaEnabled: false,
  muteIntermediateText: true,
  decisionEnabled: false,
  decisionClassify: false,
  decisionReview: false,
  decisionGoal: false,
  decisionBackend: "",
  decisionModel: "",
  decisionTimeoutMs: DECISION_TIMEOUT_MS.default,
  decisionReviewMode: "hint",
  decisionReviewThreshold: DECISION_REVIEW_THRESHOLD.default,
  decisionLogRetentionDays: DECISION_LOG_RETENTION_DAYS.default,
};

/** Cycle values for the two decision enum pickers. */
const BACKEND_CHOICES = ["", "typesafe", "opencode-go"] as const;
const MODEL_CHOICES = ["", "jev-latest", "jev-1.14", "gemini-decision-1"] as const;
const REVIEW_MODE_CHOICES = ["hint", "gate"] as const;

type DecisionBoolKey =
  | "quotaEnabled"
  | "muteIntermediateText"
  | "decisionEnabled"
  | "decisionClassify"
  | "decisionReview"
  | "decisionGoal";

type DecisionEnumKey = "decisionBackend" | "decisionModel" | "decisionReviewMode";

type DecisionNumberKey = "decisionTimeoutMs" | "decisionReviewThreshold" | "decisionLogRetentionDays";

const DECISION_BOOL_KEYS: readonly DecisionBoolKey[] = [
  "quotaEnabled",
  "muteIntermediateText",
  "decisionEnabled",
  "decisionClassify",
  "decisionReview",
  "decisionGoal",
];

const DECISION_NUMBER_BOUNDS: Readonly<Record<DecisionNumberKey, { readonly min: number; readonly max: number }>> = {
  decisionTimeoutMs: { min: DECISION_TIMEOUT_MS.min, max: DECISION_TIMEOUT_MS.max },
  decisionReviewThreshold: { min: DECISION_REVIEW_THRESHOLD.min, max: DECISION_REVIEW_THRESHOLD.max },
  decisionLogRetentionDays: { min: DECISION_LOG_RETENTION_DAYS.min, max: DECISION_LOG_RETENTION_DAYS.max },
};

type MutableRouteSources = {
  provider: ConfigFieldSource;
  model: ConfigFieldSource;
  effort: ConfigFieldSource;
};

function mutableRouteSources(): MutableRouteSources {
  return { provider: "default", model: "default", effort: "default" };
}

const NUMBER_KEYS = ["executorStepCap", "toolFailThreshold", "maxReviewRounds"] as const;

function routeOf(route: RouteConfig): DraftRoute {
  return { provider: route.provider, model: route.model, effort: route.effort };
}

function valuesOf(config: {
  enabled: boolean;
  workspaceScoped: boolean;
  planner: RouteConfig;
  executor: RouteConfig;
  executorStepCap: number;
  toolFailThreshold: number;
  maxReviewRounds: number;
  askStyle: string;
  plannerExtraTools: readonly string[];
  quotaEnabled: boolean;
  muteIntermediateText: boolean;
  decisionEnabled: boolean;
  decisionClassify: boolean;
  decisionReview: boolean;
  decisionGoal: boolean;
  decisionBackend: string;
  decisionModel: string;
  decisionTimeoutMs: number;
  decisionReviewMode: string;
  decisionReviewThreshold: number;
  decisionLogRetentionDays: number;
}): DraftValues {
  return {
    enabled: config.enabled,
    workspaceScoped: config.workspaceScoped,
    planner: routeOf(config.planner),
    executor: routeOf(config.executor),
    executorStepCap: config.executorStepCap,
    toolFailThreshold: config.toolFailThreshold,
    maxReviewRounds: config.maxReviewRounds,
    askStyle: config.askStyle,
    plannerExtraTools: config.plannerExtraTools,
    quotaEnabled: config.quotaEnabled,
    muteIntermediateText: config.muteIntermediateText,
    decisionEnabled: config.decisionEnabled,
    decisionClassify: config.decisionClassify,
    decisionReview: config.decisionReview,
    decisionGoal: config.decisionGoal,
    decisionBackend: config.decisionBackend,
    decisionModel: config.decisionModel,
    decisionTimeoutMs: config.decisionTimeoutMs,
    decisionReviewMode: config.decisionReviewMode,
    decisionReviewThreshold: config.decisionReviewThreshold,
    decisionLogRetentionDays: config.decisionLogRetentionDays,
  };
}

/** Read the 0.2.0 global-layer leaves from a file into a values fragment. */
function decisionValuesOf(file: OrchestratorConfigFile): Pick<
  DraftValues,
  | "quotaEnabled"
  | "muteIntermediateText"
  | "decisionEnabled"
  | "decisionClassify"
  | "decisionReview"
  | "decisionGoal"
  | "decisionBackend"
  | "decisionModel"
  | "decisionTimeoutMs"
  | "decisionReviewMode"
  | "decisionReviewThreshold"
  | "decisionLogRetentionDays"
> {
  return {
    quotaEnabled: file.quotaEnabled === true,
    muteIntermediateText: file.muteIntermediateText !== false,
    decisionEnabled: file.decisionEnabled === true,
    decisionClassify: file.decisionClassify === true,
    decisionReview: file.decisionReview === true,
    decisionGoal: file.decisionGoal === true,
    decisionBackend: file.decisionBackend ?? "",
    decisionModel: file.decisionModel ?? "",
    decisionTimeoutMs: file.decisionTimeoutMs ?? DECISION_TIMEOUT_MS.default,
    decisionReviewMode: file.decisionReviewMode ?? "hint",
    decisionReviewThreshold: file.decisionReviewThreshold ?? DECISION_REVIEW_THRESHOLD.default,
    decisionLogRetentionDays: file.decisionLogRetentionDays ?? DECISION_LOG_RETENTION_DAYS.default,
  };
}

function sourceOf(globalValue: unknown, overrideValue: unknown, defaultValue: unknown): ConfigFieldSource {
  if (overrideValue !== undefined) return "workspace";
  return globalValue === defaultValue ? "default" : "global";
}

/**
 * `sourceOf` for the askStyle leaf: a workspace key whose value is empty or
 * whitespace-only behaves as unconfigured (same trim semantics as
 * `styleFromAskStyle` / `resolveEffectiveConfig`), so it must not be labelled
 * as a workspace override.
 */
function askStyleSource(globalValue: unknown, overrideValue: unknown, defaultValue: unknown): ConfigFieldSource {
  if (typeof overrideValue === "string" && overrideValue.trim() !== "") return "workspace";
  return globalValue === defaultValue ? "default" : "global";
}

/** Element-wise string-list equality (reference-independent, `[]` == `[]`). */
function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** `sourceOf` for a string-list leaf: identity compare cannot see `[]` == `[]`. */
function stringListSource(
  globalValue: readonly string[] | undefined,
  overrideValue: readonly string[] | undefined,
): ConfigFieldSource {
  if (overrideValue !== undefined) return "workspace";
  return sameStringList(globalValue ?? [], DEFAULT_VALUES.plannerExtraTools) ? "default" : "global";
}

/** Sources of the 0.2.0 global-only leaves (never workspace-overridden). */
function decisionSourcesOf(file: OrchestratorConfigFile): Pick<
  DraftSources,
  | "quotaEnabled"
  | "muteIntermediateText"
  | "decisionEnabled"
  | "decisionClassify"
  | "decisionReview"
  | "decisionGoal"
  | "decisionBackend"
  | "decisionModel"
  | "decisionTimeoutMs"
  | "decisionReviewMode"
  | "decisionReviewThreshold"
  | "decisionLogRetentionDays"
> {
  const values = decisionValuesOf(file);
  return {
    quotaEnabled: sourceOf(values.quotaEnabled, undefined, DEFAULT_VALUES.quotaEnabled),
    muteIntermediateText: sourceOf(
      values.muteIntermediateText,
      undefined,
      DEFAULT_VALUES.muteIntermediateText,
    ),
    decisionEnabled: sourceOf(values.decisionEnabled, undefined, DEFAULT_VALUES.decisionEnabled),
    decisionClassify: sourceOf(values.decisionClassify, undefined, DEFAULT_VALUES.decisionClassify),
    decisionReview: sourceOf(values.decisionReview, undefined, DEFAULT_VALUES.decisionReview),
    decisionGoal: sourceOf(values.decisionGoal, undefined, DEFAULT_VALUES.decisionGoal),
    decisionBackend: sourceOf(values.decisionBackend, undefined, DEFAULT_VALUES.decisionBackend),
    decisionModel: sourceOf(values.decisionModel, undefined, DEFAULT_VALUES.decisionModel),
    decisionTimeoutMs: sourceOf(values.decisionTimeoutMs, undefined, DEFAULT_VALUES.decisionTimeoutMs),
    decisionReviewMode: sourceOf(values.decisionReviewMode, undefined, DEFAULT_VALUES.decisionReviewMode),
    decisionReviewThreshold: sourceOf(
      values.decisionReviewThreshold,
      undefined,
      DEFAULT_VALUES.decisionReviewThreshold,
    ),
    decisionLogRetentionDays: sourceOf(
      values.decisionLogRetentionDays,
      undefined,
      DEFAULT_VALUES.decisionLogRetentionDays,
    ),
  };
}

/** All leaves come from the global file; no workspace override is consulted. */
function globalSources(file: OrchestratorConfigFile): DraftSources {
  const plannerSources: MutableRouteSources = mutableRouteSources();
  const executorSources: MutableRouteSources = mutableRouteSources();
  for (const role of ROLES) {
    const target = role === "planner" ? plannerSources : executorSources;
    for (const field of ROUTE_FIELDS) {
      target[field] = sourceOf(file[role][field], undefined, DEFAULT_VALUES[role][field]);
    }
  }
  return {
    enabled: sourceOf(file.enabled, undefined, DEFAULT_VALUES.enabled),
    workspaceScoped: sourceOf(file.workspaceScoped, undefined, DEFAULT_VALUES.workspaceScoped),
    planner: plannerSources,
    executor: executorSources,
    executorStepCap: sourceOf(file.executorStepCap, undefined, DEFAULT_VALUES.executorStepCap),
    toolFailThreshold: sourceOf(file.toolFailThreshold, undefined, DEFAULT_VALUES.toolFailThreshold),
    maxReviewRounds: sourceOf(file.maxReviewRounds, undefined, DEFAULT_VALUES.maxReviewRounds),
    askStyle: sourceOf(file.askStyle ?? "", undefined, DEFAULT_VALUES.askStyle),
    plannerExtraTools: stringListSource(file.plannerExtraTools, undefined),
    ...decisionSourcesOf(file),
  };
}

/** Workspace sources: an overridden leaf wins; otherwise global vs. default. */
function workspaceSources(
  file: OrchestratorConfigFile,
  cwd: string,
): DraftSources {
  const effective = resolveEffectiveConfig(file, cwd);
  // Disk keys may carry a trailing separator; resolveEffectiveConfig uses a
  // normalized lookup (findWorkspaceEntryKey), so mirror that here instead of
  // indexing with the normalized key directly.
  const override = effective.hasWorkspaceOverride
    ? Object.entries(file.workspaces).find(
        ([key]) => normalizeWorkspaceKey(key) === effective.workspaceKey,
      )?.[1]
    : undefined;
  const plannerSources: MutableRouteSources = mutableRouteSources();
  const executorSources: MutableRouteSources = mutableRouteSources();
  for (const role of ROLES) {
    const target = role === "planner" ? plannerSources : executorSources;
    for (const field of ROUTE_FIELDS) {
      target[field] = sourceOf(
        file[role][field],
        override?.[role]?.[field],
        DEFAULT_VALUES[role][field],
      );
    }
  }
  return {
    enabled: sourceOf(file.enabled, override?.enabled, DEFAULT_VALUES.enabled),
    workspaceScoped: sourceOf(file.workspaceScoped, undefined, DEFAULT_VALUES.workspaceScoped),
    planner: plannerSources,
    executor: executorSources,
    executorStepCap: sourceOf(
      file.executorStepCap,
      override?.executorStepCap,
      DEFAULT_VALUES.executorStepCap,
    ),
    toolFailThreshold: sourceOf(
      file.toolFailThreshold,
      override?.toolFailThreshold,
      DEFAULT_VALUES.toolFailThreshold,
    ),
    maxReviewRounds: sourceOf(
      file.maxReviewRounds,
      override?.maxReviewRounds,
      DEFAULT_VALUES.maxReviewRounds,
    ),
    askStyle: askStyleSource(file.askStyle ?? "", override?.askStyle, DEFAULT_VALUES.askStyle),
    plannerExtraTools: stringListSource(file.plannerExtraTools, override?.plannerExtraTools),
    // The 0.2.0 keys are global-only: workspace scope still shows the
    // global layer's values/sources.
    ...decisionSourcesOf(file),
  };
}

/**
 * Build an editable draft for one scope. Workspace drafts start from the
 * `global ⊕ workspaces[cwd]` effective snapshot; global drafts start from the
 * global layer only.
 */
export function buildConfigDraft(
  file: OrchestratorConfigFile,
  scope: ConfigDraftScope,
  cwd: string,
): ConfigDraft {
  const workspaceKey = normalizeWorkspaceKey(cwd);
  // `inherited` is the GLOBAL layer only (the revert target for a workspace
  // leaf): resolving with an empty cwd skips every workspace override while
  // still returning the full EffectiveConfig shape `valuesOf` accepts.
  const inherited = valuesOf(resolveEffectiveConfig(file, ""));
  if (scope === "global") {
    const values = inherited;
    return {
      scope,
      workspaceKey,
      values,
      baseline: values,
      inherited,
      sources: globalSources(file),
      combos: combosOf(file),
    };
  }
  const values = valuesOf(resolveEffectiveConfig(file, cwd));
  return {
    scope,
    workspaceKey,
    values,
    baseline: values,
    inherited,
    sources: workspaceSources(file, cwd),
    combos: combosOf(file),
  };
}

/** True when the current values differ from the accepted snapshot. */
export function isDraftDirty(draft: ConfigDraft): boolean {
  return JSON.stringify(draft.values) !== JSON.stringify(draft.baseline);
}

function routeHasAnyValue(route: DraftRoute): boolean {
  return ROUTE_FIELDS.some(field => route[field] !== "");
}

function pushRangeError(
  errors: string[],
  prefix: string,
  field: string,
  value: number,
  bounds: { readonly min: number; readonly max: number },
): void {
  if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
    errors.push(`${prefix}: ${field} must be an integer between ${bounds.min} and ${bounds.max}.`);
  }
}

/**
 * Full pre-save validation of one draft. Returns English error strings; `[]`
 * means the draft is safe to persist.
 */
export function validateDraft(draft: ConfigDraft, scope: ConfigDraftScope): string[] {
  const errors: string[] = [];
  const prefix = scope === "global" ? "Global" : "Workspace";
  const { planner, executor, enabled } = draft.values;
  const needsRoutes =
    enabled || routeHasAnyValue(planner) || routeHasAnyValue(executor);

  if (needsRoutes) {
    for (const role of ROLES) {
      const route = draft.values[role];
      if (route.provider === VIRTUAL_PROVIDER) {
        errors.push(
          `${prefix}: ${role}: the virtual '${VIRTUAL_PROVIDER}' provider cannot be used as a route.`,
        );
      } else if (route.provider === "") {
        errors.push(`${prefix}: ${role}: provider is required.`);
      }
      if (route.model === "") {
        errors.push(`${prefix}: ${role}: model is required.`);
      }
      if (!isEffortValue(route.effort)) {
        errors.push(`${prefix}: ${role}: effort must be empty or one of the seven thinking levels.`);
      }
    }
    if (errors.length === 0 && sameRouteConfig(planner, executor)) {
      errors.push(`${prefix}: Planner and Executor must use different provider/model/effort routes.`);
    }
  }

  pushRangeError(errors, prefix, "executorStepCap", draft.values.executorStepCap, EXECUTOR_STEP_CAP);
  pushRangeError(errors, prefix, "toolFailThreshold", draft.values.toolFailThreshold, TOOL_FAIL_THRESHOLD);
  pushRangeError(errors, prefix, "maxReviewRounds", draft.values.maxReviewRounds, MAX_REVIEW_ROUNDS);

  // Decision-layer numerics: timeout and retention are integers; the gate
  // threshold is a 0–1 decimal (checked separately — pushRangeError only
  // handles integers).
  pushRangeError(
    errors,
    prefix,
    "decisionTimeoutMs",
    draft.values.decisionTimeoutMs,
    { min: DECISION_TIMEOUT_MS.min, max: DECISION_TIMEOUT_MS.max },
  );
  pushRangeError(
    errors,
    prefix,
    "decisionLogRetentionDays",
    draft.values.decisionLogRetentionDays,
    { min: DECISION_LOG_RETENTION_DAYS.min, max: DECISION_LOG_RETENTION_DAYS.max },
  );
  const threshold = draft.values.decisionReviewThreshold;
  if (
    !Number.isFinite(threshold) ||
    threshold < DECISION_REVIEW_THRESHOLD.min ||
    threshold > DECISION_REVIEW_THRESHOLD.max
  ) {
    errors.push(
      `${prefix}: decisionReviewThreshold must be a number between ${DECISION_REVIEW_THRESHOLD.min} and ${DECISION_REVIEW_THRESHOLD.max}.`,
    );
  }

  // Combos (global-only): both routes complete, no virtual self-reference,
  // and the two routes differ. Names were validated at input time; this is
  // the save-time backstop.
  for (const [name, combo] of Object.entries(draft.combos)) {
    if (name === "orchestrator" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/.test(name)) {
      errors.push(`combos.${name}: name must be 1-32 letters, digits or hyphens; "orchestrator" is reserved.`);
      continue;
    }
    for (const role of ROLES) {
      const route = combo[role];
      if (route.provider === VIRTUAL_PROVIDER) {
        errors.push(`combos.${name}.${role}: the virtual '${VIRTUAL_PROVIDER}' provider cannot be used as a route.`);
      } else if (route.provider === "") {
        errors.push(`combos.${name}.${role}: provider is required.`);
      }
      if (route.model === "") {
        errors.push(`combos.${name}.${role}: model is required.`);
      }
      if (!isEffortValue(route.effort)) {
        errors.push(`combos.${name}.${role}: effort must be empty or one of the seven thinking levels.`);
      }
    }
    if (
      combo.planner.provider !== "" &&
      combo.planner.model !== "" &&
      combo.executor.provider !== "" &&
      combo.executor.model !== "" &&
      sameRouteConfig(combo.planner, combo.executor)
    ) {
      errors.push(`combos.${name}: Planner and Executor must use different provider/model/effort routes.`);
    }
  }
  return errors;
}

interface MutablePatch {
  enabled?: boolean | null;
  workspaceScoped?: boolean | null;
  planner?: RoutePatch;
  executor?: RoutePatch;
  executorStepCap?: number | null;
  toolFailThreshold?: number | null;
  maxReviewRounds?: number | null;
  askStyle?: string | null;
  plannerExtraTools?: readonly string[] | null;
  quotaEnabled?: boolean | null;
  muteIntermediateText?: boolean | null;
  decisionEnabled?: boolean | null;
  decisionClassify?: boolean | null;
  decisionReview?: boolean | null;
  decisionGoal?: boolean | null;
  decisionBackend?: string | null;
  decisionModel?: string | null;
  decisionTimeoutMs?: number | null;
  decisionReviewMode?: string | null;
  decisionReviewThreshold?: number | null;
  decisionLogRetentionDays?: number | null;
}

/** The 0.2.0 global-only leaves, keyed for the minimal-diff loop. */
const DECISION_DIFF_KEYS = [
  "quotaEnabled",
  "muteIntermediateText",
  "decisionEnabled",
  "decisionClassify",
  "decisionReview",
  "decisionGoal",
  "decisionBackend",
  "decisionModel",
  "decisionTimeoutMs",
  "decisionReviewMode",
  "decisionReviewThreshold",
  "decisionLogRetentionDays",
] as const;

/**
 * Minimal diff from `draft.baseline` to `draft.values`. Unchanged leaves are
 * omitted; a leaf reverted to its inheritance target is emitted as `null` so
 * `applyScopePatch` clears the workspace override (or restores a global
 * default) without writing a redundant concrete value.
 */
export function draftToPatch(draft: ConfigDraft, scope: ConfigDraftScope): ConfigPatch {
  const patch: MutablePatch = {};
  const clearTarget = scope === "global" ? DEFAULT_VALUES : draft.inherited;
  const values = draft.values;
  const baseline = draft.baseline;

  if (values.enabled !== baseline.enabled) {
    patch.enabled = values.enabled === clearTarget.enabled ? null : values.enabled;
  }
  if (values.workspaceScoped !== baseline.workspaceScoped) {
    patch.workspaceScoped =
      values.workspaceScoped === clearTarget.workspaceScoped ? null : values.workspaceScoped;
  }
  for (const role of ROLES) {
    const routePatch: { provider?: string | null; model?: string | null; effort?: string | null } = {};
    for (const field of ROUTE_FIELDS) {
      const value = values[role][field];
      if (value === baseline[role][field]) continue;
      routePatch[field] = value === clearTarget[role][field] ? null : value;
    }
    if (Object.keys(routePatch).length > 0) patch[role] = routePatch;
  }
  for (const field of NUMBER_KEYS) {
    const value = values[field];
    if (value !== baseline[field]) {
      patch[field] = value === clearTarget[field] ? null : value;
    }
  }
  if (values.askStyle !== baseline.askStyle) {
    // An empty / whitespace-only value means "unconfigured": clearing the
    // workspace field must emit `null` (revert to the inheritance target),
    // never a redundant explicit `""` override.
    const cleared = values.askStyle.trim() === "";
    patch.askStyle =
      cleared || values.askStyle === clearTarget.askStyle ? null : values.askStyle;
  }
  if (!sameStringList(values.plannerExtraTools, baseline.plannerExtraTools)) {
    patch.plannerExtraTools = sameStringList(values.plannerExtraTools, clearTarget.plannerExtraTools)
      ? null
      : [...values.plannerExtraTools];
  }
  for (const field of DECISION_DIFF_KEYS) {
    const value = values[field];
    if (value === baseline[field]) continue;
    // Global-only: the revert target is always the built-in default.
    patch[field] = value === DEFAULT_VALUES[field] ? null : (value as never);
  }
  return patch;
}

// ---------------------------------------------------------------------------
// Searchable model / effort choices (pure)
// ---------------------------------------------------------------------------

/** The structural slice of a catalog model the picker needs. */
export interface ModelChoiceInput {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
  readonly api: string;
  readonly reasoning: boolean;
}

export interface ModelChoice {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
  readonly reasoning: boolean;
}

/** `""` is the "inherit the virtual model level" sentinel. */
export const EFFORT_CHOICES: readonly { readonly value: string; readonly label: string }[] =
  EFFORT_VALUES.map(value => ({
    value,
    label: value === "" ? "default (inherit)" : value,
  }));

/**
 * Physical models only, fuzzy-filtered by `provider/id` and display name.
 * The virtual self-recursion provider and every `pi-virtual` catalog entry
 * are excluded (architecture §6.5).
 */
export function listModelChoices(
  models: readonly ModelChoiceInput[],
  query = "",
): readonly ModelChoice[] {
  const physical: ModelChoice[] = [];
  for (const model of models) {
    if (model.provider === VIRTUAL_PROVIDER || model.api === "pi-virtual") continue;
    physical.push({
      provider: model.provider,
      id: model.id,
      name: model.name,
      reasoning: model.reasoning,
    });
  }
  return fuzzyFilter([...physical], query, choice => `${choice.provider}/${choice.id} ${choice.name}`);
}

function modelChoiceInputOf(model: {
  provider: string;
  id: string;
  name: string;
  api: string;
  reasoning: boolean;
}): ModelChoiceInput {
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    api: model.api,
    reasoning: model.reasoning,
  };
}

// ---------------------------------------------------------------------------
// Narrow host interfaces (only public API is used)
// ---------------------------------------------------------------------------

export type ConfigOverlayStore = Pick<ConfigStoreLike, "load" | "save">;

interface ConfigStoreLike {
  load(): ConfigLoadResult;
  save(next: OrchestratorConfigFile, expectedRevision: ConfigRevision | null): ConfigSaveResult;
}

export interface ConfigOverlayRuntime {
  readonly configStore: ConfigOverlayStore;
}

export type ConfigOverlayContext = Pick<ExtensionContext, "ui" | "cwd" | "modelRegistry">;

// ---------------------------------------------------------------------------
// Layout helpers
// ---------------------------------------------------------------------------

const titleStyle: SemanticStyle = (theme, text) => bold(theme, fg(theme, "accent", text));

const ROW_LABELS: readonly string[] = [
  "Edit Scope",
  "Planner Model",
  "Executor Model",
  "Executor Step Cap",
  "Tool Fail Threshold",
  "Max Review Rounds",
  "Enabled",
  "Workspace Overrides",
  "Combinations",
  "Quota Chip",
  "Mute Intermediates",
  "Decision Layer",
  "→ Classify",
  "→ Review",
  "→ Goal",
  "Decision Backend",
  "Decision Model",
  "Timeout ms",
  "Review Mode",
  "Gate Threshold",
  "Log Retention d",
  "Ask Style",
  "Planner Extra Tools",
];

/** Row indexes of the global-only rows (ROW_LABELS offsets). */
const ROW_COMBOS = 8;
const ROW_QUOTA = 9;
const ROW_MUTE = 10;
const ROW_DECISION = 11;
const ROW_CLASSIFY = 12;
const ROW_REVIEW_SITE = 13;
const ROW_GOAL = 14;
const ROW_BACKEND = 15;
const ROW_DECISION_MODEL = 16;
const ROW_TIMEOUT = 17;
const ROW_REVIEW_MODE = 18;
const ROW_THRESHOLD = 19;
const ROW_RETENTION = 20;
/** WP-06 leaf rows (both scopes editable; workspace rows inherit global). */
const ROW_ASK_STYLE = 21;
const ROW_PLANNER_EXTRA_TOOLS = 22;

/** Editable text rows: askStyle is free text; plannerExtraTools is CSV. */
type TextRowKey = "askStyle" | "plannerExtraTools";

/** The three numeric decision rows with their bounds (left/right keys). */
const DECISION_NUMBER_ROWS: Readonly<Record<number, { readonly key: "decisionTimeoutMs" | "decisionReviewThreshold" | "decisionLogRetentionDays"; readonly min: number; readonly max: number; readonly step: number }>> = {
  [ROW_TIMEOUT]: { key: "decisionTimeoutMs", min: DECISION_TIMEOUT_MS.min, max: DECISION_TIMEOUT_MS.max, step: 250 },
  [ROW_THRESHOLD]: { key: "decisionReviewThreshold", min: DECISION_REVIEW_THRESHOLD.min, max: DECISION_REVIEW_THRESHOLD.max, step: 0.05 },
  [ROW_RETENTION]: { key: "decisionLogRetentionDays", min: DECISION_LOG_RETENTION_DAYS.min, max: DECISION_LOG_RETENTION_DAYS.max, step: 1 },
};

/** Boolean rows toggled with space/enter. */
const DECISION_TOGGLE_ROWS: Readonly<Record<number, "quotaEnabled" | "muteIntermediateText" | "decisionEnabled" | "decisionClassify" | "decisionReview" | "decisionGoal">> = {
  [ROW_QUOTA]: "quotaEnabled",
  [ROW_MUTE]: "muteIntermediateText",
  [ROW_DECISION]: "decisionEnabled",
  [ROW_CLASSIFY]: "decisionClassify",
  [ROW_REVIEW_SITE]: "decisionReview",
  [ROW_GOAL]: "decisionGoal",
};

/** Enum rows cycled with enter (and left/right). */
const DECISION_ENUM_ROWS: Readonly<Record<number, { readonly key: "decisionBackend" | "decisionModel" | "decisionReviewMode"; readonly choices: readonly string[] }>> = {
  [ROW_BACKEND]: { key: "decisionBackend", choices: BACKEND_CHOICES },
  [ROW_DECISION_MODEL]: { key: "decisionModel", choices: MODEL_CHOICES },
  [ROW_REVIEW_MODE]: { key: "decisionReviewMode", choices: REVIEW_MODE_CHOICES },
};

/** Value column of the "Executor Step Cap" row: legal range plus the unlimited hint. */
export const EXECUTOR_STEP_CAP_VALUE_HINT = `${EXECUTOR_STEP_CAP.min}-${EXECUTOR_STEP_CAP.max}, 0 = unlimited`;

const NUMERIC_BOUNDS: Readonly<Record<number, { readonly min: number; readonly max: number; readonly step: number }>> = {
  3: { min: EXECUTOR_STEP_CAP.min, max: EXECUTOR_STEP_CAP.max, step: 1 },
  4: { min: TOOL_FAIL_THRESHOLD.min, max: TOOL_FAIL_THRESHOLD.max, step: 1 },
  5: { min: MAX_REVIEW_ROUNDS.min, max: MAX_REVIEW_ROUNDS.max, step: 1 },
  ...DECISION_NUMBER_ROWS,
};

function finiteWidth(width: number): number {
  return Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
}

function shortCwd(cwd: string): string {
  const normalized = normalizeWorkspaceKey(cwd);
  if (normalized === "" || normalized === "/") return normalized;
  const parts = normalized.split("/").filter(part => part !== "");
  return parts.length === 0 ? normalized : parts.slice(-2).join("/");
}

function scopeLabel(scope: ConfigDraftScope, workspaceKey: string): string {
  return scope === "global" ? "Global" : `Workspace: ${shortCwd(workspaceKey)}`;
}

function formatRoute(route: DraftRoute): string {
  if (route.provider === "" || route.model === "") return "not configured";
  return `${route.provider}/${route.model}${route.effort === "" ? "" : ` (${route.effort})`}`;
}

function isPrintable(data: string): boolean {
  if (data === "") return false;
  for (const ch of data) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return false;
  }
  return true;
}

/**
 * Kitty keyboard protocol (CSI-u) sends ordinary characters as escape
 * sequences (e.g. `\x1b[97u`). pi-tui's public `decodeKittyPrintable` handles
 * those; plain keypresses fall back to the local printable check.
 */
function printableKey(data: string): string | undefined {
  const decoded = decodeKittyPrintable(data);
  if (decoded !== undefined && decoded !== "") return decoded;
  return isPrintable(data) ? data : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

type OverlayMode = "list" | "model" | "effort" | "combos" | "combo-name" | "text-edit";
type StatusKind = "info" | "error" | "warning" | "success";

interface Status {
  readonly text: string;
  readonly kind: StatusKind;
}

// ---------------------------------------------------------------------------
// Interactive component (state lives entirely in this closure)
// ---------------------------------------------------------------------------

function createConfigComponent(
  store: ConfigOverlayStore,
  allModels: readonly ModelChoiceInput[],
  theme: TuiStyleTheme,
  initialCwd: string,
  done: () => void,
  onSaved: (() => void | Promise<void>) | undefined,
  notifyWarning: (warning: string) => void,
  terminalRows: () => number,
): Component & Focusable {
  // Optimistic-lock baseline: the file snapshot and revision observed when the
  // overlay opens. A later disk change must surface as a conflict, not be
  // silently overwritten by a fresh read at save time.
  const initial = store.load();
  if (initial.warning) notifyWarning(initial.warning);
  let baseFile = initial.config;
  let baseRevision = initial.revision;
  let draft = buildConfigDraft(baseFile, "global", initialCwd);
  let cursor = 0;
  let mode: OverlayMode = "list";
  let modelQuery = "";
  let modelCursor = 0;
  let editingRole: Role = "planner";
  let effortCursor = 0;
  /** Combos subpage: selected row in the combos list (names + actions). */
  let comboCursor = 0;
  /** Combos subpage: which combo is being edited ('' = none selected). */
  let editingCombo: string = "";
  /** Combo route being edited inside a named combo (planner|executor). */
  let editingComboRole: Role = "planner";
  /** Combo-name input mode buffer ('' = not in name input). */
  let comboNameBuffer: string | undefined;
  /** Text-row editor: which row is being edited and its working buffer. */
  let textEdit: { readonly key: TextRowKey; buffer: string } | undefined;
  /** Model pending an Effort decision; the live route stays untouched until commit. */
  let pendingChoice: { readonly provider: string; readonly model: string } | undefined;
  let confirmDiscardEsc = false;
  let conflictPending = false;
  let saving = false;
  let status: Status | undefined;
  let viewRevision = 0;
  let cacheKey = "";
  let cachedLines: string[] = [];

  const bump = (): void => {
    viewRevision += 1;
  };

  const setStatus = (text: string, kind: StatusKind = "info"): void => {
    status = text === "" ? undefined : { text, kind };
    confirmDiscardEsc = false;
    bump();
  };

  const filteredModels = (): readonly ModelChoice[] => listModelChoices(allModels, modelQuery);

  const cursorPath = (): string =>
    `${mode}:${cursor}:${editingRole}:${modelCursor}:${effortCursor}:${modelQuery}`;

  const currentRoute = (): DraftRoute => {
    if (editingCombo !== "" && draft.combos[editingCombo] !== undefined) {
      return draft.combos[editingCombo]![editingComboRole];
    }
    return draft.values[editingRole];
  };

  const replaceRoute = (route: DraftRoute): void => {
    if (editingCombo !== "" && draft.combos[editingCombo] !== undefined) {
      setComboRoute(editingCombo, editingComboRole, route);
      return;
    }
    const values = draft.values;
    draft = {
      ...draft,
      values: {
        ...values,
        [editingRole]: route,
      },
    };
    bump();
  };

  const setNumber = (index: number, next: number): void => {
    const bounds = NUMERIC_BOUNDS[index];
    if (bounds === undefined) return;
    const clamped = clamp(next, bounds.min, bounds.max);
    const field = (["executorStepCap", "toolFailThreshold", "maxReviewRounds"] as const)[index - 3];
    if (field !== undefined) {
      if (clamped === draft.values[field]) return;
      draft = { ...draft, values: { ...draft.values, [field]: clamped } };
    } else {
      const decisionRow = DECISION_NUMBER_ROWS[index];
      if (decisionRow === undefined) return;
      // Keep the threshold on a clean 0.05 grid (2 decimals).
      const rounded = decisionRow.step < 1
        ? Math.round(clamped * 100) / 100
        : Math.round(clamped);
      if (rounded === draft.values[decisionRow.key]) return;
      draft = { ...draft, values: { ...draft.values, [decisionRow.key]: rounded } };
    }
    status = undefined;
    confirmDiscardEsc = false;
    bump();
  };

  const toggleDecision = (key: "quotaEnabled" | "muteIntermediateText" | "decisionEnabled" | "decisionClassify" | "decisionReview" | "decisionGoal"): void => {
    if (draft.scope !== "global") {
      setStatus("Decision and quota settings are Global-only. Press Tab to switch scope.", "warning");
      return;
    }
    draft = { ...draft, values: { ...draft.values, [key]: !draft.values[key] } };
    status = undefined;
    confirmDiscardEsc = false;
    bump();
  };

  const cycleDecisionEnum = (key: "decisionBackend" | "decisionModel" | "decisionReviewMode", choices: readonly string[], direction: 1 | -1): void => {
    if (draft.scope !== "global") {
      setStatus("Decision and quota settings are Global-only. Press Tab to switch scope.", "warning");
      return;
    }
    const current = draft.values[key];
    const index = choices.indexOf(current);
    const next = choices[(index < 0 ? 0 : index + direction + choices.length) % choices.length];
    if (next === current) return;
    draft = { ...draft, values: { ...draft.values, [key]: next } };
    status = undefined;
    confirmDiscardEsc = false;
    bump();
  };

  const toggleEnabled = (): void => {
    draft = { ...draft, values: { ...draft.values, enabled: !draft.values.enabled } };
    status = undefined;
    confirmDiscardEsc = false;
    bump();
  };

  const toggleWorkspaceScoped = (): void => {
    if (draft.scope !== "global") {
      setStatus("Workspace Overrides can only be changed in the Global scope.", "warning");
      return;
    }
    draft = {
      ...draft,
      values: { ...draft.values, workspaceScoped: !draft.values.workspaceScoped },
    };
    status = undefined;
    confirmDiscardEsc = false;
    bump();
  };

  const switchScope = (): void => {
    const nextScope: ConfigDraftScope = draft.scope === "global" ? "workspace" : "global";
    draft = buildConfigDraft(baseFile, nextScope, draft.workspaceKey);
    cursor = 0;
    mode = "list";
    modelQuery = "";
    modelCursor = 0;
    pendingChoice = undefined;
    textEdit = undefined;
    confirmDiscardEsc = false;
    conflictPending = false;
    setStatus(`Scope: ${scopeLabel(nextScope, draft.workspaceKey)}.`);
  };

  const backToList = (): void => {
    // A picker opened from the combos subpage returns there (editingCombo
    // stays set); only a plain list-initiated picker lands on the list.
    if (editingCombo !== "" && draft.combos[editingCombo] !== undefined) {
      mode = "combos";
      modelQuery = "";
      modelCursor = 0;
      pendingChoice = undefined;
      bump();
      return;
    }
    mode = "list";
    modelQuery = "";
    modelCursor = 0;
    pendingChoice = undefined;
    bump();
  };

  const openModelPicker = (role: Role): void => {
    editingRole = role;
    mode = "model";
    modelQuery = "";
    modelCursor = 0;
    pendingChoice = undefined;
    status = undefined;
    confirmDiscardEsc = false;
    bump();
  };

  const commitModel = (): void => {
    const choice = filteredModels()[modelCursor];
    if (choice === undefined) return;
    if (choice.reasoning) {
      // Do not clear the existing route/effort before the Effort picker is
      // settled: Esc must be able to restore exactly what was there before.
      const prevEffort = currentRoute().effort;
      pendingChoice = { provider: choice.provider, model: choice.id };
      const existing = EFFORT_CHOICES.findIndex(item => item.value === prevEffort);
      effortCursor = existing >= 0 ? existing : 0;
      mode = "effort";
    } else {
      // Non-reasoning models have no Effort step; commit the route immediately.
      replaceRoute({ provider: choice.provider, model: choice.id, effort: "" });
      backToList();
    }
    bump();
  };

  const commitEffort = (): void => {
    const choice = EFFORT_CHOICES[effortCursor];
    if (choice === undefined) {
      backToList();
      return;
    }
    const pending = pendingChoice ?? currentRoute();
    replaceRoute({ provider: pending.provider, model: pending.model, effort: choice.value });
    backToList();
  };

  // -- combos subpage -------------------------------------------------------

  const comboNames = (): string[] => Object.keys(draft.combos).sort((a, b) => a.localeCompare(b));

  /** Combos-list rows: names, then New / Delete actions. */
  const comboRowCount = (): number => comboNames().length + 2;

  const setComboRoute = (name: string, role: Role, route: DraftRoute): void => {
    const combo = draft.combos[name];
    if (combo === undefined) return;
    draft = {
      ...draft,
      combos: {
        ...draft.combos,
        [name]: { ...combo, [role]: route },
      },
    };
    status = undefined;
    confirmDiscardEsc = false;
    bump();
  };

  const addCombo = (name: string): void => {
    if (draft.combos[name] !== undefined) {
      setStatus(`Combination "${name}" already exists.`, "warning");
      return;
    }
    draft = {
      ...draft,
      combos: {
        ...draft.combos,
        [name]: {
          planner: { provider: "", model: "", effort: "" },
          executor: { provider: "", model: "", effort: "" },
        },
      },
    };
    editingCombo = name;
    status = { text: `Combination "${name}" added. Configure both routes, then save.`, kind: "success" };
    bump();
  };

  const deleteCombo = (name: string): void => {
    if (draft.combos[name] === undefined) return;
    const nextCombos = { ...draft.combos };
    delete nextCombos[name];
    draft = { ...draft, combos: nextCombos };
    if (editingCombo === name) editingCombo = "";
    comboCursor = clamp(comboCursor, 0, comboRowCount() - 1);
    setStatus(`Combination "${name}" removed (unsaved).`, "success");
    bump();
  };

  const COMBO_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;

  const handleCombosKey = (data: string): void => {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
      if (editingCombo !== "") {
        editingCombo = "";
        bump();
        return;
      }
      backToList();
      return;
    }
    if (matchesKey(data, Key.up)) {
      comboCursor = clamp(comboCursor - 1, 0, comboRowCount() - 1);
      bump();
      return;
    }
    if (matchesKey(data, Key.down)) {
      comboCursor = clamp(comboCursor + 1, 0, comboRowCount() - 1);
      bump();
      return;
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      const names = comboNames();
      if (comboCursor < names.length) {
        // Enter a combo: pick the role to edit first (planner row selected).
        editingCombo = names[comboCursor] ?? "";
        editingComboRole = "planner";
        bump();
        return;
      }
      if (comboCursor === names.length) {
        // New combination: open the name input.
        comboNameBuffer = "";
        mode = "combo-name";
        bump();
        return;
      }
      // Delete selected (last row): deletes the highlighted combo when one
      // is selected, otherwise a no-op hint.
      const target = names[names.length - 1];
      if (target !== undefined) deleteCombo(target);
      return;
    }
    if (editingCombo !== "") {
      if (matchesKey(data, Key.tab)) {
        editingComboRole = editingComboRole === "planner" ? "executor" : "planner";
        bump();
        return;
      }
      if (matchesKey(data, "m")) {
        openModelPicker(editingComboRole);
        return;
      }
    }
    if (matchesKey(data, "s")) {
      save();
    }
  };

  const handleComboNameKey = (data: string): void => {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
      comboNameBuffer = undefined;
      mode = "combos";
      bump();
      return;
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      const name = (comboNameBuffer ?? "").trim();
      if (name === "orchestrator") {
        setStatus('"orchestrator" is reserved for the default combination.', "error");
        bump();
        return;
      }
      if (!COMBO_NAME_PATTERN.test(name)) {
        setStatus("Name must be 1-32 letters, digits or hyphens.", "error");
        bump();
        return;
      }
      addCombo(name);
      comboNameBuffer = undefined;
      mode = "combos";
      bump();
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      comboNameBuffer = (comboNameBuffer ?? "").slice(0, -1);
      bump();
      return;
    }
    const text = printableKey(data);
    if (text !== undefined && (comboNameBuffer ?? "").length < 32) {
      comboNameBuffer = `${comboNameBuffer ?? ""}${text}`;
      bump();
    }
  };

  const renderCombosLines = (width: number): string[] => {
    const w = finiteWidth(width);
    const lines: string[] = [];
    const row = (text: string, style: SemanticStyle): string =>
      clipAndColor(` ${text}`, w, clipped => style(theme, clipped));
    const names = comboNames();
    lines.push(row("Combinations — named planner/executor route pairs", titleStyle));
    lines.push(row("Enter: select   New: add   Del row: delete last   Esc: back", dimStyle));
    lines.push(row("─".repeat(Math.max(0, w - 2)), separatorStyle));
    if (editingCombo === "") {
      names.forEach((name, index) => {
        const combo = draft.combos[name];
        const selected = index === comboCursor;
        const summary = combo === undefined
          ? ""
          : `${formatRoute(combo.planner)} → ${formatRoute(combo.executor)}`;
        lines.push(row(`${selected ? ">" : " "} ${name}  ${summary}`, selected ? selectedStyle : textStyle));
      });
      lines.push(row(`${comboCursor === names.length ? ">" : " "} New combination…`, comboCursor === names.length ? selectedStyle : textStyle));
      lines.push(row(`${comboCursor === names.length + 1 ? ">" : " "} Delete last listed`, comboCursor === names.length + 1 ? warningStyle : dimStyle));
    } else {
      const combo = draft.combos[editingCombo];
      if (combo !== undefined) {
        lines.push(row(`Editing "${editingCombo}" — Tab switch role, M pick model`, secondaryStyle));
        for (const role of ROLES) {
          const selected = editingComboRole === role;
          lines.push(row(`${selected ? ">" : " "} ${role}: ${formatRoute(combo[role])}`, selected ? selectedStyle : textStyle));
        }
      }
    }
    lines.push(row("─".repeat(Math.max(0, w - 2)), separatorStyle));
    lines.push(row(isDraftDirty(draft) ? "Unsaved changes. 's' save   Esc: back." : "No unsaved changes.", dimStyle));
    return lines;
  };

  const renderComboNameLines = (width: number): string[] => {
    const w = finiteWidth(width);
    const lines: string[] = [];
    const row = (text: string, style: SemanticStyle): string =>
      clipAndColor(` ${text}`, w, clipped => style(theme, clipped));
    lines.push(row("New combination name", titleStyle));
    lines.push(row("Letters, digits, hyphens (1-32); 'orchestrator' is reserved.", dimStyle));
    lines.push(row("─".repeat(Math.max(0, w - 2)), separatorStyle));
    lines.push(row(`> ${comboNameBuffer ?? ""}_`, selectedStyle));
    lines.push(row("Enter: create   Esc: cancel", dimStyle));
    return lines;
  };

  // -- text-row editor (askStyle / plannerExtraTools) -----------------------

  /** The row's value as shown/edited: askStyle verbatim; tools as CSV. */
  const textRowValue = (key: TextRowKey): string =>
    key === "askStyle" ? draft.values.askStyle : draft.values.plannerExtraTools.join(", ");

  const openTextEditor = (key: TextRowKey): void => {
    textEdit = { key, buffer: textRowValue(key) };
    mode = "text-edit";
    status = undefined;
    confirmDiscardEsc = false;
    bump();
  };

  const commitTextEditor = (): void => {
    const edit = textEdit;
    if (edit === undefined) return;
    if (edit.key === "askStyle") {
      const value = edit.buffer.trim();
      if (value !== draft.values.askStyle) {
        draft = { ...draft, values: { ...draft.values, askStyle: value } };
      }
    } else {
      const value = edit.buffer.split(",").map(part => part.trim()).filter(part => part !== "");
      if (!sameStringList(value, draft.values.plannerExtraTools)) {
        draft = { ...draft, values: { ...draft.values, plannerExtraTools: value } };
      }
    }
    textEdit = undefined;
    mode = "list";
    bump();
  };

  const handleTextKey = (data: string): void => {
    const edit = textEdit;
    if (edit === undefined) {
      mode = "list";
      bump();
      return;
    }
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
      textEdit = undefined;
      mode = "list";
      bump();
      return;
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      commitTextEditor();
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      textEdit = { ...edit, buffer: edit.buffer.slice(0, -1) };
      bump();
      return;
    }
    const text = printableKey(data);
    if (text !== undefined && edit.buffer.length < 200) {
      textEdit = { ...edit, buffer: `${edit.buffer}${text}`.slice(0, 200) };
      bump();
    }
  };

  const renderTextLines = (width: number): string[] => {
    const edit = textEdit;
    if (edit === undefined) return renderListLines(width);
    const w = finiteWidth(width);
    const lines: string[] = [];
    const row = (text: string, style: SemanticStyle): string =>
      clipAndColor(` ${text}`, w, clipped => style(theme, clipped));
    const title = edit.key === "askStyle" ? "Edit Ask Style" : "Edit Planner Extra Tools";
    const hint = edit.key === "askStyle"
      ? 'Empty = not set — ask once; "none" = agent decides.'
      : "Comma-separated tool names; empty = none.";
    lines.push(row(title, titleStyle));
    lines.push(row(hint, dimStyle));
    lines.push(row("─".repeat(Math.max(0, w - 2)), separatorStyle));
    lines.push(row(`> ${edit.buffer}_`, selectedStyle));
    lines.push(row("Enter: commit   Esc: cancel", dimStyle));
    return lines;
  };

  const reloadDraft = (): void => {
    const loaded = store.load();
    baseFile = loaded.config;
    baseRevision = loaded.revision;
    draft = buildConfigDraft(baseFile, draft.scope, draft.workspaceKey);
    conflictPending = false;
    confirmDiscardEsc = false;
    setStatus("Reloaded configuration from disk.");
  };

  const requestClose = (): void => {
    if (isDraftDirty(draft) && !confirmDiscardEsc) {
      confirmDiscardEsc = true;
      status = { text: "Unsaved changes. Press Esc again to discard.", kind: "warning" };
      bump();
      return;
    }
    done();
  };

  const save = (): void => {
    if (saving) return;
    const errors = validateDraft(draft, draft.scope);
    if (errors.length > 0) {
      setStatus(errors[0] ?? "Invalid configuration.", "error");
      return;
    }
    const patch = draftToPatch(draft, draft.scope);
    if (Object.keys(patch).length === 0) {
      draft = { ...draft, baseline: draft.values };
      setStatus("No changes to save.");
      return;
    }
    saving = true;
    setStatus("Saving...");
    let next: OrchestratorConfigFile;
    try {
      next = applyScopePatch(baseFile, draft.scope, draft.workspaceKey, patch);
      // Combos bypass the leaf-patch model: the draft carries the whole
      // global combos dict, and an empty dict is omitted to keep 0.1.x-style
      // minimal files.
      const combosChanged = JSON.stringify(draft.combos) !== JSON.stringify(combosOf(baseFile));
      if (combosChanged && draft.scope === "global") {
        if (Object.keys(draft.combos).length === 0) {
          const copy = { ...next };
          delete (copy as Record<string, unknown>).combos;
          next = copy;
        } else {
          next = { ...next, combos: draft.combos };
        }
      }
    } catch (error: unknown) {
      saving = false;
      setStatus(`Save failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      return;
    }
    let result: ConfigSaveResult;
    try {
      result = store.save(next, baseRevision);
    } catch (error: unknown) {
      saving = false;
      setStatus(`Save failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      return;
    }
    saving = false;
    if (!result.ok) {
      if (result.conflict) {
        conflictPending = true;
        setStatus("Save conflict: the file changed on disk. Press 'r' to reload, then save again.", "warning");
      } else {
        setStatus(result.message, "error");
      }
      return;
    }
    conflictPending = false;
    baseFile = next;
    baseRevision = result.revision;
    draft = buildConfigDraft(next, draft.scope, draft.workspaceKey);
    setStatus("Saved", "success");
    void (async (): Promise<void> => {
      try {
        await onSaved?.();
      } catch {
        // Hot-apply is best-effort; the persisted config is already saved.
      }
    })();
  };

  const handleListKey = (data: string): void => {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
      requestClose();
      return;
    }
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.leftbracket) || matchesKey(data, Key.rightbracket)) {
      switchScope();
      return;
    }
    if (matchesKey(data, Key.up)) {
      cursor = clamp(cursor - 1, 0, ROW_LABELS.length - 1);
      bump();
      return;
    }
    if (matchesKey(data, Key.down)) {
      cursor = clamp(cursor + 1, 0, ROW_LABELS.length - 1);
      bump();
      return;
    }
    if (matchesKey(data, Key.left) || matchesKey(data, Key.hyphen)) {
      const numberField = NUMBER_KEYS[cursor - 3];
      if (numberField !== undefined && cursor >= 3 && cursor <= 5) {
        setNumber(cursor, draft.values[numberField] - 1);
        return;
      }
      const decisionNumber = DECISION_NUMBER_ROWS[cursor];
      if (decisionNumber !== undefined) {
        setNumber(cursor, draft.values[decisionNumber.key] - decisionNumber.step);
        return;
      }
      const decisionEnum = DECISION_ENUM_ROWS[cursor];
      if (decisionEnum !== undefined) {
        cycleDecisionEnum(decisionEnum.key, decisionEnum.choices, -1);
        return;
      }
      return;
    }
    if (matchesKey(data, Key.right) || matchesKey(data, Key.plus)) {
      const numberField = NUMBER_KEYS[cursor - 3];
      if (numberField !== undefined && cursor >= 3 && cursor <= 5) {
        setNumber(cursor, draft.values[numberField] + 1);
        return;
      }
      const decisionNumber = DECISION_NUMBER_ROWS[cursor];
      if (decisionNumber !== undefined) {
        setNumber(cursor, draft.values[decisionNumber.key] + decisionNumber.step);
        return;
      }
      const decisionEnum = DECISION_ENUM_ROWS[cursor];
      if (decisionEnum !== undefined) {
        cycleDecisionEnum(decisionEnum.key, decisionEnum.choices, 1);
        return;
      }
      return;
    }
    if (matchesKey(data, Key.space)) {
      if (cursor === 6) toggleEnabled();
      else if (cursor === 7) toggleWorkspaceScoped();
      else {
        const decisionToggle = DECISION_TOGGLE_ROWS[cursor];
        if (decisionToggle !== undefined) toggleDecision(decisionToggle);
      }
      return;
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      if (cursor === 0) switchScope();
      else if (cursor === 1) openModelPicker("planner");
      else if (cursor === 2) openModelPicker("executor");
      else if (cursor === 6) toggleEnabled();
      else if (cursor === 7) toggleWorkspaceScoped();
      else if (cursor === ROW_COMBOS) {
        if (draft.scope !== "global") {
          setStatus("Combinations are Global-only. Press Tab to switch scope.", "warning");
          return;
        }
        mode = "combos";
        comboCursor = 0;
        status = undefined;
        confirmDiscardEsc = false;
      } else if (cursor === ROW_ASK_STYLE) {
        openTextEditor("askStyle");
      } else if (cursor === ROW_PLANNER_EXTRA_TOOLS) {
        openTextEditor("plannerExtraTools");
      } else {
        const decisionToggle = DECISION_TOGGLE_ROWS[cursor];
        if (decisionToggle !== undefined) toggleDecision(decisionToggle);
        else {
          const decisionEnum = DECISION_ENUM_ROWS[cursor];
          if (decisionEnum !== undefined) cycleDecisionEnum(decisionEnum.key, decisionEnum.choices, 1);
        }
      }
      return;
    }
    if (matchesKey(data, "s")) {
      save();
      return;
    }
    if (matchesKey(data, "r")) {
      if (conflictPending) reloadDraft();
      else {
        draft = { ...draft, values: draft.baseline };
        setStatus("Changes discarded.");
      }
      bump();
    }
  };

  const handleModelKey = (data: string): void => {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
      backToList();
      return;
    }
    if (matchesKey(data, Key.up)) {
      modelCursor = clamp(modelCursor - 1, 0, Math.max(0, filteredModels().length - 1));
      bump();
      return;
    }
    if (matchesKey(data, Key.down)) {
      modelCursor = clamp(modelCursor + 1, 0, Math.max(0, filteredModels().length - 1));
      bump();
      return;
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      commitModel();
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      modelQuery = modelQuery.slice(0, -1);
      modelCursor = 0;
      bump();
      return;
    }
    if (matchesKey(data, Key.delete)) {
      modelQuery = "";
      modelCursor = 0;
      bump();
      return;
    }
    const text = printableKey(data);
    if (text !== undefined && modelQuery.length < 200) {
      modelQuery = `${modelQuery}${text}`.slice(0, 200);
      modelCursor = 0;
      bump();
    }
  };

  const handleEffortKey = (data: string): void => {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
      backToList();
      return;
    }
    if (matchesKey(data, Key.up)) {
      effortCursor = clamp(effortCursor - 1, 0, EFFORT_CHOICES.length - 1);
      bump();
      return;
    }
    if (matchesKey(data, Key.down)) {
      effortCursor = clamp(effortCursor + 1, 0, EFFORT_CHOICES.length - 1);
      bump();
      return;
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      commitEffort();
    }
  };

  const renderListLines = (width: number): string[] => {
    const w = finiteWidth(width);
    const inner = Math.max(0, w - 2);
    const lines: string[] = [];
    const row = (text: string, style: SemanticStyle): string =>
      clipAndColor(` ${text}`, w, clipped => style(theme, clipped));
    const divider = (): void => {
      lines.push(row("─".repeat(inner), separatorStyle));
    };

    const dirty = isDraftDirty(draft);
    const header = `Orchestrator Config  ·  ${scopeLabel(draft.scope, draft.workspaceKey)}${dirty ? "  [unsaved]" : ""}`;
    lines.push(row(header, titleStyle));
    lines.push(row("Tab / [ / ]: switch scope   Up/Down: move   Enter: edit   +/-: adjust", dimStyle));
    divider();

    const values = draft.values;
    const sources = draft.sources;
    const routeSource = (role: Role): string => {
      const s = sources[role];
      return `${s.provider}/${s.model}/${s.effort}`;
    };
    const valueAt = (index: number): string => {
      switch (index) {
        case 0: return scopeLabel(draft.scope, draft.workspaceKey);
        case 1: return formatRoute(values.planner);
        case 2: return formatRoute(values.executor);
        case 3: return `${values.executorStepCap}  (${EXECUTOR_STEP_CAP_VALUE_HINT})`;
        case 4: return `${values.toolFailThreshold}  (${TOOL_FAIL_THRESHOLD.min}-${TOOL_FAIL_THRESHOLD.max})`;
        case 5: return `${values.maxReviewRounds}  (${MAX_REVIEW_ROUNDS.min}-${MAX_REVIEW_ROUNDS.max})`;
        case 6: return values.enabled ? "On" : "Off";
        case 7: return values.workspaceScoped ? "On" : "Off";
        case ROW_COMBOS: return `${Object.keys(draft.combos).length} configured — Enter to edit`;
        case ROW_QUOTA: return values.quotaEnabled ? "On" : "Off";
        case ROW_MUTE: return values.muteIntermediateText ? "On" : "Off";
        case ROW_DECISION: return values.decisionEnabled ? "On" : "Off";
        case ROW_CLASSIFY: return values.decisionClassify ? "On" : "Off";
        case ROW_REVIEW_SITE: return values.decisionReview ? "On" : "Off";
        case ROW_GOAL: return values.decisionGoal ? "On" : "Off";
        case ROW_BACKEND: return values.decisionBackend === "" ? "(default: typesafe)" : values.decisionBackend;
        case ROW_DECISION_MODEL: return values.decisionModel === "" ? "(backend default)" : values.decisionModel;
        case ROW_TIMEOUT: return `${values.decisionTimeoutMs}  (${DECISION_TIMEOUT_MS.min}-${DECISION_TIMEOUT_MS.max})`;
        case ROW_REVIEW_MODE: return values.decisionReviewMode === "gate" ? "gate (auto-accept)" : "hint (advisory)";
        case ROW_THRESHOLD: return values.decisionReviewThreshold.toFixed(2);
        case ROW_RETENTION: return `${values.decisionLogRetentionDays}  (${DECISION_LOG_RETENTION_DAYS.min}-${DECISION_LOG_RETENTION_DAYS.max})`;
        case ROW_ASK_STYLE:
          return values.askStyle === "" ? 'Not set — ask once; "none" = agent decides' : values.askStyle;
        case ROW_PLANNER_EXTRA_TOOLS:
          return values.plannerExtraTools.length === 0 ? "(none)" : values.plannerExtraTools.join(", ");
        default: return "";
      }
    };
    const sourceAt = (index: number): string => {
      switch (index) {
        case 1: return routeSource("planner");
        case 2: return routeSource("executor");
        case 3: return sources.executorStepCap;
        case 4: return sources.toolFailThreshold;
        case 5: return sources.maxReviewRounds;
        case 6: return sources.enabled;
        case 7: return sources.workspaceScoped;
        case ROW_QUOTA: return sources.quotaEnabled;
        case ROW_MUTE: return sources.muteIntermediateText;
        case ROW_DECISION: return sources.decisionEnabled;
        case ROW_CLASSIFY: return sources.decisionClassify;
        case ROW_REVIEW_SITE: return sources.decisionReview;
        case ROW_GOAL: return sources.decisionGoal;
        case ROW_BACKEND: return sources.decisionBackend;
        case ROW_DECISION_MODEL: return sources.decisionModel;
        case ROW_TIMEOUT: return sources.decisionTimeoutMs;
        case ROW_REVIEW_MODE: return sources.decisionReviewMode;
        case ROW_THRESHOLD: return sources.decisionReviewThreshold;
        case ROW_RETENTION: return sources.decisionLogRetentionDays;
        case ROW_ASK_STYLE: return sources.askStyle;
        case ROW_PLANNER_EXTRA_TOOLS: return sources.plannerExtraTools;
        default: return "";
      }
    };

    ROW_LABELS.forEach((label, index) => {
      const selected = index === cursor;
      const pointer = selected ? ">" : " ";
      const source = sourceAt(index);
      const text = `${pointer} ${label.padEnd(19)} ${valueAt(index)}${source === "" ? "" : `  [${source}]`}`;
      lines.push(row(text, selected ? selectedStyle : textStyle));
    });

    divider();
    const fallbackStatus = dirty
      ? "Unsaved changes. 's' save   'r' discard   Esc close."
      : "No unsaved changes. Press Esc to close.";
    const statusText = status?.text ?? fallbackStatus;
    const statusStyle: SemanticStyle =
      status === undefined
        ? dimStyle
        : status.kind === "error"
          ? errorStyle
          : status.kind === "warning"
            ? warningStyle
            : status.kind === "success"
              ? completionStyle
              : secondaryStyle;
    for (const line of [statusText, "Search models with letters; Esc closes this overlay."]) {
      for (const part of splitToWidth(line, inner)) {
        lines.push(row(part, statusStyle));
      }
    }
    return lines;
  };

  const renderModelLines = (width: number): string[] => {
    const w = finiteWidth(width);
    const inner = Math.max(0, w - 2);
    const lines: string[] = [];
    const row = (text: string, style: SemanticStyle): string =>
      clipAndColor(` ${text}`, w, clipped => style(theme, clipped));
    const divider = (): void => {
      lines.push(row("─".repeat(inner), separatorStyle));
    };
    lines.push(row(`${editingRole === "planner" ? "Planner" : "Executor"} Model — search`, titleStyle));
    lines.push(row(`Query: ${modelQuery === "" ? "(all physical models)" : modelQuery}`, secondaryStyle));
    divider();
    const choices = filteredModels();
    if (choices.length === 0) {
      lines.push(row("No matching model.", warningStyle));
    } else {
      // Keep the picker inside the terminal height (architecture §6.5): the
      // shell reserves ~12 rows, and the window is bounded to 5..20 entries.
      const rows = terminalRows();
      const rowBudget = Number.isFinite(rows) ? rows : 24;
      const windowSize = Math.max(5, Math.min(20, rowBudget - 12));
      const start = clamp(
        modelCursor - Math.floor(windowSize / 2),
        0,
        Math.max(0, choices.length - windowSize),
      );
      const end = Math.min(choices.length, start + windowSize);
      choices.slice(start, end).forEach((choice, offset) => {
        const selected = start + offset === modelCursor;
        const pointer = selected ? ">" : " ";
        const effortHint = choice.reasoning ? " reasoning" : "";
        const text = `${pointer} ${choice.provider}/${choice.id}  ${choice.name}${effortHint}`;
        lines.push(row(text, selected ? selectedStyle : textStyle));
      });
      if (choices.length > windowSize) {
        lines.push(row(`showing ${start + 1}-${end} of ${choices.length}`, dimStyle));
      }
    }
    divider();
    lines.push(row("Type to filter   Up/Down: move   Enter: select   Esc: cancel", dimStyle));
    return lines;
  };

  const renderEffortLines = (width: number): string[] => {
    const w = finiteWidth(width);
    const inner = Math.max(0, w - 2);
    const lines: string[] = [];
    const row = (text: string, style: SemanticStyle): string =>
      clipAndColor(` ${text}`, w, clipped => style(theme, clipped));
    const divider = (): void => {
      lines.push(row("─".repeat(inner), separatorStyle));
    };
    lines.push(row(`${editingRole === "planner" ? "Planner" : "Executor"} Effort`, titleStyle));
    divider();
    EFFORT_CHOICES.forEach((choice, index) => {
      const selected = index === effortCursor;
      lines.push(
        row(`${selected ? ">" : " "} ${choice.label}`, selected ? selectedStyle : textStyle),
      );
    });
    divider();
    lines.push(row("Up/Down: move   Enter: confirm   Esc: keep current effort", dimStyle));
    return lines;
  };

  const component: Component & Focusable & { dispose?(): void } = {
    focused: false,
    render: (width: number): string[] => {
      const w = finiteWidth(width);
      const key = `${w}|${viewRevision}|${cursorPath()}|${mode}|${editingCombo}|${comboNameBuffer ?? ""}|${textEdit?.key ?? ""}|${textEdit?.buffer ?? ""}`;
      if (cacheKey === key) return cachedLines;
      const lines =
        mode === "model"
          ? renderModelLines(w)
          : mode === "effort"
            ? renderEffortLines(w)
            : mode === "combos"
              ? renderCombosLines(w)
              : mode === "combo-name"
                ? renderComboNameLines(w)
                : mode === "text-edit"
                  ? renderTextLines(w)
                  : renderListLines(w);
      cacheKey = key;
      cachedLines = lines;
      return lines;
    },
    handleInput: (data: string): void => {
      if (saving) return;
    if (mode === "model") handleModelKey(data);
    else if (mode === "effort") handleEffortKey(data);
    else if (mode === "combos") handleCombosKey(data);
    else if (mode === "combo-name") handleComboNameKey(data);
    else if (mode === "text-edit") handleTextKey(data);
    else handleListKey(data);
    },
    invalidate: (): void => {
      cacheKey = "";
      cachedLines = [];
    },
    dispose: (): void => {
      // No timers or subscriptions owned by this component.
    },
  };
  return component;
}

/** Wrap a plain string into width-sized chunks without overflowing. */
function splitToWidth(text: string, width: number): readonly string[] {
  if (width <= 0 || text === "") return [];
  const out: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    out.push(remaining.slice(0, width));
    remaining = remaining.slice(width);
  }
  return out.length > 0 ? out : [""];
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Open the centered configuration overlay. Resolves when the user closes it.
 * `onSaved` is invoked after a successful save so the caller can hot-apply
 * the virtual model metadata and the Dock.
 */
export function openConfigOverlay(
  ctx: ConfigOverlayContext,
  runtime: ConfigOverlayRuntime,
  onSaved?: () => void | Promise<void>,
): Promise<void> {
  let models: readonly ModelChoiceInput[] = [];
  try {
    models = ctx.modelRegistry.getAvailable().map(modelChoiceInputOf);
  } catch {
    // An unavailable catalog must not block configuration editing.
  }
  const notifyWarning = (warning: string): void => {
    ctx.ui.notify?.(warning, "warning");
  };
  return ctx.ui.custom<void>(
    (tui, theme, _keybindings, done) =>
      createConfigComponent(
        runtime.configStore,
        models,
        theme,
        ctx.cwd,
        done,
        onSaved,
        notifyWarning,
        () => tui.terminal?.rows ?? 24,
      ),
    {
      overlay: true,
      overlayOptions: { width: "88%", maxHeight: "88%", anchor: "center" },
    },
  );
}
