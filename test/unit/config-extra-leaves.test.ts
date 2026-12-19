import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_ORCHESTRATOR_CONFIG,
  isOrchestratorConfigFile,
  normalizeOrchestratorConfigFile,
  parseOrchestratorConfigFile,
} from "../../src/core/schema.ts";
import {
  applyScopePatch,
  resolveEffectiveConfig,
  validateEffectiveConfig,
} from "../../src/core/config-model.ts";
import { EXECUTOR_STEP_CAP } from "../../src/core/types.ts";
import type { OrchestratorConfigFile, WorkspaceOverride } from "../../src/core/types.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

/** A valid pre-WP-06 document: neither new leaf is present. */
function legacyFile(): Record<string, unknown> {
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

function withField(base: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> {
  return { ...base, [key]: value };
}

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-orchestrator-wp06-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// 1. Legacy files without the new keys fall back to the defaults
// ---------------------------------------------------------------------------

test("a pre-WP-06 file parses with the two new leaves defaulted", () => {
  const legacy = legacyFile();
  const parsed = parseOrchestratorConfigFile(legacy);
  assert.ok(parsed);
  assert.equal(parsed.askStyle, "");
  assert.deepEqual(parsed.plannerExtraTools, []);
  assert.equal(isOrchestratorConfigFile(legacy), true);
  assert.equal(DEFAULT_ORCHESTRATOR_CONFIG.askStyle, "");
  assert.deepEqual(DEFAULT_ORCHESTRATOR_CONFIG.plannerExtraTools, []);
});

test("resolveEffectiveConfig defaults the new leaves for a pre-WP-06 file", () => {
  const effective = resolveEffectiveConfig(
    parseOrchestratorConfigFile(legacyFile()) as OrchestratorConfigFile,
    "/repo/proj",
  );
  assert.equal(effective.askStyle, "");
  assert.deepEqual(effective.plannerExtraTools, []);
  assert.equal(effective.sources.askStyle, "global");
  assert.equal(effective.sources.plannerExtraTools, "global");
});

// ---------------------------------------------------------------------------
// 2. Illegal values degrade that leaf only (strict reject + normalize + warn)
// ---------------------------------------------------------------------------

test("an illegal askStyle rejects the strict guard and degrades to '' in normalize", () => {
  const bad = withField(legacyFile(), "askStyle", 42);
  assert.equal(parseOrchestratorConfigFile(bad), null);
  assert.equal(isOrchestratorConfigFile(bad), false);

  const normalized = normalizeOrchestratorConfigFile(bad);
  assert.equal(normalized.askStyle, "");
  // Every other field survives (M2).
  assert.deepEqual(normalized.planner, { provider: "anthropic", model: "opus", effort: "high" });
  assert.deepEqual(normalized.executor, { provider: "anthropic", model: "sonnet", effort: "low" });
  assert.equal(normalized.executorStepCap, 30);
  assert.equal(normalized.enabled, true);
});

test("an illegal plannerExtraTools rejects the strict guard and degrades to []", () => {
  for (const bad of [
    withField(legacyFile(), "plannerExtraTools", ["ok", 3]),
    withField(legacyFile(), "plannerExtraTools", "read"),
    withField(legacyFile(), "plannerExtraTools", {}),
  ]) {
    assert.equal(parseOrchestratorConfigFile(bad), null);
    const normalized = normalizeOrchestratorConfigFile(bad);
    assert.deepEqual(normalized.plannerExtraTools, []);
    assert.equal(normalized.askStyle, "");
    assert.deepEqual(normalized.planner, { provider: "anthropic", model: "opus", effort: "high" });
    assert.equal(normalized.toolFailThreshold, 2);
  }
});

test("ConfigStore degrades an illegal new leaf and warns while keeping the rest", (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  const raw = JSON.stringify(withField(legacyFile(), "askStyle", 7));
  writeFileSync(configPath, raw);

  const loaded = store.load();
  assert.equal(loaded.config.askStyle, "");
  assert.deepEqual(loaded.config.plannerExtraTools, []);
  assert.equal(loaded.config.executorStepCap, 30);
  assert.deepEqual(loaded.config.planner, { provider: "anthropic", model: "opus", effort: "high" });
  assert.ok(loaded.warning);
  assert.match(String(loaded.warning), /other valid settings were kept/i);
  assert.equal(readFileSync(configPath, "utf8"), raw);
  assert.equal(readdirSync(dir).filter((name) => name.includes(".corrupt-")).length, 0);
});

test("an illegal workspace override leaf drops only that override in normalize", () => {
  const file = withField(legacyFile(), "workspaces", {
    "/good": { askStyle: "none" } satisfies WorkspaceOverride,
    "/bad": { askStyle: 1 },
    "/tools": { plannerExtraTools: ["ok", null] },
  });
  assert.equal(parseOrchestratorConfigFile(file), null);
  const normalized = normalizeOrchestratorConfigFile(file);
  assert.deepEqual(Object.keys(normalized.workspaces).sort(), ["/good"]);
  assert.equal(normalized.workspaces["/good"]?.askStyle, "none");
  assert.equal(normalized.workspaces["/good"]?.plannerExtraTools, undefined);
});

// ---------------------------------------------------------------------------
// 3. Workspace override semantics
// ---------------------------------------------------------------------------

function fileWithWorkspace(workspace: WorkspaceOverride): OrchestratorConfigFile {
  return parseOrchestratorConfigFile({
    ...legacyFile(),
    plannerExtraTools: ["ctx7", "grep"],
    askStyle: "none",
    workspaces: { "/repo/proj": workspace },
  }) as OrchestratorConfigFile;
}

test("a non-empty workspace askStyle wins; an empty one counts as unconfigured", () => {
  const overridden = resolveEffectiveConfig(
    fileWithWorkspace({ askStyle: "review-first" }),
    "/repo/proj",
  );
  assert.equal(overridden.askStyle, "review-first");
  assert.equal(overridden.sources.askStyle, "workspace");

  const empty = resolveEffectiveConfig(fileWithWorkspace({ askStyle: "" }), "/repo/proj");
  assert.equal(empty.askStyle, "none");
  assert.equal(empty.sources.askStyle, "global");
  assert.equal(empty.hasWorkspaceOverride, true);
});

test("a workspace plannerExtraTools key replaces the global list, including []", () => {
  const replaced = resolveEffectiveConfig(
    fileWithWorkspace({ plannerExtraTools: ["serena"] }),
    "/repo/proj",
  );
  assert.deepEqual(replaced.plannerExtraTools, ["serena"]);
  assert.equal(replaced.sources.plannerExtraTools, "workspace");

  const cleared = resolveEffectiveConfig(fileWithWorkspace({ plannerExtraTools: [] }), "/repo/proj");
  assert.deepEqual(cleared.plannerExtraTools, []);
  assert.equal(cleared.sources.plannerExtraTools, "workspace");

  const untouched = resolveEffectiveConfig(fileWithWorkspace({ enabled: false }), "/repo/proj");
  assert.deepEqual(untouched.plannerExtraTools, ["ctx7", "grep"]);
  assert.equal(untouched.sources.plannerExtraTools, "global");
});

test("workspaceScoped:false ignores the workspace layer for both new leaves", () => {
  const file = fileWithWorkspace({ askStyle: "review-first", plannerExtraTools: ["serena"] });
  const scopedOff = { ...file, workspaceScoped: false };
  const effective = resolveEffectiveConfig(scopedOff, "/repo/proj");
  assert.equal(effective.askStyle, "none");
  assert.deepEqual(effective.plannerExtraTools, ["ctx7", "grep"]);
  assert.equal(effective.hasWorkspaceOverride, false);
  assert.equal(effective.sources.askStyle, "global");
  assert.equal(effective.sources.plannerExtraTools, "global");
});

// ---------------------------------------------------------------------------
// 4. Scope patching: null reverts and prune keeps the explicit []
// ---------------------------------------------------------------------------

test("a null patch restores the built-in defaults on the global layer", () => {
  const file = parseOrchestratorConfigFile({
    ...legacyFile(),
    askStyle: "none",
    plannerExtraTools: ["ctx7"],
  }) as OrchestratorConfigFile;
  const patched = applyScopePatch(file, "global", "", { askStyle: null, plannerExtraTools: null });
  assert.equal(patched.askStyle, "");
  assert.deepEqual(patched.plannerExtraTools, []);
});

test("a null patch deletes the workspace leaf so the global layer shows through", () => {
  const file = fileWithWorkspace({ askStyle: "review-first", plannerExtraTools: [] });
  const patched = applyScopePatch(file, "workspace", "/repo/proj/", {
    askStyle: null,
    plannerExtraTools: null,
  });
  // Both leaves deleted leaves the override empty, so the key itself is gone.
  assert.equal(patched.workspaces["/repo/proj"], undefined);
  const effective = resolveEffectiveConfig(patched, "/repo/proj");
  assert.equal(effective.askStyle, "none");
  assert.deepEqual(effective.plannerExtraTools, ["ctx7", "grep"]);
});

test("prune keeps an explicit workspace [] against a non-empty global list", () => {
  const file = fileWithWorkspace({ plannerExtraTools: [] });
  // Any unrelated global edit re-prunes every workspace override.
  const patched = applyScopePatch(file, "global", "", { toolFailThreshold: 5 });
  const override = patched.workspaces["/repo/proj"];
  assert.ok(override);
  assert.deepEqual(override.plannerExtraTools, []);
  assert.deepEqual(resolveEffectiveConfig(patched, "/repo/proj").plannerExtraTools, []);

  // An equal [] (global also []) is redundant and may be pruned away.
  const redundant = applyScopePatch(fileWithWorkspace({ plannerExtraTools: [] }), "global", "", {
    plannerExtraTools: [],
  });
  assert.equal(redundant.workspaces["/repo/proj"], undefined);
});

test("workspace patches write the new leaves under the normalized key", () => {
  const file = parseOrchestratorConfigFile(legacyFile()) as OrchestratorConfigFile;
  const patched = applyScopePatch(file, "workspace", "/repo/proj/", {
    askStyle: "review-first",
    plannerExtraTools: ["serena"],
  });
  const override = patched.workspaces["/repo/proj"];
  assert.ok(override);
  assert.equal(override.askStyle, "review-first");
  assert.deepEqual(override.plannerExtraTools, ["serena"]);
});

// ---------------------------------------------------------------------------
// 5. executorStepCap default changed by WP-06c: 0 = unlimited (after C-06)
// ---------------------------------------------------------------------------

test("executorStepCap boundaries and default match the WP-06c state", () => {
  assert.deepEqual(EXECUTOR_STEP_CAP, { min: 0, max: 500, default: 0 });
  assert.equal(DEFAULT_ORCHESTRATOR_CONFIG.executorStepCap, 0);
});

test("executorStepCap: 0 is legal (unlimited) and below 0 falls back to the default", () => {
  const zero = withField(legacyFile(), "executorStepCap", 0);
  const parsedZero = parseOrchestratorConfigFile(zero);
  assert.ok(parsedZero);
  assert.equal(parsedZero.executorStepCap, 0);

  const below = withField(legacyFile(), "executorStepCap", -1);
  assert.equal(parseOrchestratorConfigFile(below), null);
  const normalized = normalizeOrchestratorConfigFile(below);
  assert.equal(normalized.executorStepCap, EXECUTOR_STEP_CAP.default);
  assert.equal(normalized.executorStepCap, 0);

  const workspaceBelow = parseOrchestratorConfigFile(
    withField(legacyFile(), "workspaces", { "/repo": { executorStepCap: -1 } }),
  );
  assert.equal(workspaceBelow, null);

  const effective = resolveEffectiveConfig(normalizeOrchestratorConfigFile(zero), "/repo/proj");
  const validation = validateEffectiveConfig(effective);
  assert.equal(validation.valid, true);
  assert.equal(effective.executorStepCap, 0);
});
