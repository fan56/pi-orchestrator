import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ENTRY_PHASE_SEAL, ENTRY_ROLE } from "../../src/core/types.ts";
import type { OrchestratorRole, RoleReason } from "../../src/core/types.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";

function fixtures() {
  let sequence = 0;
  function roleEntry(
    reason: RoleReason,
    role: OrchestratorRole | null = "planner",
    patch: Record<string, unknown> = {},
  ): Record<string, unknown> {
    sequence += 1;
    return {
      type: "custom",
      customType: ENTRY_ROLE,
      id: `role-${sequence}`,
      timestamp: sequence * 100,
      data: {
        v: 1,
        role,
        reason,
        plan: null,
        notes: null,
        reviewRound: 0,
        prev: null,
        selection: null,
        ...patch,
      },
    };
  }
  return { roleEntry };
}

// ---------------------------------------------------------------------------
// Hydration, indexing, idempotence (P0-1 / P0-2)
// ---------------------------------------------------------------------------

test("hydrated starts false and rehydrateFromBranch rebuilds state and cards", () => {
  const runtime = createSessionRuntime();
  assert.equal(runtime.hydrated, false);
  const { roleEntry } = fixtures();
  const activate = roleEntry("activate", "planner");

  runtime.rehydrateFromBranch([activate]);

  assert.equal(runtime.hydrated, true);
  assert.equal(runtime.pendingBoundarySync, false);
  assert.equal(runtime.getState().role, "planner");
  assert.equal(runtime.getCardsInOrder().length, 1);
  assert.equal(runtime.getCard(activate.id as string)?.kind, "phase");
});

test("ensureCardForEntry materializes cards synchronously and applyCommittedEntry is idempotent", () => {
  const runtime = createSessionRuntime();
  const { roleEntry } = fixtures();
  const activate = roleEntry("activate", "planner");

  const card = runtime.ensureCardForEntry(activate);
  assert.equal(card?.kind, "phase");
  assert.equal(runtime.getState().role, "planner");
  const revision = runtime.cardRevision;
  runtime.applyCommittedEntry(activate);
  assert.equal(runtime.cardRevision, revision, "the same entry id must not be applied twice");

  const off = roleEntry("off", null);
  assert.equal(runtime.ensureCardForEntry(off), undefined);
  const seal = {
    type: "custom",
    customType: ENTRY_PHASE_SEAL,
    id: "seal-1",
    timestamp: 900,
    data: {},
  };
  assert.equal(runtime.ensureCardForEntry(seal), undefined);
});

test("applyCommittedEntry folds role entries and phase seals with real ids", () => {
  const runtime = createSessionRuntime();
  const { roleEntry } = fixtures();
  const activate = roleEntry("activate", "planner");
  runtime.applyCommittedEntry(activate);
  const card = runtime.getCard(activate.id as string);
  assert.equal(card?.kind, "phase");

  const sealData = {
    v: 1,
    openEntryId: activate.id,
    card: {
      openEntryId: activate.id,
      role: "planner",
      startedAt: 100,
      latestTool: null,
      asks: [],
      todos: [],
      replies: [],
      cardRevision: 1,
    },
    phase: { toolCalls: 0, toolFailures: 0, reasoningBlocks: 0, byTool: {} },
    closedAt: 300,
  };
  runtime.applyCommittedEntry({
    type: "custom",
    customType: ENTRY_PHASE_SEAL,
    id: "seal-2",
    timestamp: 300,
    data: sealData,
  });
  assert.equal(runtime.getCard(activate.id as string)?.kind, "phase");
  assert.equal(runtime.getState().activeCard, null);
});

// ---------------------------------------------------------------------------
// Boundary draft staging / reconciliation (P0-2)
// ---------------------------------------------------------------------------

test("staged boundary transition is visible immediately and reconciled from the branch", () => {
  const runtime = createSessionRuntime();
  const { roleEntry } = fixtures();
  const activate = roleEntry("activate", "planner");
  runtime.rehydrateFromBranch([activate]);

  const plan = "# Plan\n## Steps\n1. implement";
  runtime.stageBoundaryTransition({
    role: "executor",
    reason: "handoff",
    plan,
    reviewRound: 0,
  });
  assert.equal(runtime.pendingBoundarySync, true);
  assert.equal(runtime.getState().role, "executor");
  assert.equal(runtime.getState().plan, plan);

  const handoff = roleEntry("handoff", "executor", { plan, reviewRound: 0, prev: "planner" });
  runtime.reconcilePendingBoundary([activate, handoff]);

  assert.equal(runtime.pendingBoundarySync, false);
  assert.equal(runtime.getCard(handoff.id as string)?.kind, "phase");
  assert.equal(runtime.getState().role, "executor");
});

test("a discarded boundary draft is corrected by refolding the branch", () => {
  const runtime = createSessionRuntime();
  const { roleEntry } = fixtures();
  const activate = roleEntry("activate", "planner");
  runtime.rehydrateFromBranch([activate]);

  runtime.stageBoundaryTransition({ role: null, reason: "off", plan: null });
  assert.equal(runtime.getState().role, null);

  runtime.reconcilePendingBoundary([activate]);
  assert.equal(runtime.pendingBoundarySync, false);
  assert.equal(runtime.getState().role, "planner", "truth from the branch must win");
});

