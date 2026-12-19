import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CLOSED_CARD_REPLY_PREVIEW_CAP,
  CLOSED_CARD_REPLY_PREVIEW_MAX_CHARS,
  EFFORT_VALUES,
  ENTRY_CUSTOM_TYPES,
  ENTRY_PHASE_SEAL,
  ENTRY_ROLE,
  EXECUTOR_STEP_CAP,
  MAX_REVIEW_ROUNDS,
  MSG_NOTICE,
  ORCHESTRATOR_ROLES,
  PHASE_REPLIES_CAP,
  PLAN_MAX_CHARS,
  REPLY_MAX_CHARS,
  ROLE_REASONS,
  SUMMARY_MAX_CHARS,
  THINKING_LEVELS,
  TOOL_CONTENT_MAX_CHARS,
  TOOL_FAIL_THRESHOLD,
} from "../../src/core/types.ts";
import type {
  EffortValue,
  OrchestratorConfigFile,
  OrchestratorReason,
  OrchestratorRole,
  PhaseCardSnapshot,
  RoleEntryData,
  RoleReason,
  ThinkingLevel,
} from "../../src/core/types.ts";
import {
  DEFAULT_ORCHESTRATOR_CONFIG,
  DEFAULT_ROUTE_CONFIG,
  asPhaseCardSnapshot,
  asPhaseReply,
  asPhaseToolCall,
  asRoleActivity,
  asRoleSelection,
  asRouteConfig,
  asWorkspaceOverride,
  isConfigRoutingValid,
  isEffortValue,
  isNoticeDetails,
  isNoticeEntry,
  isOrchestratorConfigFile,
  isOrchestratorRole,
  isPhaseCardSnapshot,
  isPhaseSealEntry,
  isPhaseSealEntryData,
  isRoleEntry,
  isRoleEntryData,
  isRoleReason,
  isThinkingLevel,
  isWithinNumberBoundary,
  normalizeOrchestratorConfigFile,
  parseNoticeDetails,
  parseOrchestratorConfigFile,
  parsePhaseSealEntryData,
  parseRoleEntryData,
} from "../../src/core/schema.ts";
import type { RoleActivity } from "../../src/core/types.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const baseActivity: RoleActivity = {
  toolCalls: 2,
  toolFailures: 1,
  reasoningBlocks: 3,
  byTool: { bash: 2 },
};

const baseSnapshot: PhaseCardSnapshot = {
  openEntryId: "e-open",
  role: "executor",
  startedAt: 1_700_000_000_000,
  latestTool: { callId: "c1", name: "bash", content: "ls", status: "done" },
  asks: [
    {
      callId: "ask-1",
      items: [{ id: "q1", question: "ok?", answer: "yes", status: "answered" }],
    },
  ],
  todos: [{ no: 1, text: "do work", status: "in_progress" }],
  replies: [{ entryId: "a-1", text: "result" }],
  cardRevision: 3,
};

const baseRoleEntry: RoleEntryData = {
  v: 1,
  role: "executor",
  reason: "handoff",
  plan: "do work",
  notes: null,
  reviewRound: 0,
  prev: "planner",
  selection: { provider: "p1", model: "m1", effort: "high" },
};

function withFields(base: object, overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...base, ...overrides };
}

function slimCard(): Record<string, unknown> {
  return withFields(baseSnapshot, { replies: [], cardRevision: 9 });
}

function validNoticeDetails(): Record<string, unknown> {
  return { v: 1, kind: "handoff", reviewRound: 0, steps: 1, failures: 0 };
}

function validConfig(): Record<string, unknown> {
  return {
    version: 1,
    enabled: true,
    workspaceScoped: true,
    planner: { provider: "p1", model: "m1", effort: "high" },
    executor: { provider: "p2", model: "m2", effort: "low" },
    executorStepCap: 30,
    toolFailThreshold: 2,
    maxReviewRounds: 2,
    workspaces: {},
  };
}

// ---------------------------------------------------------------------------
// 1. Constants and boundaries
// ---------------------------------------------------------------------------

