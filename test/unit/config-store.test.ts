import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_ORCHESTRATOR_CONFIG } from "../../src/core/schema.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

/** Minimal strict-valid file: every field legal, WP-06 leaves added per test. */
function strictBase(): Record<string, unknown> {
  return {
    ...DEFAULT_ORCHESTRATOR_CONFIG,
    planner: { provider: "anthropic", model: "opus", effort: "high" },
    executor: { provider: "anthropic", model: "sonnet", effort: "low" },
    workspaces: {},
  };
}

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-orchestrator-wp06b-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// WP-06b: dropped invalid plannerExtraTools names are named in the warning
// ---------------------------------------------------------------------------

test("ConfigStore warns when strict-valid plannerExtraTools carries invalid names and keeps other fields", (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  const source: Record<string, unknown> = {
    ...strictBase(),
    plannerExtraTools: ["planner.read", "bad name", "", "x".repeat(129)],
  };
  writeFileSync(configPath, JSON.stringify(source));

  const loaded = store.load();
  assert.equal(loaded.warning, "Dropped 3 invalid plannerExtraTools entries; see /orchestrator status.");
  // The strict file is kept as-is; dropping happens at use time, not on load.
  assert.deepEqual(loaded.config.plannerExtraTools, source.plannerExtraTools);
  assert.deepEqual(loaded.config.planner, source.planner);
  assert.deepEqual(loaded.config.executor, source.executor);
  assert.equal(loaded.config.executorStepCap, DEFAULT_ORCHESTRATOR_CONFIG.executorStepCap);
  assert.equal(loaded.config.enabled, true);
  // Strict-valid file: no corrupt backup, no degradation sentence.
  assert.equal(readdirSync(dir).filter((name) => name.includes(".corrupt-")).length, 0);
  assert.doesNotMatch(String(loaded.warning), /Invalid field\(s\)/);
});

test("ConfigStore uses the singular wording for exactly one dropped plannerExtraTools name", (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  writeFileSync(configPath, JSON.stringify({ ...strictBase(), plannerExtraTools: ["ok", "has space"] }));

  const loaded = store.load();
  assert.equal(loaded.warning, "Dropped 1 invalid plannerExtraTools entry; see /orchestrator status.");
});

test("ConfigStore does not warn when plannerExtraTools is fully valid", (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  writeFileSync(configPath, JSON.stringify({ ...strictBase(), plannerExtraTools: ["tool.a", "tool.b"] }));

  const loaded = store.load();
  assert.equal(loaded.warning, undefined);
  assert.deepEqual(loaded.config.plannerExtraTools, ["tool.a", "tool.b"]);
});

test("ConfigStore still yields the invalid-config warning on a syntax error", (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  writeFileSync(configPath, "{ not json");

  const loaded = store.load();
  assert.match(String(loaded.warning), /^Invalid pi-orchestrator\.json;/);
  assert.deepEqual(loaded.config, DEFAULT_ORCHESTRATOR_CONFIG);
  assert.equal(readdirSync(dir).filter((name) => name.includes(".corrupt-")).length, 1);
});

test("degradation warning names illegal askStyle and plannerExtraTools leaves", (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "pi-orchestrator.json");
  const store = new ConfigStore(configPath);
  const source = { ...strictBase(), askStyle: 7, plannerExtraTools: ["ok", 9] };
  writeFileSync(configPath, JSON.stringify(source));

  const loaded = store.load();
  assert.equal(loaded.config.askStyle, "");
  assert.deepEqual(loaded.config.plannerExtraTools, []);
  assert.equal(loaded.config.executorStepCap, DEFAULT_ORCHESTRATOR_CONFIG.executorStepCap);
  assert.ok(loaded.warning);
  assert.match(String(loaded.warning), /: askStyle, plannerExtraTools\./);
  assert.match(String(loaded.warning), /other valid settings were kept/i);
  assert.equal(readdirSync(dir).filter((name) => name.includes(".corrupt-")).length, 0);
});