test("a boundary draft already applied through EntryRenderer needs no refold", () => {
  const runtime = createSessionRuntime();
  const { roleEntry } = fixtures();
  const activate = roleEntry("activate", "planner");
  runtime.rehydrateFromBranch([activate]);

  const draft = { role: "executor" as const, reason: "handoff" as const, plan: null };
  runtime.stageBoundaryTransition(draft);
  const handoff = roleEntry("handoff", "executor", { prev: "planner" });
  runtime.ensureCardForEntry(handoff);

  const revision = runtime.cardRevision;
  runtime.reconcilePendingBoundary([activate, handoff]);
  assert.equal(runtime.getState().role, "executor");
  assert.equal(runtime.cardRevision, revision, "no state change means no extra repaint");
});

// ---------------------------------------------------------------------------
// Real-time projection (P0-1 / card revision)
// ---------------------------------------------------------------------------

test("message_update pre-registration and real-time card projection", () => {
  const runtime = createSessionRuntime();
  const { roleEntry } = fixtures();
  runtime.rehydrateFromBranch([roleEntry("activate", "planner")]);
  const card = runtime.getState().activeCard;
  assert.ok(card !== null);

  const revision = runtime.cardRevision;
  runtime.registerMutedToolCall("call-1", "bash");
  assert.equal(runtime.isToolCallMuted("call-1"), true);
  assert.equal(runtime.isToolNameMutedInSession("bash"), true);
  assert.equal(runtime.cardRevision, revision + 1);

  runtime.registerMutedToolCall("call-1", "bash");
  assert.equal(runtime.cardRevision, revision + 1, "duplicate registration is a no-op");

  runtime.recordStreamDelta("step one\ncurrent line");
  assert.equal(runtime.getState().activeCard?.streamPreview, "current line");

  runtime.recordToolStart("call-2", "bash", { command: "npm test" });
  const live = runtime.getState().activeCard;
  assert.equal(live?.card.latestTool?.status, "running");
  assert.equal(live?.card.latestTool?.name, "bash");

  runtime.recordToolEnd("call-2", "bash", "ok", false);
  assert.equal(runtime.getState().activeCard?.card.latestTool?.status, "done");

  runtime.recordTodoWrite([
    { content: "first", status: "in_progress" },
    { content: "second", status: "pending" },
  ]);
  assert.equal(runtime.getState().sessionTodos.length, 2);

  runtime.recordAskBatch({
    callId: "ask-1",
    items: [{ id: "q1", question: "Which?", answer: null, status: "pending" }],
  });
  assert.equal(runtime.getState().activeCard?.card.asks.length, 1);
  assert.ok(runtime.cardRevision > revision);
});

// ---------------------------------------------------------------------------
// TUI lifecycle and config (no-op safety, instance-scoped state)
// ---------------------------------------------------------------------------

test("requestRender and hidden thinking label are safe no-ops without a TUI", () => {
  const runtime = createSessionRuntime();
  runtime.requestRender();
  runtime.setHiddenThinkingActive(undefined, true);
  runtime.cleanupTimers();

  let renders = 0;
  let lastLabel: string | undefined = "unset";
  runtime.attachTui({ requestRender: () => { renders += 1; } });
  runtime.requestRender();
  assert.equal(renders, 1);

  const ui = {
    setHiddenThinkingLabel(label: string | undefined): void {
      lastLabel = label;
    },
  };
  runtime.setHiddenThinkingActive(ui, true);
  assert.equal(lastLabel, "");
  runtime.setHiddenThinkingActive(ui, true);
  assert.equal(lastLabel, "", "redundant calls are suppressed");
  runtime.setHiddenThinkingActive(ui, false);
  assert.equal(lastLabel, undefined);

  runtime.detachTui();
  runtime.requestRender();
  assert.equal(renders, 1);
});

test("config access is resolved through the injected ConfigStore", () => {
  const store = new ConfigStore(join(homedir(), ".pi-orchestrator-wp07-missing-test.json"));
  const runtime = createSessionRuntime({ configStore: store, extensionSourcePath: "/ext/index.ts" });
  const effective = runtime.getEffectiveConfig("/workspace/project");
  assert.equal(effective.enabled, true);
  assert.equal(effective.planner.provider, "");
  assert.equal(effective.workspaceKey, "/workspace/project");
  assert.deepEqual(runtime.reloadConfig("/workspace/project"), effective);
  assert.equal(runtime.extensionSourcePath, "/ext/index.ts");
});

// ---------------------------------------------------------------------------
// P0-2 / P0-5 / P1-3 / P1-8 / P1-9 / P1-10 regressions
// ---------------------------------------------------------------------------

const ISO_TIMESTAMP = "2026-01-02T03:04:05.000Z";

