/**
 * Integration tests for the 0.2.0 features over `MockPiHarness`:
 *
 * 1. A named combo (`/orchestrator on glm`) registers the
 *    `orchestrator-glm` virtual model, switches to it, and the router
 *    resolves the combo's routes while the role entry records the combo's
 *    planner selection.
 * 2. The decision layer defaults to OFF: a full planner→executor→review
 *    round performs ZERO classify calls even when the host registry would
 *    answer.
 */

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { ENTRY_ROLE } from "../../src/core/types.ts";
import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { createOrchestratorExtension } from "../../index.ts";
import {
  createMockPiHarness,
  DEFAULT_EXECUTOR_MODEL,
  DEFAULT_PLANNER_MODEL,
  type MockPiHarness,
} from "./harness.ts";

const disposables: MockPiHarness[] = [];

function harnessWithConfig(config: Partial<OrchestratorConfigFile>): MockPiHarness {
  const harness = createMockPiHarness({ cwd: "/repo" });
  disposables.push(harness);
  const base = JSON.parse(harness.readConfigForTest()) as OrchestratorConfigFile;
  harness.writeConfig({ ...base, ...config });
  harness.loadExtensionForTest();
  return harness;
}

after(() => {
  for (const harness of disposables) harness.dispose();
  disposables.length = 0;
});

function roleEntries(harness: MockPiHarness): { role: unknown; reason: unknown; selection: unknown }[] {
  return harness
    .getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === ENTRY_ROLE)
    .map((entry) => {
      const data = entry.data as Record<string, unknown> | undefined;
      return {
        role: data?.role,
        reason: data?.reason,
        selection: data?.selection,
      };
    });
}

describe("named combos end to end", () => {
  test("/orchestrator on glm switches to the combo virtual model and routes by it", async () => {
    const harness = harnessWithConfig({
      combos: {
        glm: {
          planner: { provider: DEFAULT_PLANNER_MODEL.provider, model: DEFAULT_PLANNER_MODEL.id, effort: "high" },
          executor: { provider: DEFAULT_EXECUTOR_MODEL.provider, model: DEFAULT_EXECUTOR_MODEL.id, effort: "low" },
        },
      },
    });

    await harness.dispatchSessionStart();

    // The combo virtual model is registered after the capacity sync.
    assert.equal(
      harness.findModel("orchestrator", "orchestrator-glm")?.virtual,
      true,
      "orchestrator-glm must be registered as a virtual model",
    );

    await harness.runCommand("orchestrator", "on glm");
    assert.equal(harness.currentModelModel?.id, "orchestrator-glm");

    // The role entry records the combo's planner selection.
    const activate = roleEntries(harness).at(-1);
    assert.equal(activate?.role, "planner");
    assert.equal(activate?.reason, "activate");
    assert.deepEqual(activate?.selection, {
      provider: DEFAULT_PLANNER_MODEL.provider,
      model: DEFAULT_PLANNER_MODEL.id,
      effort: "high",
    });

    // The router resolves the combo routes per target role.
    const request = {
      model: harness.findModel("orchestrator", "orchestrator-glm"),
      thinkingLevel: "medium",
      reason: "user",
      messages: [],
    };
    const route = (await harness.routeVirtualModelForTest(request)) as
      | { model: { id: string }; thinkingLevel: string }
      | undefined;
    assert.equal(route?.model.id, DEFAULT_PLANNER_MODEL.id);
    assert.equal(route?.thinkingLevel, "high");

    // An unknown combo reports the usable names instead of switching.
    await harness.runCommand("orchestrator", "on nope");
    assert.ok(
      harness.notifications.some((n) => n.message.includes("Unknown combination") && n.message.includes("glm")),
    );
    assert.equal(harness.currentModelModel?.id, "orchestrator-glm");
  });
});

describe("decision layer off = zero outbound calls", () => {
  test("a full planner→executor→review round makes zero classify calls by default", async () => {
    const harness = harnessWithConfig({});
    let classifyCalls = 0;
    // The mock registry would answer every classify; with the layer off it
    // must never be reached through the extension's caller.
    harness.injectClassifierForTest({
      findOfType: () => ({ id: "jev-latest", provider: "typesafe" }) as never,
      classify: async () => {
        classifyCalls += 1;
        return {
          api: "typesafe-system-one",
          provider: "typesafe",
          model: "jev-latest",
          answers: {
            kind: { type: "choice", choice: "request", confidence: 0.9 },
          },
          stopReason: "stop",
          timestamp: 0,
        } as never;
      },
    });

    await harness.dispatchSessionStart();
    await harness.runCommand("orchestrator", "on");

    // Planner first pass over a user turn.
    await harness.dispatchBeforeAgentStart("user", "fix the bug");
    await harness.dispatchAgentStart();
    await harness.dispatchTurnStart();

    // Handoff: the planner hands the plan to the executor.
    const handoffTool = harness.getRegisteredTool("orchestrator_handoff");
    assert.ok(handoffTool, "the handoff tool must be registered");
    const execute = handoffTool.definition.execute as (
      toolCallId: string,
      params: unknown,
      signal: unknown,
      onUpdate: unknown,
      ctx: unknown,
    ) => Promise<unknown>;
    assert.equal(typeof execute, "function");
    await execute(
      "handoff-1",
      { plan: "# Plan\n## Goal\nx\n## Steps\n1. do\n## Acceptance criteria\n- ok\n## Proof\nnone" },
      undefined,
      undefined,
      harness.getToolContext(),
    );

    // Executor phase: steps and a final report.
    await harness.dispatchTurnEnd({ outcome: "completed", turnIndex: 0 });
    await harness.dispatchAgentStart();
    await harness.dispatchTurnStart();
    await harness.dispatchMessageEnd({
      role: "assistant",
      stopReason: "stop",
      timestamp: new Date().toISOString(),
      content: [{ type: "text", text: "Done: fixed and verified." }],
    });

    // Executor -> review boundary.
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    await harness.dispatchAgentSettled();

    assert.equal(
      classifyCalls,
      0,
      "decision layer OFF must make zero outbound classify calls",
    );

    // Status reports the off decision line.
    await harness.runCommand("orchestrator", "status");
    assert.ok(
      harness.notifications.some((n) => n.message.includes("decision: off")),
      "the status must show `decision: off` when the layer is off",
    );
  });
});
