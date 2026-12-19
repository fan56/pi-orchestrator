import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  VIRTUAL_MODEL_ID,
  VIRTUAL_PROVIDER,
  applyScopePatch,
  normalizeWorkspaceKey,
  resolveEffectiveConfig,
  sameRouteConfig,
  validateEffectiveConfig,
} from "../../src/core/config-model.ts";
import {
  DEFAULT_ORCHESTRATOR_CONFIG,
  DEFAULT_ROUTE_CONFIG,
  normalizeOrchestratorConfigFile,
} from "../../src/core/schema.ts";
import type { RouteConfig, WorkspaceOverride } from "../../src/core/types.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

/** Mutable stand-in for `OrchestratorConfigFile` so tests can vary one field. */
interface MutableConfig {
  version: 1;
  enabled: boolean;
  workspaceScoped: boolean;
  planner: RouteConfig;
  executor: RouteConfig;
  executorStepCap: number;
  toolFailThreshold: number;
  maxReviewRounds: number;
  askStyle?: string;
  plannerExtraTools?: readonly string[];
  workspaces: Record<string, WorkspaceOverride>;
}

function baseConfig(): MutableConfig {
  return {
    version: 1,
    enabled: true,
    workspaceScoped: true,
    planner: { provider: "anthropic", model: "opus", effort: "high" },
    executor: { provider: "anthropic", model: "sonnet", effort: "low" },
    executorStepCap: 30,
    toolFailThreshold: 2,
    maxReviewRounds: 2,
    workspaces: {},
  };
}

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-orchestrator-wp05-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// 1. Constants and workspace key normalization
// ---------------------------------------------------------------------------

test("virtual model constants match the architecture contract", () => {
  assert.equal(VIRTUAL_PROVIDER, "orchestrator");
  assert.equal(VIRTUAL_MODEL_ID, "orchestrator");
});

test("normalizeWorkspaceKey unifies separators and strips non-root trailing slashes", () => {
  assert.equal(normalizeWorkspaceKey("/repo/proj/"), "/repo/proj");
  assert.equal(normalizeWorkspaceKey("/repo/proj///"), "/repo/proj");
  assert.equal(normalizeWorkspaceKey("/repo\\proj\\"), "/repo/proj");
  assert.equal(normalizeWorkspaceKey("/"), "/");
  assert.equal(normalizeWorkspaceKey("///"), "/");
  assert.equal(normalizeWorkspaceKey(""), "");
  assert.equal(normalizeWorkspaceKey("C:\\repo\\"), "C:/repo");
});

// ---------------------------------------------------------------------------
// 2. Effective config resolution and provenance
// ---------------------------------------------------------------------------

test("resolveEffectiveConfig returns pure global values when no override applies", () => {
  const file = baseConfig();
  const effective = resolveEffectiveConfig(file, "/repo/proj");
  assert.equal(effective.enabled, true);
  assert.deepEqual(effective.planner, file.planner);
  assert.deepEqual(effective.executor, file.executor);
  assert.equal(effective.executorStepCap, 30);
  assert.equal(effective.workspaceKey, "/repo/proj");
  assert.equal(effective.hasWorkspaceOverride, false);
  assert.equal(effective.sources.enabled, "global");
  assert.equal(effective.sources.workspaceScoped, "global");
  assert.deepEqual(effective.sources.planner, {
    provider: "global",
    model: "global",
    effort: "global",
  });
  assert.equal(effective.sources.executorStepCap, "global");
});

test("resolveEffectiveConfig merges a trailing-slash workspace key field by field", () => {
  const file = baseConfig();
  file.workspaces["/repo/proj/"] = {
    enabled: false,
    executor: { effort: "medium" },
    executorStepCap: 50,
  };
  const effective = resolveEffectiveConfig(file, "/repo/proj");

  assert.equal(effective.enabled, false);
  assert.deepEqual(effective.planner, baseConfig().planner);
  assert.deepEqual(effective.executor, {
    provider: "anthropic",
    model: "sonnet",
    effort: "medium",
  });
  assert.equal(effective.executorStepCap, 50);
  assert.equal(effective.toolFailThreshold, 2);
  assert.equal(effective.hasWorkspaceOverride, true);
  assert.equal(effective.sources.enabled, "workspace");
  assert.equal(effective.sources.planner.effort, "global");
  assert.equal(effective.sources.executor.provider, "global");
  assert.equal(effective.sources.executor.model, "global");
  assert.equal(effective.sources.executor.effort, "workspace");
  assert.equal(effective.sources.executorStepCap, "workspace");
  assert.equal(effective.sources.toolFailThreshold, "global");
});

