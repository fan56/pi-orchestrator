import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ENTRY_PHASE_SEAL,
  ENTRY_ROLE,
} from "../../src/core/types.ts";
import type {
  OrchestratorRole,
  PhaseCardSnapshot,
  RoleEntryData,
  RoleReason,
} from "../../src/core/types.ts";
import {
  applyAssistantMessageToFold,
  applyPhaseSealToFold,
  applyRoleEntryToFold,
  applyTodoWriteToFold,
  applyToolResultToFold,
  buildClosedCardSnapshot,
  createFoldWorkspace,
  createInitialState,
  foldOrchestratorBranch,
  isExecutorFailure,
  isToolResultMessageFailure,
  parseEntryTimestamp,
  planTodosOf,
  summarizeToolCall,
} from "../../src/core/fold.ts";

// ---------------------------------------------------------------------------
// Entry fixtures
// ---------------------------------------------------------------------------

let seq = 0;
function roleEntry(
  reason: RoleReason,
  role: OrchestratorRole | null = "planner",
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  seq += 1;
  const data: RoleEntryData = {
    v: 1,
    role,
    reason,
    plan: null,
    notes: null,
    reviewRound: 0,
    prev: null,
    selection: null,
    ...patch,
  };
  return {
    type: "custom",
    customType: ENTRY_ROLE,
    id: `role-${seq}`,
    timestamp: seq * 100,
    data,
  };
}

function assistantEntry(
  content: readonly unknown[],
  options: { readonly id?: string; readonly stopReason?: string } = {},
): Record<string, unknown> {
  seq += 1;
  return {
    type: "message",
    id: options.id ?? `assistant-${seq}`,
    timestamp: seq * 100,
    message: {
      role: "assistant",
      content: [...content],
      ...(options.stopReason === undefined ? {} : { stopReason: options.stopReason }),
    },
  };
}

function toolCall(id: string, name: string, args: unknown = {}): Record<string, unknown> {
  return { type: "toolCall", id, name, arguments: args };
}

function textBlock(text: string): Record<string, unknown> {
  return { type: "text", text };
}

