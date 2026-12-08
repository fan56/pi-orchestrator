/**
 * Unit tests for `syncVirtualModelCapacity` combo lifecycle guards
 * (oldfox review A1/B5/B6 regression):
 *
 * - A1: a stale combo that is the CURRENTLY routed `ctx.model` must NOT be
 *   unregistered (the next host request would throw and end the run).
 * - B6: when the host lacks `unregisterVirtualModel` (pi < 1.8.0) or the
 *   call throws, the id stays in `registeredComboIds` for a later retry.
 * - B5: adding a fresh combo must not re-register the DEFAULT virtual model.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeOrchestratorConfigFile } from "../../src/core/schema.ts";
import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";
import { syncVirtualModelCapacity, isVirtualModel } from "../../src/runtime/virtual-model.ts";
import { VIRTUAL_MODEL_ID } from "../../src/core/config-model.ts";
import type { ConfigStore } from "../../src/infra/config-store.ts";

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
const KIMI = {
  planner: { provider: "zai", model: "kimi-3", effort: "high" },
  executor: { provider: "minimax-cn", model: "m3", effort: "low" },
};

const PHYSICAL = {
  provider: "anthropic",
  id: "claude-opus-4-6",
  name: "claude",
  api: "anthropic-messages",
  contextWindow: 200_000,
  maxTokens: 32_000,
} as unknown as Parameters<typeof Object>[0];

function fakeRegistry() {
  return {
    find: () => PHYSICAL,
    getAvailable: () => [PHYSICAL],
    hasConfiguredAuth: () => true,
  };
}

function storeWith(config: Record<string, unknown>): ConfigStore {
  return {
    load: () => ({
      config: normalizeOrchestratorConfigFile(config as unknown as OrchestratorConfigFile),
      revision: null,
      warning: null,
    }),
  } as unknown as ConfigStore;
}

interface Harness {
  registered: { id?: unknown }[];
  unregisterCalls: [string, string][];
  pi: ExtensionAPI;
  ctx(model: unknown): ExtensionContext;
}

function harnessWith(config: Record<string, unknown>, options: { withUnregister: boolean } = { withUnregister: true }): Harness {
  const registered: { id?: unknown }[] = [];
  const unregisterCalls: [string, string][] = [];
  const pi = {
    registerVirtualModel: (definition: unknown) => {
      registered.push(definition as { id?: unknown });
    },
    ...(options.withUnregister
      ? {
          unregisterVirtualModel: (provider: string, id: string) => {
            unregisterCalls.push([provider, id]);
          },
        }
      : {}),
  } as unknown as ExtensionAPI;
  const registry = fakeRegistry();
  const runtime = createSessionRuntime({ configStore: storeWith(config) });
  const harness: Harness = {
    registered,
    unregisterCalls,
    pi,
    ctx: (model: unknown) =>
      ({ modelRegistry: registry, model, cwd: "/w" }) as unknown as ExtensionContext,
  };
  // Bind sync to this runtime.
  (harness as unknown as { runtime: unknown }).runtime = runtime;
  return harness;
}

function syncWithRuntime(h: Harness, runtime: ReturnType<typeof createSessionRuntime>, model: unknown): boolean {
  return syncVirtualModelCapacity(h.pi, runtime, h.ctx(model));
}

describe("syncVirtualModelCapacity combo guards", () => {
  test("first sync registers default + combos; an unchanged second sync is a no-op", () => {
    const h = harnessWith(file({ combos: { glm: GLM } }));
    const runtime = createSessionRuntime({ configStore: storeWith(file({ combos: { glm: GLM } })) });
    assert.equal(syncWithRuntime(h, runtime, PHYSICAL), true);
    assert.deepEqual([...runtime.registeredComboIds], ["orchestrator-glm"]);
    const defaultCalls = h.registered.filter((d) => d.id === VIRTUAL_MODEL_ID).length;
    assert.equal(defaultCalls, 1);
    assert.equal(h.registered.filter((d) => d.id === "orchestrator-glm").length, 1);
    // No change → false, zero registrations, zero unregistrations.
    assert.equal(syncWithRuntime(h, runtime, PHYSICAL), false);
    assert.equal(h.registered.length, 2);
    assert.equal(h.unregisterCalls.length, 0);
  });

  test("B5: a fresh combo does NOT re-register the default virtual model", () => {
    const base = file({ combos: { glm: GLM } });
    const grown = file({ combos: { glm: GLM, kimi: KIMI } });
    const h = harnessWith(base);
    const runtime = createSessionRuntime({ configStore: storeWith(base) });
    syncWithRuntime(h, runtime, PHYSICAL);
    const callsBefore = h.registered.length;
    const defaultCallsBefore = h.registered.filter((d) => d.id === VIRTUAL_MODEL_ID).length;
    // Config gains a second combo (same physical routes → capacity unchanged).
    (runtime as unknown as { configStore: ConfigStore }).configStore = storeWith(grown);
    assert.equal(syncWithRuntime(h, runtime, PHYSICAL), true);
    assert.deepEqual([...runtime.registeredComboIds].sort(), ["orchestrator-glm", "orchestrator-kimi"]);
    const newCalls = h.registered.slice(callsBefore);
    assert.equal(
      newCalls.filter((d) => d.id === VIRTUAL_MODEL_ID).length,
      0,
      "a fresh combo must not trigger a default-model re-registration",
    );
    assert.equal(newCalls.filter((d) => d.id === "orchestrator-kimi").length, 1);
    assert.equal(h.registered.filter((d) => d.id === VIRTUAL_MODEL_ID).length, defaultCallsBefore);
  });

  test("A1: deleting the ACTIVE combo skips its unregister and keeps the id", () => {
    const withCombo = file({ combos: { glm: GLM } });
    const withoutCombo = file({});
    const h = harnessWith(withCombo);
    const runtime = createSessionRuntime({ configStore: storeWith(withCombo) });
    syncWithRuntime(h, runtime, PHYSICAL);
    const active = { provider: "orchestrator", id: "orchestrator-glm", api: "pi-virtual" };
    assert.equal(isVirtualModel(active), true);
    // Config no longer has the combo; the session still routes through it.
    (runtime as unknown as { configStore: ConfigStore }).configStore = storeWith(withoutCombo);
    assert.equal(syncWithRuntime(h, runtime, active), true);
    assert.equal(
      h.unregisterCalls.length,
      0,
      "the currently routed combo must never be unregistered",
    );
    assert.ok(
      runtime.registeredComboIds.has("orchestrator-glm"),
      "the active combo id must stay registered for the next sync retry",
    );
    // A later sync once the model moved away performs the unregister.
    (runtime as unknown as { configStore: ConfigStore }).configStore = storeWith(withoutCombo);
    syncWithRuntime(h, runtime, PHYSICAL);
    assert.deepEqual(h.unregisterCalls, [["orchestrator", "orchestrator-glm"]]);
    assert.equal(runtime.registeredComboIds.has("orchestrator-glm"), false);
  });

  test("B6: a missing unregister API keeps the id registered", () => {
    const withCombo = file({ combos: { glm: GLM } });
    const withoutCombo = file({});
    const h = harnessWith(withCombo, { withUnregister: false });
    const runtime = createSessionRuntime({ configStore: storeWith(withCombo) });
    syncWithRuntime(h, runtime, PHYSICAL);
    (runtime as unknown as { configStore: ConfigStore }).configStore = storeWith(withoutCombo);
    assert.equal(syncWithRuntime(h, runtime, PHYSICAL), true);
    assert.ok(runtime.registeredComboIds.has("orchestrator-glm"), "pi < 1.8.0 must retain the id");
  });

  test("B6: a throwing unregister keeps the id registered", () => {
    const withCombo = file({ combos: { glm: GLM } });
    const withoutCombo = file({});
    const registered: unknown[] = [];
    const pi = {
      registerVirtualModel: (definition: unknown) => {
        registered.push(definition);
      },
      unregisterVirtualModel: () => {
        throw new Error("host exploded");
      },
    } as unknown as ExtensionAPI;
    const runtime = createSessionRuntime({ configStore: storeWith(withCombo) });
    const ctx = { modelRegistry: fakeRegistry(), model: PHYSICAL, cwd: "/w" } as unknown as ExtensionContext;
    syncVirtualModelCapacity(pi, runtime, ctx);
    (runtime as unknown as { configStore: ConfigStore }).configStore = storeWith(withoutCombo);
    assert.equal(syncVirtualModelCapacity(pi, runtime, ctx), true);
    assert.ok(runtime.registeredComboIds.has("orchestrator-glm"), "a failed unregister must retain the id");
  });
});