test("resolveEffectiveConfig ignores all overrides when workspaceScoped is off", () => {
  const file = baseConfig();
  file.workspaceScoped = false;
  file.workspaces["/repo/proj"] = {
    enabled: false,
    planner: { provider: "other", model: "m", effort: "max" },
    maxReviewRounds: 9,
  };
  const effective = resolveEffectiveConfig(file, "/repo/proj");
  assert.equal(effective.enabled, true);
  assert.deepEqual(effective.planner, baseConfig().planner);
  assert.equal(effective.maxReviewRounds, 2);
  assert.equal(effective.hasWorkspaceOverride, false);
  assert.equal(effective.sources.planner.provider, "global");
});

// ---------------------------------------------------------------------------
// 3. Route equality and validation
// ---------------------------------------------------------------------------

test("sameRouteConfig compares the full provider+model+effort triple", () => {
  const a: RouteConfig = { provider: "p", model: "m", effort: "high" };
  assert.equal(sameRouteConfig(a, { ...a }), true);
  assert.equal(sameRouteConfig(a, { ...a, effort: "low" }), false);
  assert.equal(sameRouteConfig(a, { ...a, model: "other" }), false);
  assert.equal(sameRouteConfig(a, { ...a, provider: "other" }), false);
});

test("validateEffectiveConfig accepts a valid configuration and same model with different effort", () => {
  const valid = validateEffectiveConfig(resolveEffectiveConfig(baseConfig(), ""));
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.errors, []);

  const file = baseConfig();
  file.executor = { provider: "anthropic", model: "opus", effort: "low" };
  const differentEffort = validateEffectiveConfig(resolveEffectiveConfig(file, ""));
  assert.equal(differentEffort.valid, true);
});

test("validateEffectiveConfig requires both routes and rejects virtual self-recursion", () => {
  const missing = baseConfig();
  missing.planner = { ...missing.planner, model: "" };
  const missingResult = validateEffectiveConfig(resolveEffectiveConfig(missing, ""));
  assert.equal(missingResult.valid, false);
  assert.ok(missingResult.errors.some((error) => error.field === "planner.model"));

  const virtual = baseConfig();
  virtual.executor = { provider: VIRTUAL_PROVIDER, model: VIRTUAL_MODEL_ID, effort: "" };
  const virtualResult = validateEffectiveConfig(resolveEffectiveConfig(virtual, ""));
  assert.equal(virtualResult.valid, false);
  assert.ok(virtualResult.errors.some((error) => error.field === "executor.provider"));

  const same = baseConfig();
  same.executor = { ...same.planner };
  const sameResult = validateEffectiveConfig(resolveEffectiveConfig(same, ""));
  assert.equal(sameResult.valid, false);
  assert.ok(sameResult.errors.some((error) => error.field === "planner/executor"));
});

test("validateEffectiveConfig checks all three numeric boundaries", () => {
  const file = baseConfig();
  file.executorStepCap = -1;
  file.toolFailThreshold = 21;
  file.maxReviewRounds = 0;
  const result = validateEffectiveConfig(resolveEffectiveConfig(file, ""));
  assert.equal(result.valid, false);
  assert.deepEqual(result.errors.map((error) => error.field), [
    "executorStepCap",
    "toolFailThreshold",
    "maxReviewRounds",
  ]);
});

test("executorStepCap defaults to 0 (unlimited) when absent", () => {
  const file = baseConfig();
  delete (file as Partial<MutableConfig>).executorStepCap;
  const effective = resolveEffectiveConfig(normalizeOrchestratorConfigFile(file), "");
  assert.equal(effective.executorStepCap, DEFAULT_ORCHESTRATOR_CONFIG.executorStepCap);
  assert.equal(effective.executorStepCap, 0);
  assert.equal(validateEffectiveConfig(effective).valid, true);
});

test("validateEffectiveConfig allows a disabled, fully unconfigured config", () => {
  const file = baseConfig();
  file.enabled = false;
  file.planner = { ...DEFAULT_ROUTE_CONFIG };
  file.executor = { ...DEFAULT_ROUTE_CONFIG };
  const result = validateEffectiveConfig(resolveEffectiveConfig(file, ""));
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(DEFAULT_ORCHESTRATOR_CONFIG.workspaces, {});
});

