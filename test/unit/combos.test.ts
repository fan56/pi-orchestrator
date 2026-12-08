/**
 * Unit tests for named combinations and the 0.2.0 config keys:
 * the strict combos guard, `comboValuesOf` resolution, usable-name
 * filtering, the global decision-leaf patch path and the decision-minimal
 * diff from the overlay draft.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  applyScopePatch,
  comboValuesOf,
  resolveEffectiveConfig,
  usableComboNames,
  validateEffectiveConfig,
} from "../../src/core/config-model.ts";
import { normalizeOrchestratorConfigFile, parseOrchestratorConfigFile, asCombosDict } from "../../src/core/schema.ts";
import { buildConfigDraft, draftToPatch } from "../../src/tui/config-overlay.ts";

function file(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    enabled: true,
    workspaceScoped: true,
    planner: { provider: "anthropic", model: "claude-opus-4-6", effort: "high" },
    executor: { provider: "openai", model: "gpt-5", effort: "low" },
    executorStepCap: 30,
    toolFailThreshold: 2,
    maxReviewRounds: 10,
    workspaces: {},
    ...overrides,
  };
}

const GLM = {
  planner: { provider: "zai", model: "glm-5.4", effort: "high" },
  executor: { provider: "minimax-cn", model: "m3", effort: "" },
};

describe("asCombosDict guard", () => {
  test("accepts a well-formed dict and normalizes routes", () => {
    const parsed = asCombosDict({ glm: GLM });
    assert.ok(parsed);
    assert.deepEqual(parsed["glm"]?.planner, { provider: "zai", model: "glm-5.4", effort: "high" });
  });

  test("rejects the reserved name, bad patterns and malformed routes", () => {
    assert.equal(asCombosDict({ orchestrator: GLM }), null);
    assert.equal(asCombosDict({ "Bad_Name": GLM }), null);
    assert.equal(asCombosDict({ "": GLM }), null);
    assert.equal(asCombosDict({ glm: { planner: { provider: "", model: "", effort: "" } } }), null);
    assert.equal(asCombosDict("nope"), null);
    assert.equal(asCombosDict(undefined), null);
    // A 32-char name is fine; 33 is not.
    assert.notEqual(asCombosDict({ ["a".repeat(32)]: GLM }), null);
    assert.equal(asCombosDict({ ["a".repeat(33)]: GLM }), null);
  });

  test("the strict file parser rejects a file with an illegal combos dict", () => {
    assert.equal(parseOrchestratorConfigFile(file({ combos: { orchestrator: GLM } })), null);
    // A legal dict parses and lands on the file.
    const parsed = parseOrchestratorConfigFile(file({ combos: { glm: GLM } }));
    assert.ok(parsed);
    assert.deepEqual(parsed.combos?.["glm"]?.executor, GLM.executor);
    // Absent combos on a 0.1.x file still parses with the default {}.
    const legacy = parseOrchestratorConfigFile(file());
    assert.deepEqual(legacy?.combos, {});
  });

  test("normalize fills every decision default for a legacy file", () => {
    const normalized = normalizeOrchestratorConfigFile(file());
    assert.equal(normalized.quotaEnabled, false);
    assert.equal(normalized.decisionEnabled, false);
    assert.equal(normalized.decisionTimeoutMs, 3000);
    assert.equal(normalized.decisionReviewMode, "hint");
    assert.equal(normalized.decisionLogRetentionDays, 7);
  });
});

describe("comboValuesOf", () => {
  test("default id reads the top-level routes; named id reads the combo", () => {
    const cfg = resolveEffectiveConfig(normalizeOrchestratorConfigFile(file({ combos: { glm: GLM } })), "/w");
    const def = comboValuesOf(cfg, "orchestrator");
    assert.deepEqual(def?.planner, { provider: "anthropic", model: "claude-opus-4-6", effort: "high" });
    const named = comboValuesOf(cfg, "orchestrator-glm");
    assert.deepEqual(named?.planner, { provider: "zai", model: "glm-5.4", effort: "high" });
    assert.deepEqual(named?.executor, { provider: "minimax-cn", model: "m3", effort: "" });
  });

  test("unknown ids and bare prefixes are undefined", () => {
    const cfg = resolveEffectiveConfig(normalizeOrchestratorConfigFile(file({ combos: { glm: GLM } })), "/w");
    assert.equal(comboValuesOf(cfg, "orchestrator-nope"), undefined);
    assert.equal(comboValuesOf(cfg, "orchestrator-"), undefined);
    assert.equal(comboValuesOf(cfg, "anthropic/x"), undefined);
  });

  test("a workspace override folds into the default combo but never into named ones", () => {
    const cfg = resolveEffectiveConfig(
      normalizeOrchestratorConfigFile(
        file({ combos: { glm: GLM }, workspaces: { "/w": { executorStepCap: 50, planner: { effort: "low" } } } }),
      ),
      "/w",
    );
    assert.equal(comboValuesOf(cfg, "orchestrator")?.planner.effort, "low");
    // Named combos share global switches/thresholds but carry their own routes.
    assert.equal(comboValuesOf(cfg, "orchestrator-glm")?.planner.effort, "high");
    // Thresholds are global for both.
    assert.equal(cfg.executorStepCap, 50);
  });
});

describe("usableComboNames / validateEffectiveConfig", () => {
  test("filters incomplete and same-route combos; sorts alphabetically", () => {
    const cfg = resolveEffectiveConfig(
      normalizeOrchestratorConfigFile(
        file({
          combos: {
            zeta: GLM,
            beta: GLM,
            broken: { planner: { provider: "", model: "", effort: "" }, executor: GLM.executor },
            same: { planner: GLM.planner, executor: GLM.planner },
          },
        }),
      ),
      "/w",
    );
    assert.deepEqual(usableComboNames(cfg), ["beta", "zeta"]);
    const validation = validateEffectiveConfig(cfg);
    assert.equal(validation.valid, false);
    assert.ok(validation.errors.some(e => e.field.startsWith("combos.broken")));
    assert.ok(validation.errors.some(e => e.field === "combos.same"));
  });
});

describe("applyScopePatch decision leaves", () => {
  const keys = [
    "quotaEnabled",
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

  test("null restores the built-in default; undefined keeps the file value", () => {
    const base = normalizeOrchestratorConfigFile(
      file({ quotaEnabled: true, decisionTimeoutMs: 5000, decisionBackend: "opencode-go" }),
    );
    const patched = applyScopePatch(base, "global", "", { decisionTimeoutMs: null, quotaEnabled: null });
    assert.equal(patched.quotaEnabled, false);
    assert.equal(patched.decisionTimeoutMs, 3000);
    assert.equal(patched.decisionBackend, "opencode-go"); // untouched
    assert.equal(patched.decisionEnabled, false);
    assert.ok(keys.every(k => k in patched));
  });

  test("concrete values land on the global layer", () => {
    const base = normalizeOrchestratorConfigFile(file());
    const patched = applyScopePatch(base, "global", "", {
      decisionEnabled: true,
      decisionClassify: true,
      decisionBackend: "opencode-go",
      decisionModel: "gemini-decision-1",
      decisionReviewMode: "gate",
      decisionReviewThreshold: 0.8,
      decisionLogRetentionDays: 14,
    });
    assert.equal(patched.decisionEnabled, true);
    assert.equal(patched.decisionClassify, true);
    assert.equal(patched.decisionBackend, "opencode-go");
    assert.equal(patched.decisionModel, "gemini-decision-1");
    assert.equal(patched.decisionReviewMode, "gate");
    assert.equal(patched.decisionReviewThreshold, 0.8);
    assert.equal(patched.decisionLogRetentionDays, 14);
  });

  test("workspace patches ignore the global-only leaves", () => {
    const base = normalizeOrchestratorConfigFile(file());
    const patched = applyScopePatch(base, "workspace", "/w", { decisionEnabled: true, enabled: false });
    assert.equal(patched.decisionEnabled, false); // unchanged globally
    assert.deepEqual(patched.workspaces["/w"], { enabled: false });
  });
});

describe("draftToPatch decision minimal diff", () => {
  test("emits null when reverted to the default, concrete value when changed", () => {
    const base = normalizeOrchestratorConfigFile(
      file({ decisionEnabled: true, decisionClassify: true, decisionTimeoutMs: 5000 }),
    );
    const draft = buildConfigDraft(base, "global", "/w");
    // Unchanged leaves emit nothing.
    const untouched = draftToPatch(draft, "global");
    assert.equal(untouched.decisionEnabled, undefined);
    assert.equal(untouched.decisionTimeoutMs, undefined);
    // Flip two leaves: enabled back to default (null), classify off —
    // false IS the default, so both revert as null.
    const flipped = {
      ...draft,
      values: { ...draft.values, decisionEnabled: false, decisionClassify: false, quotaEnabled: true },
    };
    const patch = draftToPatch(flipped, "global");
    assert.equal(patch.decisionEnabled, null);
    assert.equal(patch.decisionClassify, null);
    assert.equal(patch.quotaEnabled, true);
  });

  test("combos bypass the patch: the draft carries the dict wholesale", () => {
    const base = normalizeOrchestratorConfigFile(file({ combos: { glm: GLM } }));
    const draft = buildConfigDraft(base, "global", "/w");
    // No leaf changes -> empty patch even though combos exist.
    assert.deepEqual(draftToPatch(draft, "global"), {});
    // A leaf change does not mention combos.
    const flipped = { ...draft, values: { ...draft.values, quotaEnabled: true } };
    const patch = draftToPatch(flipped, "global");
    assert.equal(patch.quotaEnabled, true);
    assert.equal("combos" in patch, false);
  });
});
