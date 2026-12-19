/**
 * Layer 2 — self-tests for the harness dual-host simulation semantics
 * (design §3.1 / §8 C-02). Each test proves a new switch actually changes
 * the simulated host behaviour:
 *   - `dispatchInput` fires the pre-expansion `input` event and resolves
 *     with the LAST handler's result, without starting a run;
 *   - `turnEndMemoryOnly` keeps turn_end drafts out of
 *     `restartFromPersisted()` (durable never persists them); without the
 *     option the drafts survive the restart;
 *   - `startRunWithoutBeforeAgentStart()` emits `agent_start` only;
 *   - `runOrder` controls `agent_start` vs the first `context_with_system`.
 *
 * These are pure host-semantics tests: no orchestrator extension is loaded,
 * handlers are registered directly on the mock API.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";

import { createMockPiHarness, type MockPiHarness, type MockSessionEntry } from "./harness.ts";

function customTypeEntries(harness: MockPiHarness, customType: string): MockSessionEntry[] {
  return harness.getBranch().filter((entry) => entry.customType === customType);
}

test("dispatchInput fires the input event and returns the last handler's result", async () => {
  const harness = createMockPiHarness();
  try {
    const seen: InputEvent[] = [];
    harness.pi.on("input", (event: InputEvent): InputEventResult => {
      seen.push(event);
      return { action: "handled" };
    });
    harness.pi.on("input", (): InputEventResult => ({ action: "transform", text: "rewritten" }));

    const result = await harness.dispatchInput({
      text: "/orchestrator status",
      source: "interactive",
      streamingBehavior: "followUp",
    });

    assert.deepEqual(result, { action: "transform", text: "rewritten" });
    // Both handlers ran: the observer pushed the payload, the last handler's
    // transform won the result.
    assert.equal(seen.length, 1);
    assert.equal(seen[0].type, "input");
    assert.equal(seen[0].text, "/orchestrator status");
    assert.equal(seen[0].source, "interactive");
    assert.equal(seen[0].streamingBehavior, "followUp");
    // The `input` event is observed, not a run start: idle is untouched and
    // no `before_agent_start` / `agent_start` was emitted.
    assert.equal(harness.getContext().isIdle(), true);
    assert.ok(!harness.emittedEvents.includes("before_agent_start"));
    assert.ok(!harness.emittedEvents.includes("agent_start"));
  } finally {
    harness.dispose();
  }
});

test("dispatchInput resolves undefined when handlers only observe", async () => {
  const harness = createMockPiHarness();
  try {
    harness.pi.on("input", (): void => undefined);
    const result = await harness.dispatchInput({ text: "hello", source: "rpc" });
    assert.equal(result, undefined);
    // `streamingBehavior` stays absent when idle (undefined), like the host.
    const seen: InputEvent[] = [];
    harness.pi.on("input", (event: InputEvent): void => {
      seen.push(event);
    });
    await harness.dispatchInput({ text: "hello", source: "rpc" });
    assert.equal(seen[0].streamingBehavior, undefined);
  } finally {
    harness.dispose();
  }
});

test("turn_end drafts persist across restartFromPersisted by default", async () => {
  const harness = createMockPiHarness();
  try {
    harness.pi.on("turn_end", () => ({ entries: [{ type: "custom", customType: "test-draft", content: "kept" }] }));

    await harness.dispatchTurnEnd({ outcome: "completed", turnIndex: 0 });
    assert.equal(customTypeEntries(harness, "test-draft").length, 1);

    harness.restartFromPersisted();
    assert.equal(customTypeEntries(harness, "test-draft").length, 1);
  } finally {
    harness.dispose();
  }
});

test("turnEndMemoryOnly keeps drafts in memory only: restartFromPersisted drops them", async () => {
  const harness = createMockPiHarness();
  try {
    const options = { turnEndMemoryOnly: true };
    harness.pi.on("turn_end", () => ({
      entries: [{ type: "custom", customType: "test-draft", content: "ephemeral" }],
    }));

    await harness.dispatchTurnEnd({ outcome: "completed", turnIndex: 0 }, options);
    assert.equal(customTypeEntries(harness, "test-draft").length, 1);

    // A persisted entry appended below the memory-only draft must survive
    // and be re-parented onto the nearest persisted ancestor.
    const before = harness.appendUserMessage("after the turn");
    assert.equal(before.parentId, customTypeEntries(harness, "test-draft")[0].id);

    harness.restartFromPersisted();

    assert.equal(customTypeEntries(harness, "test-draft").length, 0);
    const branch = harness.getBranch();
    assert.equal(branch.length, 1);
    assert.equal(branch[0].id, before.id);
    assert.equal(branch[0].parentId, null);
  } finally {
    harness.dispose();
  }
});

test("startRunWithoutBeforeAgentStart emits agent_start without before_agent_start", async () => {
  const harness = createMockPiHarness();
  try {
    await harness.startRunWithoutBeforeAgentStart();

    assert.ok(harness.emittedEvents.includes("agent_start"));
    assert.ok(!harness.emittedEvents.includes("before_agent_start"));
    // The run started: the host left idle, like durable's queued/resumed runs.
    assert.equal(harness.getContext().isIdle(), false);
  } finally {
    harness.dispose();
  }
});

test("runOrder defaults to start-first: agent_start precedes the first request", async () => {
  const harness = createMockPiHarness();
  try {
    assert.equal(harness.runOrder, "start-first");

    await harness.dispatchFirstRunRequest([
      { role: "user", content: [{ type: "text", text: "first request" }] },
    ]);

    const runStart = harness.emittedEvents.indexOf("agent_start");
    const firstRequest = harness.emittedEvents.indexOf("context_with_system");
    assert.ok(runStart !== -1 && firstRequest !== -1);
    assert.ok(runStart < firstRequest);
  } finally {
    harness.dispose();
  }
});

test("runOrder request-first inverts agent_start and the first request", async () => {
  const harness = createMockPiHarness({ runOrder: "request-first" });
  try {
    assert.equal(harness.runOrder, "request-first");

    const messages = await harness.dispatchFirstRunRequest([
      { role: "user", content: [{ type: "text", text: "first request" }] },
    ]);

    const runStart = harness.emittedEvents.indexOf("agent_start");
    const firstRequest = harness.emittedEvents.indexOf("context_with_system");
    assert.ok(runStart !== -1 && firstRequest !== -1);
    assert.ok(firstRequest < runStart);
    // Exactly one agent_start and one context_with_system, whichever order.
    assert.equal(harness.emittedEvents.filter((event) => event === "agent_start").length, 1);
    assert.equal(harness.emittedEvents.filter((event) => event === "context_with_system").length, 1);
    assert.ok(Array.isArray(messages) && messages.length === 1);
  } finally {
    harness.dispose();
  }
});