// ---------------------------------------------------------------------------
// 4. Scope patching and empty-override cleanup
// ---------------------------------------------------------------------------

test("applyScopePatch edits global fields and null reverts them to defaults", () => {
  const file = baseConfig();
  const patched = applyScopePatch(file, "global", "", {
    enabled: false,
    executor: { effort: "max" },
    executorStepCap: 100,
  });
  assert.equal(patched.enabled, false);
  assert.equal(patched.executor.effort, "max");
  assert.equal(patched.executorStepCap, 100);
  assert.equal(file.enabled, true);
  assert.deepEqual(file.executor, baseConfig().executor);

  const reverted = applyScopePatch(patched, "global", "", {
    enabled: null,
    executor: { effort: null },
    executorStepCap: null,
  });
  assert.equal(reverted.enabled, DEFAULT_ORCHESTRATOR_CONFIG.enabled);
  assert.equal(reverted.executor.effort, "");
  assert.equal(reverted.executorStepCap, DEFAULT_ORCHESTRATOR_CONFIG.executorStepCap);
});

test("applyScopePatch writes workspace overrides and prunes inherited leaves", () => {
  const noop = applyScopePatch(baseConfig(), "workspace", "/repo", {
    enabled: true,
    planner: { provider: "anthropic" },
  });
  assert.deepEqual(noop.workspaces, {});

  const file = baseConfig();
  const patched = applyScopePatch(file, "workspace", "/repo/", {
    enabled: false,
    planner: { effort: "low" },
    executorStepCap: 50,
  });
  assert.deepEqual(patched.workspaces["/repo"], {
    enabled: false,
    planner: { effort: "low" },
    executorStepCap: 50,
  });
  assert.deepEqual(file.workspaces, {});

  const reduced = applyScopePatch(patched, "workspace", "/repo", {
    planner: { effort: null },
    executorStepCap: null,
  });
  assert.deepEqual(reduced.workspaces, { "/repo": { enabled: false } });

  const cleared = applyScopePatch(reduced, "workspace", "/repo", { enabled: null });
  assert.deepEqual(cleared.workspaces, {});
});

test("applyScopePatch normalizes a legacy workspace key and removes the old one (P2-6)", () => {
  const file = baseConfig();
  file.workspaces["/repo/"] = { executorStepCap: 50 };
  const patched = applyScopePatch(file, "workspace", "/repo/", { planner: { effort: "low" } });
  assert.deepEqual(patched.workspaces, {
    "/repo": { executorStepCap: 50, planner: { effort: "low" } },
  });
  assert.equal(Object.prototype.hasOwnProperty.call(patched.workspaces, "/repo/"), false);
  assert.deepEqual(file.workspaces, { "/repo/": { executorStepCap: 50 } });
});

test("applyScopePatch preserves other workspaces and cleans overrides that match a new global", () => {
  const file = baseConfig();
  file.workspaces["/other"] = { maxReviewRounds: 7 };
  file.workspaces["/repo"] = { planner: { effort: "low" } };

  const patched = applyScopePatch(file, "workspace", "/repo", { planner: { effort: "high" } });
  assert.deepEqual(patched.workspaces, { "/other": { maxReviewRounds: 7 } });

  const globalEdit = applyScopePatch(file, "global", "", { maxReviewRounds: 7 });
  assert.equal(Object.prototype.hasOwnProperty.call(globalEdit.workspaces, "/other"), false);
  assert.deepEqual(globalEdit.workspaces["/repo"], { planner: { effort: "low" } });
});

// ---------------------------------------------------------------------------
// 5. ConfigStore: missing file, atomic save, cache and revision fence
// ---------------------------------------------------------------------------

test("ConfigStore.load returns defaults with a null revision for a missing file", (t) => {
  const dir = tempDir(t);
  const store = new ConfigStore(join(dir, "nested", "pi-orchestrator.json"));
  const loaded = store.load();
  assert.equal(loaded.revision, null);
  assert.deepEqual(loaded.config, DEFAULT_ORCHESTRATOR_CONFIG);
  assert.equal(loaded.warning, undefined);
  assert.equal(readdirSync(join(dir)).length, 0);
});