function isoRoleEntry(): Record<string, unknown> {
  return {
    type: "custom",
    customType: ENTRY_ROLE,
    id: "role-iso",
    timestamp: ISO_TIMESTAMP,
    data: {
      v: 1,
      role: "planner",
      reason: "activate",
      plan: null,
      notes: null,
      reviewRound: 0,
      prev: null,
      selection: null,
    },
  };
}

test("role entries accept ISO-string timestamps from real Pi sessions", () => {
  const applied = createSessionRuntime();
  const entry = isoRoleEntry();
  applied.applyCommittedEntry(entry);
  assert.equal(applied.getCard("role-iso")?.time, Date.parse(ISO_TIMESTAMP));

  const rendered = createSessionRuntime();
  assert.equal(rendered.ensureCardForEntry(entry)?.kind, "phase");
  assert.equal(rendered.getCard("role-iso")?.time, Date.parse(ISO_TIMESTAMP));
});

test("recordAskBatch replaces an existing batch with the same callId", () => {
  const runtime = createSessionRuntime();
  const { roleEntry } = fixtures();
  runtime.rehydrateFromBranch([roleEntry("activate", "planner")]);

  runtime.recordAskBatch({
    callId: "ask-1",
    items: [{ id: "q1", question: "Which?", answer: null, status: "pending" }],
  });
  const before = runtime.getState().activeCard;
  assert.ok(before !== null && before.kind === "phase");
  assert.equal(before.card.asks.length, 1);
  const revision = runtime.cardRevision;

  runtime.recordAskBatch({
    callId: "ask-1",
    items: [{ id: "q1", question: "Which?", answer: "left", status: "answered" }],
  });
  const after = runtime.getState().activeCard;
  assert.ok(after !== null && after.kind === "phase");
  assert.equal(after.card.asks.length, 1, "same callId updates in place, never duplicates");
  assert.equal(after.card.asks[0].items[0].answer, "left");
  assert.equal(after.card.asks[0].items[0].status, "answered");
  assert.equal(runtime.cardRevision, revision + 1);
});

test("reconcilePendingBoundary refolds from the full branch and reports it", () => {
  const runtime = createSessionRuntime();
  const { roleEntry } = fixtures();
  const activate = roleEntry("activate", "planner");
  runtime.rehydrateFromBranch([activate]);

  const assistant = {
    type: "message",
    id: "assistant-1",
    timestamp: 200,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "call-9", name: "bash", arguments: "{}" }],
      stopReason: "toolUse",
    },
  };
  runtime.applyCommittedEntry(assistant);
  assert.equal(runtime.isToolCallMuted("call-9"), true);

  runtime.stageBoundaryTransition({ role: null, reason: "off", plan: null });
  const refolded = runtime.reconcilePendingBoundary([activate, assistant]);
  assert.equal(refolded, true, "a discarded draft triggers a full refold");
  assert.equal(runtime.getState().role, "planner");
  assert.equal(
    runtime.isToolCallMuted("call-9"),
    true,
    "the full branch (not a filtered tail) must drive the fallback refold",
  );
});

test("clearStreamPreview clears the preview and invalidates the card cache", () => {
  const runtime = createSessionRuntime();
  const { roleEntry } = fixtures();
  runtime.rehydrateFromBranch([roleEntry("activate", "planner")]);
  runtime.recordStreamDelta("streaming line");
  const card = runtime.getState().activeCard;
  assert.ok(card !== null && card.kind === "phase");
  assert.equal(card.streamPreview, "streaming line");
  const revision = runtime.cardRevision;

  runtime.clearStreamPreview();
  assert.equal(runtime.getState().activeCard?.streamPreview, undefined);
  assert.equal(runtime.cardRevision, revision + 1);
});

test("consumeConfigWarning returns a warning once per config revision", () => {
  let mtimeMs = 1000;
  const fakeStore = {
    load: () => ({
      config: {},
      revision: { mtimeMs, size: 256 },
      warning: "config field defaulted",
    }),
  } as unknown as ConfigStore;
  const runtime = createSessionRuntime({ configStore: fakeStore });

  assert.equal(runtime.consumeConfigWarning(), "config field defaulted");
  assert.equal(runtime.consumeConfigWarning(), null, "same revision must not spam again");
  mtimeMs = 1001;
  assert.equal(runtime.consumeConfigWarning(), "config field defaulted", "new revision warns again");
  assert.equal(runtime.consumeConfigWarning(), null);
});

test("hasTui / spinnerTick / phase-step tracking are instance-scoped", () => {
  const runtime = createSessionRuntime();
  assert.equal(runtime.hasTui(), false);
  assert.equal(runtime.spinnerTick, 0);
  runtime.advanceSpinnerTick();
  assert.equal(runtime.spinnerTick, 1);
  let renders = 0;
  runtime.attachTui({ requestRender: () => { renders += 1; } });
  assert.equal(runtime.hasTui(), true);
  runtime.cleanupTimers();
  assert.equal(runtime.hasTui(), true, "timer cleanup must not detach the TUI");

  const { roleEntry } = fixtures();
  runtime.rehydrateFromBranch([roleEntry("activate", "planner")]);
  assert.equal(runtime.getPhaseSteps(), 0);
});