test("constants match the architecture contract", () => {
  assert.equal(PLAN_MAX_CHARS, 8000);
  assert.equal(SUMMARY_MAX_CHARS, 4000);
  assert.equal(TOOL_CONTENT_MAX_CHARS, 240);
  assert.equal(REPLY_MAX_CHARS, 4000);
  assert.equal(PHASE_REPLIES_CAP, 12);
  assert.equal(CLOSED_CARD_REPLY_PREVIEW_MAX_CHARS, 400);
  assert.equal(CLOSED_CARD_REPLY_PREVIEW_CAP, 1);
  assert.deepEqual(EXECUTOR_STEP_CAP, { min: 0, max: 500, default: 0 });
  assert.deepEqual(TOOL_FAIL_THRESHOLD, { min: 1, max: 20, default: 2 });
  assert.deepEqual(MAX_REVIEW_ROUNDS, { min: 1, max: 20, default: 10 });
});

test("entry custom types, roles, reasons and thinking levels have exact cardinality", () => {
  assert.deepEqual([...ENTRY_CUSTOM_TYPES], [
    "orchestrator:role",
    "orchestrator:phase-seal",
    "orchestrator:notice",
  ]);
  assert.equal(ENTRY_ROLE, "orchestrator:role");
  assert.equal(ENTRY_PHASE_SEAL, "orchestrator:phase-seal");
  assert.equal(MSG_NOTICE, "orchestrator:notice");
  assert.deepEqual([...ORCHESTRATOR_ROLES], ["planner", "executor"]);
  assert.equal(ROLE_REASONS.length, 9);
  assert.deepEqual([...ROLE_REASONS], [
    "activate",
    "off",
    "handoff",
    "review",
    "progress",
    "tool-failures",
    "user",
    "model-changed",
    "done",
  ]);
  assert.equal(THINKING_LEVELS.length, 7);
  assert.deepEqual([...THINKING_LEVELS], [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  assert.equal(EFFORT_VALUES.length, 8);
  assert.equal(EFFORT_VALUES[0], "");
});

test("numeric boundaries are inclusive integers only", () => {
  const boundaries = [EXECUTOR_STEP_CAP, TOOL_FAIL_THRESHOLD, MAX_REVIEW_ROUNDS];
  for (const boundary of boundaries) {
    assert.equal(isWithinNumberBoundary(boundary.min, boundary), true);
    assert.equal(isWithinNumberBoundary(boundary.max, boundary), true);
    assert.equal(isWithinNumberBoundary(boundary.default, boundary), true);
    assert.equal(isWithinNumberBoundary(boundary.min - 1, boundary), false);
    assert.equal(isWithinNumberBoundary(boundary.max + 1, boundary), false);
    assert.equal(isWithinNumberBoundary(boundary.min + 0.5, boundary), false);
    assert.equal(isWithinNumberBoundary(String(boundary.min), boundary), false);
    assert.equal(isWithinNumberBoundary(null, boundary), false);
    assert.equal(isWithinNumberBoundary(Number.NaN, boundary), false);
  }
});

// ---------------------------------------------------------------------------
// 2. Enum membership guards + compile-time type aliases
// ---------------------------------------------------------------------------

test("enum membership guards reject unknown values", () => {
  const role: OrchestratorRole = "planner";
  const reason: OrchestratorReason = "tool-failures";
  const aliasReason: RoleReason = reason;
  const level: ThinkingLevel = "xhigh";
  const effort: EffortValue = "";

  assert.equal(isOrchestratorRole(role), true);
  assert.equal(isOrchestratorRole("worker"), false);
  assert.equal(isOrchestratorRole(null), false);
  assert.equal(isRoleReason(reason), true);
  assert.equal(isRoleReason(aliasReason), true);
  assert.equal(isRoleReason("switches"), false);
  assert.equal(isRoleReason(undefined), false);
  assert.equal(isThinkingLevel(level), true);
  assert.equal(isThinkingLevel("ultra"), false);
  assert.equal(isEffortValue(effort), true);
  assert.equal(isEffortValue("medium"), true);
  assert.equal(isEffortValue("invalid"), false);
});

// ---------------------------------------------------------------------------
// 3. Sub-structure parsers
// ---------------------------------------------------------------------------

test("asRoleActivity requires non-negative integer counters and a numeric byTool map", () => {
  assert.deepEqual(asRoleActivity(baseActivity), baseActivity);
  assert.equal(asRoleActivity(withFields(baseActivity, { toolCalls: -1 })), null);
  assert.equal(asRoleActivity(withFields(baseActivity, { toolFailures: 1.5 })), null);
  assert.equal(asRoleActivity(withFields(baseActivity, { reasoningBlocks: "3" })), null);
  assert.equal(asRoleActivity(withFields(baseActivity, { byTool: { bash: "2" } })), null);
  assert.equal(asRoleActivity([]), null);
  assert.equal(asRoleActivity(null), null);
});

test("asRoleSelection validates effort against the 7 levels plus the empty sentinel", () => {
  assert.deepEqual(asRoleSelection({ provider: "p", model: "m" }), { provider: "p", model: "m" });
  assert.deepEqual(asRoleSelection({ provider: "p", model: "m", effort: "max" }), {
    provider: "p",
    model: "m",
    effort: "max",
  });
  assert.equal(asRoleSelection({ provider: "p", model: "m", effort: "bogus" }), null);
  assert.equal(asRoleSelection({ provider: "p" }), null);
  assert.equal(asRoleSelection("p"), null);
});

test("asPhaseToolCall enforces call id, name and the 240-char content cap", () => {
  const tool = { callId: "c", name: "bash", content: "x".repeat(240), status: "running" };
  assert.ok(asPhaseToolCall(tool));
  assert.equal(asPhaseToolCall(withFields(tool, { content: "x".repeat(241) })), null);
  assert.equal(asPhaseToolCall(withFields(tool, { callId: "" })), null);
  assert.equal(asPhaseToolCall(withFields(tool, { status: "pending" })), null);
  assert.equal(asPhaseToolCall(undefined), null);
});

test("asPhaseReply enforces the 4000-char cap and a custom slim cap", () => {
  const reply = { entryId: "a", text: "x".repeat(REPLY_MAX_CHARS) };
  assert.ok(asPhaseReply(reply));
  assert.equal(asPhaseReply(withFields(reply, { text: "x".repeat(REPLY_MAX_CHARS + 1) })), null);
  assert.ok(asPhaseReply({ entryId: "a", text: "x".repeat(400) }, 400));
  assert.equal(asPhaseReply({ entryId: "a", text: "x".repeat(401) }, 400), null);
  assert.equal(asPhaseReply({ entryId: "", text: "ok" }), null);
});

test("asPhaseCardSnapshot requires cardRevision and applies in-memory caps", () => {
  assert.ok(asPhaseCardSnapshot(baseSnapshot));
  assert.equal(isPhaseCardSnapshot(baseSnapshot), true);
  assert.equal(asPhaseCardSnapshot(withFields(baseSnapshot, { cardRevision: undefined })), null);
  assert.equal(asPhaseCardSnapshot(withFields(baseSnapshot, { cardRevision: -1 })), null);
  assert.equal(asPhaseCardSnapshot(withFields(baseSnapshot, { role: "worker" })), null);
  assert.equal(asPhaseCardSnapshot(withFields(baseSnapshot, { latestTool: { callId: "" } })), null);
  assert.equal(asPhaseCardSnapshot(withFields(baseSnapshot, { todos: "no" })), null);
  const tooManyReplies = withFields(baseSnapshot, {
    replies: Array.from({ length: PHASE_REPLIES_CAP + 1 }, (_, i) => ({
      entryId: `a-${i}`,
      text: "x",
    })),
  });
  assert.equal(asPhaseCardSnapshot(tooManyReplies), null);
  assert.ok(asPhaseCardSnapshot(withFields(baseSnapshot, { replies: [] })));
});

test("persisted snapshots use slim replies (<= 1 reply, <= 400 chars)", () => {
  const slim = { ...slimCard(), replies: [{ entryId: "a", text: "x".repeat(400) }] };
  assert.ok(parseRoleEntryData({
    ...baseRoleEntry,
    closedCard: slim,
  }));
  assert.equal(isPhaseCardSnapshot(slim), true);

  const tooLong = { ...slimCard(), replies: [{ entryId: "a", text: "x".repeat(401) }] };
  assert.equal(parseRoleEntryData({ ...baseRoleEntry, closedCard: tooLong }), null);

  const tooMany = {
    ...slimCard(),
    replies: [
      { entryId: "a", text: "x" },
      { entryId: "b", text: "y" },
    ],
  };
  assert.equal(parseRoleEntryData({ ...baseRoleEntry, closedCard: tooMany }), null);
  assert.equal(parsePhaseSealEntryData({
    v: 1,
    openEntryId: "e-open",
    card: tooMany,
    phase: baseActivity,
    closedAt: 1,
  }), null);
  assert.equal(CLOSED_CARD_REPLY_PREVIEW_CAP, 1);
  assert.equal(CLOSED_CARD_REPLY_PREVIEW_MAX_CHARS, 400);
});

// ---------------------------------------------------------------------------
// 4. Role entry parsing
// ---------------------------------------------------------------------------

test("parseRoleEntryData accepts legal whole-value snapshots", () => {
  const minimal = parseRoleEntryData(baseRoleEntry);
  assert.ok(minimal);
  assert.equal(minimal.v, 1);
  assert.equal(minimal.role, "executor");
  assert.equal(minimal.reason, "handoff");
  assert.deepEqual(minimal.selection, { provider: "p1", model: "m1", effort: "high" });

  const full = parseRoleEntryData({
    ...baseRoleEntry,
    role: null,
    reason: "done",
    plan: "x".repeat(PLAN_MAX_CHARS),
    planTruncated: true,
    notes: "review notes",
    reviewRound: 3,
    prev: "executor",
    selection: null,
    phase: baseActivity,
    phaseSteps: 7,
    aborted: true,
    durationMs: 12345,
    summary: "y".repeat(SUMMARY_MAX_CHARS),
    closedCard: slimCard(),
  });
  assert.ok(full);
  assert.equal(full.role, null);
  assert.equal(full.plan?.length, PLAN_MAX_CHARS);
  assert.equal(full.planTruncated, true);
  assert.equal(full.aborted, true);
  assert.deepEqual(full.phase, baseActivity);
  assert.deepEqual(full.closedCard?.replies, []);
  assert.equal(full.closedCard?.cardRevision, 9);
  assert.equal(isRoleEntryData(full), true);
});

test("parseRoleEntryData silently rejects every illegal payload", () => {
  const illegal: unknown[] = [
    null,
    undefined,
    "role",
    [],
    withFields(baseRoleEntry, { v: 2 }),
    withFields(baseRoleEntry, { v: "1" }),
    withFields(baseRoleEntry, { role: "worker" }),
    withFields(baseRoleEntry, { reason: "switch" }),
    withFields(baseRoleEntry, { plan: "x".repeat(PLAN_MAX_CHARS + 1) }),
    withFields(baseRoleEntry, { plan: 42 }),
    withFields(baseRoleEntry, { notes: 42 }),
    withFields(baseRoleEntry, { reviewRound: -1 }),
    withFields(baseRoleEntry, { reviewRound: 1.5 }),
    withFields(baseRoleEntry, { prev: "worker" }),
    withFields(baseRoleEntry, { selection: { provider: "p", model: "m", effort: "bogus" } }),
    withFields(baseRoleEntry, { selection: "none" }),
    withFields(baseRoleEntry, { planTruncated: "true" }),
    withFields(baseRoleEntry, { phase: { toolCalls: -1 } }),
    withFields(baseRoleEntry, { phaseSteps: -1 }),
    withFields(baseRoleEntry, { aborted: 1 }),
    withFields(baseRoleEntry, { durationMs: -1 }),
    withFields(baseRoleEntry, { summary: "x".repeat(SUMMARY_MAX_CHARS + 1) }),
    withFields(baseRoleEntry, { closedCard: withFields(baseSnapshot, { cardRevision: -1 }) }),
  ];
  for (const payload of illegal) {
    assert.equal(parseRoleEntryData(payload), null);
    assert.equal(isRoleEntryData(payload), false);
  }
});

test("parseRoleEntryData never throws on a hostile getter", () => {
  const hostile = Object.defineProperty({}, "plan", {
    get(): string {
      throw new Error("boom");
    },
    enumerable: true,
  });
  assert.equal(parseRoleEntryData(hostile), null);
  assert.equal(parsePhaseSealEntryData(hostile), null);
  assert.equal(parseNoticeDetails(hostile), null);
  assert.equal(parseOrchestratorConfigFile(hostile), null);
});

// ---------------------------------------------------------------------------
// 5. Phase-seal and notice payloads
// ---------------------------------------------------------------------------

test("parsePhaseSealEntryData validates the sealed card and frozen activity", () => {
  const valid = {
    v: 1,
    openEntryId: "e-open",
    card: slimCard(),
    phase: baseActivity,
    closedAt: 1_700_000_000_000,
  };
  const parsed = parsePhaseSealEntryData(valid);
  assert.ok(parsed);
  assert.equal(parsed.openEntryId, "e-open");
  assert.deepEqual(parsed.card.replies, []);
  assert.equal(isPhaseSealEntryData(valid), true);

  assert.equal(parsePhaseSealEntryData(withFields(valid, { v: 0 })), null);
  assert.equal(parsePhaseSealEntryData(withFields(valid, { card: undefined })), null);
  assert.equal(parsePhaseSealEntryData(withFields(valid, { phase: { toolCalls: -1 } })), null);
  assert.equal(parsePhaseSealEntryData(withFields(valid, { closedAt: Number.NaN })), null);
  assert.equal(parsePhaseSealEntryData(withFields(valid, { openEntryId: "" })), null);
});

test("parseNoticeDetails accepts exactly the 5 implicit notice kinds", () => {
  for (const kind of ["handoff", "review", "progress", "tool-failures", "model-changed"]) {
    const parsed = parseNoticeDetails({ v: 1, kind });
    assert.ok(parsed);
    assert.equal(parsed.kind, kind);
  }
  assert.equal(parseNoticeDetails({ v: 1, kind: "done" }), null);
  assert.equal(parseNoticeDetails({ v: 2, kind: "handoff" }), null);
  assert.equal(parseNoticeDetails({ v: 1, kind: "handoff", steps: -1 }), null);
  assert.equal(isNoticeDetails(validNoticeDetails()), true);
  assert.equal(isNoticeDetails({ v: 1, kind: "done" }), false);
});

// ---------------------------------------------------------------------------
// 6. Entry-level routing guards
// ---------------------------------------------------------------------------

test("entry-level guards route by type and customType", () => {
  const roleEntry = {
    type: "custom",
    customType: ENTRY_ROLE,
    id: "e-1",
    data: baseRoleEntry,
  };
  assert.equal(isRoleEntry(roleEntry), true);
  assert.equal(isRoleEntry(withFields(roleEntry, { customType: ENTRY_PHASE_SEAL })), false);
  assert.equal(isRoleEntry(withFields(roleEntry, { type: "message" })), false);
  assert.equal(isRoleEntry(withFields(roleEntry, { data: undefined })), false);
  assert.equal(isRoleEntry(null), false);

  const sealEntry = {
    type: "custom",
    customType: ENTRY_PHASE_SEAL,
    id: "e-2",
    data: { v: 1, openEntryId: "e-open", card: slimCard(), phase: baseActivity, closedAt: 1 },
  };
  assert.equal(isPhaseSealEntry(sealEntry), true);
  assert.equal(isPhaseSealEntry(withFields(sealEntry, { customType: ENTRY_ROLE })), false);

  const noticeEntry = {
    type: "custom_message",
    customType: MSG_NOTICE,
    content: "You are the Planner.",
    display: false,
    details: validNoticeDetails(),
  };
  assert.equal(isNoticeEntry(noticeEntry), true);
  assert.equal(isNoticeEntry(withFields(noticeEntry, { display: true })), false);
  assert.equal(isNoticeEntry(withFields(noticeEntry, { details: { v: 1, kind: "done" } })), false);
  assert.equal(isNoticeEntry(withFields(noticeEntry, { customType: ENTRY_ROLE })), false);
  assert.equal(isNoticeEntry("notice"), false);
});

// ---------------------------------------------------------------------------
// 7. Config guards
// ---------------------------------------------------------------------------

test("asRouteConfig and asWorkspaceOverride handle partial overrides", () => {
  assert.deepEqual(asRouteConfig({ provider: "p", model: "m", effort: "off" }), {
    provider: "p",
    model: "m",
    effort: "off",
  });
  assert.equal(asRouteConfig({ provider: "p", model: "m" }), null);
  assert.equal(asRouteConfig({ provider: "p", model: "m", effort: "bogus" }), null);
  assert.deepEqual(asWorkspaceOverride({ planner: { effort: "high" } }), {
    planner: { effort: "high" },
  });
  assert.equal(asWorkspaceOverride({ executorStepCap: 501 }), null);
  assert.equal(asWorkspaceOverride({ enabled: "yes" }), null);
  assert.equal(asWorkspaceOverride(null), null);
});

test("parseOrchestratorConfigFile enforces structure and numeric ranges", () => {
  const parsed = parseOrchestratorConfigFile(validConfig());
  assert.ok(parsed);
  assert.equal(isOrchestratorConfigFile(parsed), true);
  // The strict parser fills the 0.2.0 defaults for absent new keys.
  assert.deepEqual(parsed, {
    ...DEFAULT_ORCHESTRATOR_CONFIG,
    ...validConfig(),
    combos: {},
  });

  const illegal: unknown[] = [
    null,
    [],
    withFields(validConfig(), { version: 2 }),
    withFields(validConfig(), { enabled: "true" }),
    withFields(validConfig(), { workspaceScoped: 1 }),
    withFields(validConfig(), { planner: { provider: "p", model: "m" } }),
    withFields(validConfig(), { executor: { provider: "p", model: "m", effort: "bogus" } }),
    withFields(validConfig(), { executorStepCap: -1 }),
    withFields(validConfig(), { executorStepCap: 501 }),
    withFields(validConfig(), { toolFailThreshold: 0 }),
    withFields(validConfig(), { toolFailThreshold: 21 }),
    withFields(validConfig(), { maxReviewRounds: 0 }),
    withFields(validConfig(), { maxReviewRounds: 21 }),
    withFields(validConfig(), { workspaces: { "/repo": { executorStepCap: 999 } } }),
    withFields(validConfig(), { workspaces: [] }),
  ];
  for (const payload of illegal) {
    assert.equal(parseOrchestratorConfigFile(payload), null);
    assert.equal(isOrchestratorConfigFile(payload), false);
  }
});

test("normalizeOrchestratorConfigFile falls back field by field", () => {
  assert.deepEqual(
    normalizeOrchestratorConfigFile(null),
    { ...DEFAULT_ORCHESTRATOR_CONFIG, workspaces: {} },
  );
  const normalized: OrchestratorConfigFile = normalizeOrchestratorConfigFile({
    version: 1,
    enabled: false,
    workspaceScoped: "bad",
    planner: { provider: "p", model: "m", effort: "high" },
    executor: { provider: "p2", model: "m2", effort: "bad" },
    executorStepCap: 999,
    toolFailThreshold: 0,
    maxReviewRounds: 21,
    workspaces: {
      "/good": { executorStepCap: 40 },
      "/bad": { executorStepCap: 9999 },
    },
  });
  assert.equal(normalized.enabled, false);
  assert.equal(normalized.workspaceScoped, DEFAULT_ORCHESTRATOR_CONFIG.workspaceScoped);
  assert.deepEqual(normalized.planner, { provider: "p", model: "m", effort: "high" });
  assert.deepEqual(normalized.executor, DEFAULT_ROUTE_CONFIG);
  assert.equal(normalized.executorStepCap, EXECUTOR_STEP_CAP.default);
  assert.equal(normalized.toolFailThreshold, TOOL_FAIL_THRESHOLD.default);
  assert.equal(normalized.maxReviewRounds, MAX_REVIEW_ROUNDS.default);
  assert.deepEqual(Object.keys(normalized.workspaces), ["/good"]);
  assert.equal(normalized.workspaces["/good"]?.executorStepCap, 40);
});

test("executorStepCap 0 is legal (unlimited) and 0 is the default", () => {
  assert.equal(DEFAULT_ORCHESTRATOR_CONFIG.executorStepCap, 0);
  const zero = parseOrchestratorConfigFile(withFields(validConfig(), { executorStepCap: 0 }));
  assert.ok(zero);
  assert.equal(zero.executorStepCap, 0);
  // The lower bound is 0, so the pure range check accepts 1-4 as well.
  assert.ok(parseOrchestratorConfigFile(withFields(validConfig(), { executorStepCap: 4 })));
});

test("executorStepCap falls back to 0 when absent and keeps an explicit 30", () => {
  const absent = validConfig();
  delete absent.executorStepCap;
  assert.equal(normalizeOrchestratorConfigFile(absent).executorStepCap, 0);
  const explicit = parseOrchestratorConfigFile(withFields(validConfig(), { executorStepCap: 30 }));
  assert.ok(explicit);
  assert.equal(explicit.executorStepCap, 30);
});

test("isConfigRoutingValid enforces the planner/executor separation rules", () => {
  const check = (overrides: Record<string, unknown>): boolean =>
    isConfigRoutingValid(
      normalizeOrchestratorConfigFile(withFields(validConfig(), overrides)),
    );

  assert.equal(check({}), true);
  assert.equal(check({ enabled: false, planner: DEFAULT_ROUTE_CONFIG, executor: DEFAULT_ROUTE_CONFIG }), true);
  assert.equal(check({ planner: { provider: "", model: "", effort: "" } }), false);
  assert.equal(check({ planner: { provider: "orchestrator", model: "m", effort: "" } }), false);
  assert.equal(check({ executor: { provider: "orchestrator", model: "m", effort: "" } }), false);
  assert.equal(check({ executor: validConfig().planner }), false);
  assert.equal(
    check({ executor: { provider: "p1", model: "m1", effort: "low" } }),
    true,
  );
  assert.equal(isConfigRoutingValid(DEFAULT_ORCHESTRATOR_CONFIG), false);
});

// ---------------------------------------------------------------------------
// 8. WP-06 extra config leaves (askStyle / plannerExtraTools)
// ---------------------------------------------------------------------------

test("WP-06 leaves parse on overrides and reject illegal values strictly", () => {
  // asWorkspaceOverride accepts the two new leaves, including '' and [].
  assert.deepEqual(asWorkspaceOverride({ askStyle: "none", plannerExtraTools: ["ctx7"] }), {
    askStyle: "none",
    plannerExtraTools: ["ctx7"],
  });
  assert.deepEqual(asWorkspaceOverride({ askStyle: "", plannerExtraTools: [] }), {
    askStyle: "",
    plannerExtraTools: [],
  });
  assert.equal(asWorkspaceOverride({ askStyle: 1 }), null);
  assert.equal(asWorkspaceOverride({ plannerExtraTools: ["ok", 3] }), null);
  assert.equal(asWorkspaceOverride({ plannerExtraTools: "read" }), null);

  // Strict whole-file guard: legal values pass, present-but-illegal rejects.
  const legal = parseOrchestratorConfigFile(
    withFields(validConfig(), { askStyle: "none", plannerExtraTools: ["ctx7"] }),
  );
  assert.ok(legal);
  assert.equal(legal.askStyle, "none");
  assert.deepEqual(legal.plannerExtraTools, ["ctx7"]);
  assert.equal(parseOrchestratorConfigFile(withFields(validConfig(), { askStyle: 42 })), null);
  assert.equal(
    parseOrchestratorConfigFile(withFields(validConfig(), { plannerExtraTools: [7] })),
    null,
  );

  // Absent keys behave as the defaults on a pre-WP-06 file (strict + normalize).
  const absent = parseOrchestratorConfigFile(validConfig());
  assert.ok(absent);
  assert.equal(absent.askStyle, "");
  assert.deepEqual(absent.plannerExtraTools, []);
  const normalized = normalizeOrchestratorConfigFile(validConfig());
  assert.equal(normalized.askStyle, "");
  assert.deepEqual(normalized.plannerExtraTools, []);
  assert.equal(normalizeOrchestratorConfigFile(withFields(validConfig(), { askStyle: 42 })).askStyle, "");
  assert.deepEqual(
    normalizeOrchestratorConfigFile(withFields(validConfig(), { plannerExtraTools: [7] }))
      .plannerExtraTools,
    [],
  );
});