test("ConfigStore.save writes 0600 JSON atomically and refreshes the load cache", (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "deep", "agent", "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  const next = baseConfig();
  const saved = store.save(next, null);
  assert.equal(saved.ok, true);

  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), next);
  assert.equal(statSync(configPath).mode & 0o777, 0o600);
  assert.equal(readdirSync(dirname(configPath)).length, 1);

  const loaded = store.load();
  assert.deepEqual(loaded.config, next);
  assert.deepEqual(loaded.revision, saved.ok ? saved.revision : null);
});

test("ConfigStore.load caches on mtimeMs+size and reloads when the file changes", (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  const file = baseConfig();
  writeFileSync(configPath, JSON.stringify(file));
  // Pin mtime to whole seconds to avoid Node 22 libuv microsecond truncation.
  const pinnedSeconds = 1_700_000_000;
  utimesSync(configPath, pinnedSeconds, pinnedSeconds);
  const first = store.load();
  assert.equal(first.config.maxReviewRounds, 2);

  const before = statSync(configPath);
  writeFileSync(configPath, JSON.stringify({ ...file, maxReviewRounds: 5 }));
  utimesSync(configPath, pinnedSeconds, pinnedSeconds);
  assert.equal(statSync(configPath).mtimeMs, before.mtimeMs);
  const cached = store.load();
  assert.equal(cached.config.maxReviewRounds, 2);
  assert.deepEqual(cached.revision, first.revision);

  const changed = {
    ...file,
    maxReviewRounds: 5,
    planner: { provider: "other", model: "longer-model-name", effort: "low" },
  };
  writeFileSync(configPath, JSON.stringify(changed));
  const laterSeconds = pinnedSeconds + 10;
  utimesSync(configPath, laterSeconds, laterSeconds);
  const reloaded = store.load();
  assert.equal(reloaded.config.planner.provider, "other");
  assert.equal(reloaded.config.maxReviewRounds, 5);
});

test("ConfigStore backs up corrupt JSON once, preserves the raw file and degrades", (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  const raw = "{ this is not valid json";
  writeFileSync(configPath, raw);

  const first = store.load();
  assert.equal(first.warning?.includes("Invalid pi-orchestrator.json"), true);
  assert.deepEqual(first.config, DEFAULT_ORCHESTRATOR_CONFIG);
  assert.notEqual(first.revision, null);
  assert.equal(readFileSync(configPath, "utf8"), raw);
  const backups = () => readdirSync(dir).filter((name) => name.includes(".corrupt-"));
  assert.equal(backups().length, 1);

  const second = store.load();
  assert.deepEqual(second.config, first.config);
  assert.equal(backups().length, 1);
});

test("ConfigStore degrades on a top-level schema violation without overwriting", (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  const raw = JSON.stringify({ ...baseConfig(), version: 2 });
  writeFileSync(configPath, raw);

  const loaded = store.load();
  assert.deepEqual(loaded.config, DEFAULT_ORCHESTRATOR_CONFIG);
  assert.ok(loaded.warning);
  assert.equal(readFileSync(configPath, "utf8"), raw);
  assert.equal(readdirSync(dir).filter((name) => name.includes(".corrupt-")).length, 1);
});

test("ConfigStore keeps valid fields on one out-of-range value and warns (P1-9)", (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  const source = { ...baseConfig(), executorStepCap: 999 };
  const raw = JSON.stringify(source);
  writeFileSync(configPath, raw);

  const loaded = store.load();
  assert.equal(loaded.config.executorStepCap, DEFAULT_ORCHESTRATOR_CONFIG.executorStepCap);
  assert.deepEqual(loaded.config.planner, source.planner);
  assert.deepEqual(loaded.config.executor, source.executor);
  assert.equal(loaded.config.maxReviewRounds, source.maxReviewRounds);
  assert.equal(loaded.config.workspaceScoped, source.workspaceScoped);
  assert.ok(loaded.warning);
  assert.match(String(loaded.warning), /executorStepCap/);
  assert.match(String(loaded.warning), /other valid settings were kept/i);
  assert.equal(readFileSync(configPath, "utf8"), raw);
  assert.equal(readdirSync(dir).filter((name) => name.includes(".corrupt-")).length, 0);
});

