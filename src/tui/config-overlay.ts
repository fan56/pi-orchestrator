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
  EFFORT_VALUES,
  EXECUTOR_STEP_CAP,
  MAX_REVIEW_ROUNDS,
  THINKING_LEVELS,
  TOOL_FAIL_THRESHOLD,
} from "../core/types.ts";
import type { OrchestratorConfigFile, RouteConfig } from "../core/types.ts";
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
}

export interface DraftSources {
  readonly enabled: ConfigFieldSource;
  readonly workspaceScoped: ConfigFieldSource;
  readonly planner: RouteDraftSources;
  readonly executor: RouteDraftSources;
  readonly executorStepCap: ConfigFieldSource;
  readonly toolFailThreshold: ConfigFieldSource;
  readonly maxReviewRounds: ConfigFieldSource;
}

/**
 * An editable snapshot. `baseline` is the accepted snapshot at build time
 * (used to find minimal diffs); `inherited` is the global layer (the revert
 * target for a workspace leaf); `sources` annotates every leaf for display.
 */
export interface ConfigDraft {
  readonly scope: ConfigDraftScope;
  /** Normalized cwd of the workspace this draft was built for. */
  readonly workspaceKey: string;
  readonly values: DraftValues;
  readonly baseline: DraftValues;
  readonly inherited: DraftValues;
  readonly sources: DraftSources;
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
}): DraftValues {
  return {
    enabled: config.enabled,
    workspaceScoped: config.workspaceScoped,
    planner: routeOf(config.planner),
    executor: routeOf(config.executor),
    executorStepCap: config.executorStepCap,
    toolFailThreshold: config.toolFailThreshold,
    maxReviewRounds: config.maxReviewRounds,
  };
}

function sourceOf(globalValue: unknown, overrideValue: unknown, defaultValue: unknown): ConfigFieldSource {
  if (overrideValue !== undefined) return "workspace";
  return globalValue === defaultValue ? "default" : "global";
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
  const inherited = valuesOf(file);
  if (scope === "global") {
    const values = valuesOf(file);
    return {
      scope,
      workspaceKey,
      values,
      baseline: values,
      inherited,
      sources: globalSources(file),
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
}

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
];

const NUMERIC_BOUNDS: Readonly<Record<number, { readonly min: number; readonly max: number; readonly step: number }>> = {
  3: { min: EXECUTOR_STEP_CAP.min, max: EXECUTOR_STEP_CAP.max, step: 1 },
  4: { min: TOOL_FAIL_THRESHOLD.min, max: TOOL_FAIL_THRESHOLD.max, step: 1 },
  5: { min: MAX_REVIEW_ROUNDS.min, max: MAX_REVIEW_ROUNDS.max, step: 1 },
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

type OverlayMode = "list" | "model" | "effort";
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

  const currentRoute = (): DraftRoute => draft.values[editingRole];

  const replaceRoute = (route: DraftRoute): void => {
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
    if (field === undefined || clamped === draft.values[field]) return;
    draft = { ...draft, values: { ...draft.values, [field]: clamped } };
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
    confirmDiscardEsc = false;
    conflictPending = false;
    setStatus(`Scope: ${scopeLabel(nextScope, draft.workspaceKey)}.`);
  };

  const backToList = (): void => {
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
      const field = NUMBER_KEYS[cursor - 3];
      if (field !== undefined) setNumber(cursor, draft.values[field] - 1);
      return;
    }
    if (matchesKey(data, Key.right) || matchesKey(data, Key.plus)) {
      const field = NUMBER_KEYS[cursor - 3];
      if (field !== undefined) setNumber(cursor, draft.values[field] + 1);
      return;
    }
    if (matchesKey(data, Key.space)) {
      if (cursor === 6) toggleEnabled();
      else if (cursor === 7) toggleWorkspaceScoped();
      return;
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      if (cursor === 0) switchScope();
      else if (cursor === 1) openModelPicker("planner");
      else if (cursor === 2) openModelPicker("executor");
      else if (cursor === 6) toggleEnabled();
      else if (cursor === 7) toggleWorkspaceScoped();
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
        case 3: return `${values.executorStepCap}  (${EXECUTOR_STEP_CAP.min}-${EXECUTOR_STEP_CAP.max})`;
        case 4: return `${values.toolFailThreshold}  (${TOOL_FAIL_THRESHOLD.min}-${TOOL_FAIL_THRESHOLD.max})`;
        case 5: return `${values.maxReviewRounds}  (${MAX_REVIEW_ROUNDS.min}-${MAX_REVIEW_ROUNDS.max})`;
        case 6: return values.enabled ? "On" : "Off";
        case 7: return values.workspaceScoped ? "On" : "Off";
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
      const key = `${w}|${viewRevision}|${cursorPath()}|${mode}`;
      if (cacheKey === key) return cachedLines;
      const lines =
        mode === "model"
          ? renderModelLines(w)
          : mode === "effort"
            ? renderEffortLines(w)
            : renderListLines(w);
      cacheKey = key;
      cachedLines = lines;
      return lines;
    },
    handleInput: (data: string): void => {
      if (saving) return;
      if (mode === "model") handleModelKey(data);
      else if (mode === "effort") handleEffortKey(data);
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