function toolResult(
  toolCallId: string,
  toolName: string,
  content: readonly unknown[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  seq += 1;
  return {
    type: "message",
    id: `tool-result-${seq}`,
    timestamp: seq * 100,
    message: {
      role: "toolResult",
      toolCallId,
      toolName,
      content: [...content],
      isError: false,
      ...extra,
    },
  };
}

function slimCard(openEntryId: string, replies: readonly { entryId: string; text: string }[] = []): PhaseCardSnapshot {
  return {
    openEntryId,
    role: "planner",
    startedAt: 0,
    latestTool: null,
    asks: [],
    todos: [],
    replies: [...replies],
    cardRevision: 0,
  };
}

function sealEntry(openEntryId: string, card: PhaseCardSnapshot): Record<string, unknown> {
  seq += 1;
  return {
    type: "custom",
    customType: ENTRY_PHASE_SEAL,
    id: `seal-${seq}`,
    timestamp: seq * 100,
    data: {
      v: 1,
      openEntryId,
      card,
      phase: { toolCalls: 1, toolFailures: 0, reasoningBlocks: 0, byTool: {} },
      closedAt: seq * 100,
    },
  };
}

function customUnknown(type: string, data: unknown): Record<string, unknown> {
  seq += 1;
  return {
    type: "custom",
    customType: type,
    id: `other-${seq}`,
    timestamp: seq * 100,
    data,
  };
}

function barEntry(type: string): Record<string, unknown> {
  seq += 1;
  return { type, id: `meta-${seq}`, timestamp: seq * 100, data: {} };
}

// ---------------------------------------------------------------------------
// 1. All 9 reasons
// ---------------------------------------------------------------------------

test("all 9 role reasons produce the correct state and card/banner entry", () => {
  const cases: readonly {
    readonly reason: RoleReason;
    readonly role: OrchestratorRole | null;
    readonly kind: "phase" | "banner" | "none";
  }[] = [
    { reason: "activate", role: "planner", kind: "phase" },
    { reason: "handoff", role: "executor", kind: "phase" },
    { reason: "review", role: "planner", kind: "phase" },
    { reason: "progress", role: "planner", kind: "phase" },
    { reason: "tool-failures", role: "planner", kind: "phase" },
    { reason: "user", role: "planner", kind: "phase" },
    { reason: "model-changed", role: null, kind: "none" },
    { reason: "off", role: null, kind: "none" },
    { reason: "done", role: "planner", kind: "banner" },
  ];
  for (const expected of cases) {
    const branch = [roleEntry("activate"), roleEntry(expected.reason, expected.role)];
    const { state, cardsByEntryId } = foldOrchestratorBranch(branch);
    assert.equal(state.reason, expected.reason, `reason ${expected.reason}`);
    assert.equal(state.role, expected.role, `role for ${expected.reason}`);
    const entries = [...cardsByEntryId.values()];
    const last = entries.at(-1);
    assert.equal(last?.kind, expected.kind === "none" ? "phase" : expected.kind, `kind for ${expected.reason}`);
    if (expected.reason === "done") assert.equal(last?.reason, "done");
    if (expected.kind === "none") assert.equal(state.activeCard, null);
  }
});

test("phaseTransitions is present and switches is not (P2-4)", () => {
  const { state } = foldOrchestratorBranch([
    roleEntry("activate"),
    roleEntry("handoff", "executor", { prev: "planner" }),
  ]);
  assert.equal(typeof state.phaseTransitions, "number");
  assert.equal("switches" in state, false);
  assert.equal(state.phaseTransitions, 1);
  assert.deepEqual(
    state.history.map((item) => item.reason),
    ["activate", "handoff"],
  );
});

// ---------------------------------------------------------------------------
// 2. P0-3 forced reset
// ---------------------------------------------------------------------------

function executorWithFailures(): readonly Record<string, unknown>[] {
  return [
    roleEntry("activate"),
    roleEntry("handoff", "executor", { plan: "# Plan", prev: "planner" }),
    assistantEntry([toolCall("c1", "bash", { command: "exit 3" })]),
    toolResult("c1", "bash", [textBlock("Command exited with code 3")], { isError: true }),
  ];
}

test("handoff/user/activate/off/model-changed force zero steps and failures (P0-3)", () => {
  const baseline = foldOrchestratorBranch(executorWithFailures()).state;
  assert.ok(baseline.executorSteps > 0);
  assert.ok(baseline.consecutiveFailures > 0);

  const resets: readonly { readonly reason: RoleReason; readonly role: OrchestratorRole | null }[] = [
    { reason: "handoff", role: "executor" },
    { reason: "user", role: "planner" },
    { reason: "activate", role: "planner" },
    { reason: "off", role: null },
    { reason: "model-changed", role: null },
  ];
  for (const reset of resets) {
    const branch = [...executorWithFailures(), roleEntry(reset.reason, reset.role, { prev: "executor" })];
    const state = foldOrchestratorBranch(branch).state;
    assert.equal(state.executorSteps, 0, `${reset.reason} steps`);
    assert.equal(state.consecutiveFailures, 0, `${reset.reason} failures`);
  }
});

test("review/progress/tool-failures/done do not silently retain stale activity counters", () => {
  // Non-reset reasons keep the counters; the NEXT handoff clears them (P0-3).
  const branch = [
    ...executorWithFailures(),
    roleEntry("review", "planner", { prev: "executor" }),
  ];
  const state = foldOrchestratorBranch(branch).state;
  assert.equal(state.executorSteps, 1);
  assert.equal(state.consecutiveFailures, 1);
  const next = foldOrchestratorBranch([
    ...branch,
    roleEntry("handoff", "executor", { prev: "planner", plan: "# Next" }),
  ]).state;
  assert.equal(next.executorSteps, 0);
  assert.equal(next.consecutiveFailures, 0);
});

// ---------------------------------------------------------------------------
// 3. Phase card lifecycle, cardRevision, closedCard merge
// ---------------------------------------------------------------------------

test("phase card opens, updates on tool calls and closes with cardRevision bumps (P2-2)", () => {
  const activation = roleEntry("activate");
  const handoff = roleEntry("handoff", "executor", {
    prev: "planner",
    plan: "# Plan\n\n## Steps\n1. First\n2. Second",
    closedCard: slimCard(String(activation.id), []),
    phase: { toolCalls: 1, toolFailures: 0, reasoningBlocks: 0, byTool: { grep: 1 } },
    phaseSteps: 2,
  });
  const branch = [
    activation,
    assistantEntry([toolCall("c1", "grep", { pattern: "foo" })]),
    assistantEntry([textBlock("Here is the plan.")], { id: "assistant-plan" }),
    handoff,
  ];
  const { state, cardsByEntryId } = foldOrchestratorBranch(branch);
  const first = cardsByEntryId.get(String(activation.id));
  assert.ok(first !== undefined && first.kind === "phase");
  if (first.kind !== "phase") return;
  assert.equal(first.closed, true);
  assert.equal(first.closedReason, "handoff");
  assert.equal(first.closeTime, Number(handoff.timestamp));
  assert.equal(first.phaseSteps, 2);
  assert.equal(first.phase?.toolCalls, 1);
  assert.deepEqual(
    first.card.replies.map((reply) => reply.entryId),
    ["assistant-plan"],
  );
  assert.ok(first.cardRevision >= 2, "cardRevision increments on each card change");
  assert.equal(first.card.cardRevision, first.cardRevision);

  const second = state.activeCard;
  assert.ok(second !== null);
  assert.equal(second.reason, "handoff");
  assert.deepEqual(
    second.card.todos.map((todo) => todo.text),
    ["First", "Second"],
  );
  assert.deepEqual(state.sessionTodos.map((todo) => todo.text), ["First", "Second"]);
});

test("buildClosedCardSnapshot slims replies to one short preview", () => {
  const card: PhaseCardSnapshot = {
    ...slimCard("a"),
    replies: [
      { entryId: "m1", text: "x".repeat(5000) },
      { entryId: "m2", text: "second" },
    ],
  };
  const snapshot = buildClosedCardSnapshot(card);
  assert.equal(snapshot.replies.length, 1);
  assert.equal(snapshot.replies[0].entryId, "m1");
  assert.equal(snapshot.replies[0].text.length, 400);
});

test("slim persisted replies never overwrite replies rebuilt from assistant messages (P2-3)", () => {
  const activation = roleEntry("activate");
  const branch = [
    activation,
    assistantEntry([textBlock("The full single-source reply.")], { id: "m-full" }),
    roleEntry("handoff", "executor", {
      prev: "planner",
      plan: "# P",
      closedCard: {
        ...slimCard(String(activation.id), [{ entryId: "preview", text: "short preview" }]),
      },
    }),
  ];
  const { cardsByEntryId } = foldOrchestratorBranch(branch);
  const card = cardsByEntryId.get(String(activation.id));
  assert.ok(card !== undefined && card.kind === "phase");
  if (card.kind !== "phase") return;
  assert.equal(card.card.replies.length, 1);
  assert.equal(card.card.replies[0].entryId, "m-full");
  assert.equal(card.card.replies[0].text, "The full single-source reply.");
});

test("a slim preview is retained when no assistant text was present in the branch", () => {
  const activation = roleEntry("activate");
  const { cardsByEntryId } = foldOrchestratorBranch([
    activation,
    roleEntry("handoff", "executor", {
      prev: "planner",
      plan: "# P",
      closedCard: slimCard(String(activation.id), [{ entryId: "preview", text: "only preview" }]),
    }),
  ]);
  const card = cardsByEntryId.get(String(activation.id));
  assert.ok(card !== undefined && card.kind === "phase");
  if (card.kind !== "phase") return;
  assert.deepEqual(card.card.replies, [{ entryId: "preview", text: "only preview" }]);
});

test("assistant replies are capped at 12 with 4000 chars per reply", () => {
  const activation = roleEntry("activate");
  const entries: Record<string, unknown>[] = [activation];
  for (let i = 0; i < 15; i += 1) {
    entries.push(assistantEntry([textBlock(`reply-${i}-${"y".repeat(4100)}`)], { id: `r${i}` }));
  }
  const { cardsByEntryId } = foldOrchestratorBranch(entries);
  const card = cardsByEntryId.get(String(activation.id));
  assert.ok(card !== undefined && card.kind === "phase");
  if (card.kind !== "phase") return;
  assert.equal(card.card.replies.length, 12);
  assert.equal(card.card.replies[0].entryId, "r3");
  assert.equal(card.card.replies[0].text.length, 4000);
});

// ---------------------------------------------------------------------------
// 4. phase-seal / direct answer / abort backfill
// ---------------------------------------------------------------------------

test("phase-seal closes the open Planner card as direct and keeps rebuilt replies", () => {
  const activation = roleEntry("activate");
  const branch = [
    activation,
    assistantEntry([textBlock("Direct answer to the user.")], { id: "m-direct" }),
    sealEntry(String(activation.id), slimCard(String(activation.id), [])),
  ];
  const { state, cardsByEntryId } = foldOrchestratorBranch(branch);
  const card = cardsByEntryId.get(String(activation.id));
  assert.ok(card !== undefined && card.kind === "phase");
  if (card.kind !== "phase") return;
  assert.equal(card.closed, true);
  assert.equal(card.closedReason, "direct");
  assert.deepEqual(
    card.card.replies.map((reply) => reply.entryId),
    ["m-direct"],
  );
  assert.equal(state.activeCard, null);
  assert.equal([...cardsByEntryId.values()].some((entry) => entry.kind === "banner"), false);
});

test("Abort backfill emits a done banner with aborted = true and closes the review card", () => {
  const activation = roleEntry("activate");
  const handoff = roleEntry("handoff", "executor", { plan: "# P", prev: "planner" });
  const review = roleEntry("review", "planner", {
    prev: "executor",
    plan: "# P",
    closedCard: slimCard(String(handoff.id), []),
  });
  const done = roleEntry("done", "planner", {
    prev: "planner",
    plan: "# P",
    aborted: true,
    durationMs: 1234,
    summary: "Work delivered, final reply interrupted.",
    closedCard: slimCard(String(review.id), []),
    phase: { toolCalls: 5, toolFailures: 0, reasoningBlocks: 2, byTool: {} },
    phaseSteps: 5,
  });
  const { state, cardsByEntryId } = foldOrchestratorBranch([activation, handoff, review, done]);
  const banner = cardsByEntryId.get(String(done.id));
  assert.ok(banner !== undefined && banner.kind === "banner");
  if (banner.kind !== "banner") return;
  assert.equal(banner.aborted, true);
  assert.equal(banner.durationMs, 1234);
  assert.equal(banner.summary, "Work delivered, final reply interrupted.");
  assert.equal(banner.phaseSteps, 5);
  assert.equal(state.activeCard, null);
  const reviewCard = cardsByEntryId.get(String(review.id));
  assert.ok(reviewCard !== undefined && reviewCard.kind === "phase");
  if (reviewCard.kind === "phase") assert.equal(reviewCard.closedReason, "done");
});

// ---------------------------------------------------------------------------
// 5. Defensive skipping / compaction crossing
// ---------------------------------------------------------------------------

test("illegal payloads are skipped silently and never throw", () => {
  const good = roleEntry("activate");
  const branch: Record<string, unknown>[] = [
    good,
    customUnknown(ENTRY_ROLE, "not json at all"),
    customUnknown(ENTRY_ROLE, { v: 1, reason: "bogus" }),
    customUnknown(ENTRY_PHASE_SEAL, { v: 1, openEntryId: "x", card: {} }),
    { type: "custom", customType: ENTRY_ROLE, id: "hostile", data: { get v() { throw new Error("boom"); } } },
  ];
  const folded = foldOrchestratorBranch(branch);
  const clean = foldOrchestratorBranch([good]);
  assert.deepEqual(folded.state, clean.state);
  assert.equal(folded.cardsByEntryId.size, 1);
});

test("compaction, branch_summary, model_change and notices never reset orchestration state", () => {
  const activation = roleEntry("activate");
  const branch: Record<string, unknown>[] = [
    activation,
    assistantEntry([textBlock("first")], { id: "m1" }),
    barEntry("compaction"),
    barEntry("branch_summary"),
    barEntry("model_change"),
    { type: "custom_message", customType: "orchestrator:notice", display: false, content: "", details: {} },
    assistantEntry([textBlock("second")], { id: "m2" }),
  ];
  const withoutMeta = [activation, branch[1], branch[6]];
  assert.deepEqual(foldOrchestratorBranch(branch).state, foldOrchestratorBranch(withoutMeta).state);
  const card = foldOrchestratorBranch(branch).cardsByEntryId.get(String(activation.id));
  assert.ok(card !== undefined && card.kind === "phase");
  if (card.kind === "phase") {
    assert.deepEqual(
      card.card.replies.map((reply) => reply.entryId),
      ["m1", "m2"],
    );
  }
});

// ---------------------------------------------------------------------------
// 6. Muted tool calls / names
// ---------------------------------------------------------------------------

test("mutedToolCallIds and mutedToolNames collect every assistant tool call while active", () => {
  const activation = roleEntry("activate");
  const branch = [
    assistantEntry([toolCall("pre", "read")]), // before activation: not muted
    activation,
    assistantEntry([toolCall("c1", "grep"), toolCall("c2", "bash")]),
    toolResult("c2", "bash", [textBlock("done")]),
    roleEntry("off", null),
    assistantEntry([toolCall("after", "write")]), // after off: not muted
  ];
  const { mutedToolCallIds, mutedToolNames } = foldOrchestratorBranch(branch);
  assert.deepEqual([...mutedToolCallIds].sort(), ["c1", "c2"]);
  assert.deepEqual([...mutedToolNames].sort(), ["bash", "grep"]);
});

// ---------------------------------------------------------------------------
// 7. isExecutorFailure (P1-3)
// ---------------------------------------------------------------------------

const bashResult = (extra: Record<string, unknown>): Record<string, unknown> => ({
  toolCallId: "c",
  toolName: "bash",
  content: [],
  isError: false,
  ...extra,
});

test("isExecutorFailure: cancellation / interruption exemption has top priority", () => {
  assert.equal(isExecutorFailure("bash", bashResult({ details: { cancelled: true }, isError: true })), false);
  assert.equal(
    isExecutorFailure("bash", bashResult({ content: [textBlock("Command aborted")], isError: true })),
    false,
  );
  assert.equal(
    isExecutorFailure("bash", bashResult({ content: [textBlock("ASK_CANCELLED")], isError: true })),
    false,
  );
  // P1-6: generic stdout mentioning cancel is NOT an exemption.
  assert.equal(
    isExecutorFailure("read", { isError: true, content: [textBlock("user cancelled the request")] }),
    true,
  );
});

test("isExecutorFailure: isError true is a failure", () => {
  assert.equal(isExecutorFailure("read", { isError: true, content: [] }), true);
  assert.equal(isExecutorFailure("grep", { isError: true, content: [textBlock("no match")] }), true);
});

test("isExecutorFailure: structuredContent.exit_code wins, text last match wins afterwards", () => {
  assert.equal(isExecutorFailure("bash", bashResult({ structuredContent: { exit_code: 2 } })), true);
  assert.equal(isExecutorFailure("bash", bashResult({ structuredContent: { exit_code: 0 } })), false);
  assert.equal(
    isExecutorFailure("bash", bashResult({ content: [textBlock("Command exited with code 7")] })),
    true,
  );
  assert.equal(
    isExecutorFailure("bash", bashResult({ content: [textBlock("Command exited with code 0")] })),
    false,
  );
  assert.equal(
    isExecutorFailure("powershell", bashResult({ content: [textBlock("[Command finished with exit code: 4]")] })),
    true,
  );
  assert.equal(
    isExecutorFailure("bash", bashResult({ content: [textBlock("Command exited with code 5\n[exit code: 0]")] })),
    false,
    "only the LAST marker counts",
  );
  assert.equal(
    isExecutorFailure("bash", bashResult({ content: [textBlock("Command exited with code 0\n[exit code: 5]")] })),
    true,
  );
  assert.equal(
    isExecutorFailure("read", { content: [textBlock("Command exited with code 9")], isError: false }),
    false,
    "exit markers are bash/powershell only",
  );
});

test("isToolResultMessageFailure uses the toolName from the message", () => {
  assert.equal(isToolResultMessageFailure(toolResult("c", "bash", [textBlock("Command exited with code 2")]).message), true);
  assert.equal(isToolResultMessageFailure({ role: "toolResult", toolName: "read", isError: false, content: [] }), false);
});

// ---------------------------------------------------------------------------
// 8. Weak point 2: valid assistant steps only
// ---------------------------------------------------------------------------

test("executorSteps counts only assistant steps whose stopReason is not error/aborted", () => {
  const branch = [
    roleEntry("activate"),
    roleEntry("handoff", "executor", { plan: "# P", prev: "planner" }),
    assistantEntry([toolCall("e1", "bash")], { stopReason: "error" }),
    toolResult("e1", "bash", [textBlock("Command exited with code 1")], { isError: true }),
    assistantEntry([textBlock("retry aborted")], { stopReason: "aborted" }),
    assistantEntry([toolCall("e2", "read")], { stopReason: "toolUse" }),
    toolResult("e2", "read", [textBlock("ok")]),
    assistantEntry([textBlock("done")], { stopReason: "stop" }),
  ];
  const { state } = foldOrchestratorBranch(branch);
  assert.equal(state.executorSteps, 2);
  assert.equal(state.turnSteps, 2);
  // All step counters use the same valid-step filter (weak point 2).
  assert.equal(state.sessionSteps, 2);
  assert.equal(state.consecutiveFailures, 0);
});

test("planner assistant messages never increment executorSteps", () => {
  const { state } = foldOrchestratorBranch([
    roleEntry("activate"),
    assistantEntry([textBlock("planning")], { stopReason: "stop" }),
    assistantEntry([toolCall("c", "git_inspect")], { stopReason: "toolUse" }),
  ]);
  assert.equal(state.executorSteps, 0);
  assert.equal(state.turnSteps, 0);
  assert.equal(state.activity.toolCalls, 1);
});

// ---------------------------------------------------------------------------
// 9. todo_write / ask_user_question folding
// ---------------------------------------------------------------------------

test("todo_write updates sessionTodos and the executor card; ask answers are backfilled", () => {
  const activation = roleEntry("activate");
  const handoff = roleEntry("handoff", "executor", {
    prev: "planner",
    plan: "# Plan\n\n## Steps\n1. First\n2. Second",
  });
  const branch = [
    activation,
    handoff,
    assistantEntry([
      toolCall("t1", "todo_write", {
        todos: [
          { content: "Alpha", status: "in_progress" },
          { content: "Beta", status: "pending" },
        ],
      }),
    ]),
    assistantEntry([
      toolCall("q1", "ask_user_question", {
        questions: [{ id: "q-a", question: "Which path?" }],
      }),
    ]),
    toolResult("q1", "ask_user_question", [
      textBlock(JSON.stringify({ answers: [{ id: "q-a", selected: ["Option B"] }] })),
    ]),
  ];
  const { state, cardsByEntryId } = foldOrchestratorBranch(branch);
  const card = cardsByEntryId.get(String(handoff.id));
  assert.ok(card !== undefined && card.kind === "phase");
  if (card.kind !== "phase") return;
  assert.deepEqual(
    state.sessionTodos.map((todo) => todo.text),
    ["Alpha", "Beta"],
  );
  assert.deepEqual(
    card.card.todos.map((todo) => todo.text),
    ["Alpha", "Beta"],
  );
  assert.equal(card.card.asks.length, 1);
  assert.deepEqual(card.card.asks[0].items, [
    { id: "q-a", question: "Which path?", answer: "Option B", status: "answered" },
  ]);
});

test("todo_write tool results fold into sessionTodos and the active card", () => {
  const handoff = roleEntry("handoff", "executor", {
    prev: "planner",
    plan: "# Plan\n\n## Steps\n1. First\n2. Second",
  });
  const branch = [
    roleEntry("activate"),
    handoff,
    assistantEntry([toolCall("t1", "todo_write")]),
    toolResult("t1", "todo_write", [textBlock("ok")], {
      details: {
        todos: [
          { content: "From result A", status: "in_progress" },
          { content: "From result B", status: "pending" },
        ],
      },
    }),
  ];
  const { state, cardsByEntryId } = foldOrchestratorBranch(branch);
  assert.deepEqual(
    state.sessionTodos.map((todo) => todo.text),
    ["From result A", "From result B"],
  );
  const card = cardsByEntryId.get(String(handoff.id));
  assert.ok(card !== undefined && card.kind === "phase");
  if (card.kind === "phase") {
    assert.deepEqual(
      card.card.todos.map((todo) => todo.text),
      ["From result A", "From result B"],
    );
  }
});

test("cancelled ask_user_question results mark every item cancelled", () => {
  const handoff = roleEntry("handoff", "executor", { plan: "# P", prev: "planner" });
  const branch = [
    roleEntry("activate"),
    handoff,
    assistantEntry([
      toolCall("q1", "ask_user_question", { questions: [{ id: "q-a", question: "Pick" }] }),
    ]),
    toolResult("q1", "ask_user_question", [textBlock("ASK_CANCELLED")], {
      isError: true,
      details: { error: { code: "ASK_CANCELLED" } },
    }),
  ];
  const { cardsByEntryId } = foldOrchestratorBranch(branch);
  const card = cardsByEntryId.get(String(handoff.id));
  assert.ok(card !== undefined && card.kind === "phase");
  if (card.kind !== "phase") return;
  assert.deepEqual(
    card.card.asks[0].items.map((item) => item.status),
    ["cancelled"],
  );
});

test("planTodosOf parses numbered Steps outside fenced code blocks", () => {
  assert.deepEqual(
    planTodosOf("# Title\n\n## Steps\n1. One\n2) Two\n\n```\n3. Skip\n```\n").map((todo) => todo.text),
    ["One", "Two"],
  );
});

// ---------------------------------------------------------------------------
// 10. Incremental helper exports for WP-07 reuse
// ---------------------------------------------------------------------------

test("createInitialState and createFoldWorkspace are reusable by runtime folds", () => {
  const state = createInitialState();
  assert.equal(state.role, null);
  assert.equal(state.executorSteps, 0);
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(state.phaseTransitions, 0);
  assert.deepEqual(state.history, []);

  const ws = createFoldWorkspace();
  const activation = roleEntry("activate");
  const data = activation.data as RoleEntryData;
  applyRoleEntryToFold(ws, String(activation.id), data, 1);
  applyAssistantMessageToFold(ws, "m1", { role: "assistant", content: [textBlock("hello")] }, 2);
  applyToolResultToFold(ws, { toolCallId: "c", toolName: "read", content: [], isError: false });
  const sealCard = slimCard(String(activation.id), []);
  const seal = {
    v: 1 as const,
    openEntryId: String(activation.id),
    card: sealCard,
    phase: { toolCalls: 0, toolFailures: 0, reasoningBlocks: 0, byTool: {} },
    closedAt: 3,
  };
  applyPhaseSealToFold(ws, seal, 3);
  assert.equal(ws.state.role, "planner");
  assert.equal(ws.cardsByEntryId.get(String(activation.id))?.kind, "phase");
  assert.equal(ws.openPhase, null);
});

// ---------------------------------------------------------------------------
// 11. P0-2 / P0-5 / P1-6 / P1-7 / P2-4 regressions
// ---------------------------------------------------------------------------

test("parseEntryTimestamp accepts numeric, ISO string and message-level timestamps (P0-2)", () => {
  const iso = "2026-12-02T10:20:30.000Z";
  const expected = Date.parse(iso);
  assert.ok(Number.isFinite(expected));
  assert.equal(parseEntryTimestamp({ type: "custom", timestamp: 1700 }), 1700);
  assert.equal(parseEntryTimestamp({ type: "custom", timestamp: iso }), expected);
  assert.equal(parseEntryTimestamp({ type: "message", message: { timestamp: iso } }), expected);
  assert.equal(parseEntryTimestamp({ type: "message", message: { timestamp: 1234 } }), 1234);
  assert.equal(
    parseEntryTimestamp({ type: "message", timestamp: "not-a-date", message: { timestamp: iso } }),
    expected,
  );
  assert.equal(parseEntryTimestamp({ type: "message", timestamp: "" }), 0);
  assert.equal(parseEntryTimestamp(null), 0);
});

test("fold uses ISO string entry timestamps and records entryId on transitions (P0-2)", () => {
  const activation = roleEntry("activate");
  activation.timestamp = "2026-12-02T10:20:30.000Z";
  const handoff = roleEntry("handoff", "executor", { prev: "planner", plan: "# P" });
  handoff.timestamp = "2026-12-02T10:21:00.000Z";
  const first = Date.parse(String(activation.timestamp));
  const second = Date.parse(String(handoff.timestamp));
  const { state, cardsByEntryId } = foldOrchestratorBranch([activation, handoff]);

  const card = cardsByEntryId.get(String(activation.id));
  assert.ok(card !== undefined && card.kind === "phase");
  if (card.kind === "phase") assert.equal(card.time, first);
  assert.equal(state.turnStartedAt, first);
  assert.deepEqual(
    state.history.map((item) => [item.reason, item.at, item.entryId]),
    [
      ["activate", first, activation.id],
      ["handoff", second, handoff.id],
    ],
  );
});

test("ask questions without an id fall back to 1-based ids and keep answers (P0-5)", () => {
  const handoff = roleEntry("handoff", "executor", { prev: "planner", plan: "# P" });
  const branch = [
    roleEntry("activate"),
    handoff,
    assistantEntry([
      toolCall("q1", "ask_user_question", {
        questions: [{ question: "First?" }, { id: "", question: "Second?" }, { question: "Third?" }],
      }),
    ]),
    toolResult("q1", "ask_user_question", [
      textBlock(JSON.stringify({ answers: [{ id: "2", selected: ["B"] }] })),
    ]),
  ];
  const { cardsByEntryId } = foldOrchestratorBranch(branch);
  const card = cardsByEntryId.get(String(handoff.id));
  assert.ok(card !== undefined && card.kind === "phase");
  if (card.kind !== "phase") return;
  assert.equal(card.card.asks.length, 1);
  assert.deepEqual(
    card.card.asks[0].items.map((item) => [item.id, item.answer, item.status]),
    [
      ["1", null, "pending"],
      ["2", "B", "answered"],
      ["3", null, "pending"],
    ],
  );
});

test("a failing npm test log containing abort.test.ts stays a failure (P1-6)", () => {
  const output = "FAIL test/abort.test.ts\n  ✕ cancels the request (AbortError)\n  npm test failed";
  assert.equal(isExecutorFailure("bash", bashResult({ content: [textBlock(output)], isError: true })), true);
  assert.equal(
    isExecutorFailure("read", { isError: true, content: [textBlock("operation was cancelled by the user")] }),
    true,
  );
  assert.equal(
    isExecutorFailure("bash", bashResult({ content: [textBlock("Command aborted")], isError: true })),
    false,
  );
  assert.equal(
    isExecutorFailure("bash", bashResult({ content: [textBlock("  ASK_CANCELLED  ")], isError: true })),
    false,
  );
  assert.equal(isExecutorFailure("bash", bashResult({ details: { aborted: true }, isError: true })), false);
  assert.equal(isExecutorFailure("bash", bashResult({ errorCode: "ASK_CANCELLED", isError: true })), false);
  assert.equal(
    isExecutorFailure("bash", bashResult({ details: { errorCode: "ASK_CANCELLED" }, isError: true })),
    false,
  );
});

test("a cancelled todo item is skipped without dropping the whole list (P1-7)", () => {
  const ws = createFoldWorkspace();
  const activation = roleEntry("activate");
  applyRoleEntryToFold(ws, String(activation.id), activation.data as RoleEntryData, 1);
  applyTodoWriteToFold(ws, [
    { content: "Keep", status: "in_progress" },
    { content: "Drop", status: "cancelled" },
    { content: "Later", status: "pending" },
  ]);
  assert.deepEqual(
    ws.state.sessionTodos.map((todo) => [todo.text, todo.status]),
    [
      ["Keep", "in_progress"],
      ["Later", "pending"],
    ],
  );
});

test("summarizeToolCall previews both args and argv arrays (P2-4)", () => {
  assert.equal(
    summarizeToolCall("git_inspect", JSON.stringify({ args: ["status", "--short"] })),
    "status --short",
  );
  assert.equal(
    summarizeToolCall("git_inspect", JSON.stringify({ argv: ["diff", "HEAD~1"] })),
    "diff HEAD~1",
  );
});