test("ConfigStore.save detects an external revision change and does not overwrite", (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  const first = store.load();
  assert.equal(store.save(baseConfig(), first.revision).ok, true);
  const accepted = store.load();
  assert.ok(accepted.revision);

  const external = { ...baseConfig(), planner: { provider: "external", model: "other-long-model", effort: "low" } };
  writeFileSync(configPath, JSON.stringify(external));
  const later = new Date(accepted.revision!.mtimeMs + 10_000);
  utimesSync(configPath, later, later);

  const conflict = store.save(baseConfig(), accepted.revision);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(readFileSync(configPath, "utf8"), JSON.stringify(external));

  const refreshed = store.load();
  const forced = store.save(baseConfig(), refreshed.revision);
  assert.equal(forced.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), baseConfig());
});

// ---------------------------------------------------------------------------
// 7. WP-06 extra leaves: workspace fold + scope patches
// ---------------------------------------------------------------------------

test("resolveEffectiveConfig folds askStyle non-empty-only and plannerExtraTools by key presence", () => {
  const file = baseConfig();
  file.askStyle = "none";
  file.plannerExtraTools = ["ctx7", "grep"];
  file.workspaces["/repo/proj"] = {
    askStyle: "review-first",
    plannerExtraTools: ["serena"],
  };

  const overridden = resolveEffectiveConfig(file, "/repo/proj");
  assert.equal(overridden.askStyle, "review-first");
  assert.deepEqual(overridden.plannerExtraTools, ["serena"]);
  assert.equal(overridden.sources.askStyle, "workspace");
  assert.equal(overridden.sources.plannerExtraTools, "workspace");

  // An empty workspace askStyle counts as unconfigured; an explicit [] clears.
  file.workspaces["/repo/proj"] = { askStyle: "", plannerExtraTools: [] };
  const cleared = resolveEffectiveConfig(file, "/repo/proj");
  assert.equal(cleared.askStyle, "none");
  assert.equal(cleared.sources.askStyle, "global");
  assert.deepEqual(cleared.plannerExtraTools, []);
  assert.equal(cleared.sources.plannerExtraTools, "workspace");

  // Absent on both layers behaves as the defaults.
  const bare = resolveEffectiveConfig(baseConfig(), "/repo/proj");
  assert.equal(bare.askStyle, "");
  assert.deepEqual(bare.plannerExtraTools, []);
});

test("resolveEffectiveConfig treats a whitespace-only workspace askStyle as unconfigured (R-5)", () => {
  const file = baseConfig();
  file.askStyle = "review-first";
  file.workspaces["/repo/proj"] = { askStyle: "   " };

  const resolved = resolveEffectiveConfig(file, "/repo/proj");
  // The whitespace-only workspace key must not shadow the global leaf.
  assert.equal(resolved.askStyle, "review-first");
  assert.equal(resolved.sources.askStyle, "global");
});

test("applyScopePatch patches the WP-06 leaves on both scopes", () => {
  const file = baseConfig();
  // Global: value wins, null reverts to the built-in defaults.
  const set = applyScopePatch(file, "global", "", {
    askStyle: "none",
    plannerExtraTools: ["ctx7"],
  });
  assert.equal(set.askStyle, "none");
  assert.deepEqual(set.plannerExtraTools, ["ctx7"]);
  const reverted = applyScopePatch(set, "global", "", {
    askStyle: null,
    plannerExtraTools: null,
  });
  assert.equal(reverted.askStyle, "");
  assert.deepEqual(reverted.plannerExtraTools, []);

  // Workspace: writes under the normalized key; an explicit [] is kept when it
  // differs from the global list; null deletes the leaf (revert to global).
  const withGlobalTools = applyScopePatch(file, "global", "", { plannerExtraTools: ["ctx7"] });
  const ws = applyScopePatch(withGlobalTools, "workspace", "/repo/proj/", {
    askStyle: "review-first",
    plannerExtraTools: [],
  });
  assert.equal(ws.workspaces["/repo/proj"]?.askStyle, "review-first");
  assert.deepEqual(ws.workspaces["/repo/proj"]?.plannerExtraTools, []);
  const wsReverted = applyScopePatch(ws, "workspace", "/repo/proj/", {
    plannerExtraTools: null,
  });
  assert.equal(wsReverted.workspaces["/repo/proj"]?.plannerExtraTools, undefined);
  assert.equal(wsReverted.workspaces["/repo/proj"]?.askStyle, "review-first");
});
