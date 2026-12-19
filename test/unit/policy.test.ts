import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  isOrchestratorOwnedToolName,
  isPlannerAllowedToolName,
  isShellToolName,
  isTopicMemoryToolName,
  ORCHESTRATOR_OWNED_TOOLS,
  PLANNER_ALLOWED_TOOLS,
  PLANNER_DENIED_GROUPS,
  plannerDenialReason,
  PLANNER_FILE_READ_TOOLS,
  TOPIC_MEMORY_TOOLS,
  topicObserveDenialReason,
  topicSaveDenialReason,
} from "../../src/core/policy.ts";
import {
  NOTICES,
  renderRoleSystemSection,
  type RolePromptLimits,
  type RolePromptState,
} from "../../src/core/prompts.ts";

const LIMITS: RolePromptLimits = {
  executorStepCap: 30,
  toolFailThreshold: 2,
  maxReviewRounds: 10,
};

function state(overrides: Partial<RolePromptState> = {}): RolePromptState {
  return {
    role: "planner",
    reason: "activate",
    plan: null,
    reviewRound: 0,
    notes: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Strict positive allowlist
// ---------------------------------------------------------------------------

describe("PLANNER_ALLOWED_TOOLS - strict allowlist", () => {
  test("contains exactly the Pi read tools, the four orchestration tools and the five topic tools", () => {
    const expected = [
      "read", "grep", "find", "ls",
      "git_inspect", "todo_write", "ask_user_question", "orchestrator_handoff",
      "topic_search", "topic_open", "topic_history", "topic_save", "topic_observe",
    ];
    assert.equal(PLANNER_ALLOWED_TOOLS.size, expected.length);
    const legalArgs: Record<string, unknown> = {
      topic_observe: { kind: "finding", text: "note" },
      topic_save: { title: "Topic", conclusion: "Conclusion" },
    };
    for (const name of expected) {
      assert.equal(PLANNER_ALLOWED_TOOLS.has(name), true, `${name} must be whitelisted`);
      assert.equal(plannerDenialReason(name, legalArgs[name] ?? {}), null, `${name} must be allowed`);
    }
    assert.deepEqual([...PLANNER_FILE_READ_TOOLS], ["read", "grep", "find", "ls"]);
    assert.equal(ORCHESTRATOR_OWNED_TOOLS.size, 5);
    assert.equal(TOPIC_MEMORY_TOOLS.size, 5);
  });

  test("orchestrator_task_update is owned but not Planner-allowed (design §4.4)", () => {
    assert.equal(isOrchestratorOwnedToolName("orchestrator_task_update"), true);
    assert.equal(PLANNER_ALLOWED_TOOLS.has("orchestrator_task_update"), false);
    assert.equal(isPlannerAllowedToolName("orchestrator_task_update"), false);
    assert.match(
      String(plannerDenialReason("orchestrator_task_update", {})),
      /is not on the Planner allowlist/,
    );
  });

  test("name helpers classify the Pi tool surface", () => {
    for (const name of ["git_inspect", "todo_write", "ask_user_question", "orchestrator_handoff"]) {
      assert.equal(isOrchestratorOwnedToolName(name), true, name);
      assert.equal(isPlannerAllowedToolName(name), true, name);
    }
    for (const name of ["topic_search", "topic_open", "topic_history", "topic_save", "topic_observe"]) {
      assert.equal(isTopicMemoryToolName(name), true, name);
    }
    assert.equal(isTopicMemoryToolName("git_inspect"), false);
    assert.equal(isOrchestratorOwnedToolName("read"), false);
    assert.equal(isShellToolName("bash"), true);
    assert.equal(isShellToolName("powershell"), true);
    assert.equal(isShellToolName("git_inspect"), false);
  });

  test("denied groups explain commands, file writes and MCP dispatch", () => {
    assert.equal(PLANNER_DENIED_GROUPS.length, 3);
    for (const name of ["bash", "powershell", "codemode", "run_code"]) {
      const reason = plannerDenialReason(name, { command: "rm -rf x" });
      assert.match(String(reason), /runs commands or scripts/, name);
      assert.match(String(reason), /git_inspect/, name);
      assert.match(String(reason), /orchestrator_handoff\(plan\)/, name);
    }
    for (const name of ["edit", "write", "apply_patch"]) {
      assert.match(String(plannerDenialReason(name, {})), /writes or edits files/, name);
    }
    for (const name of ["mcp__server__tool", "mcp__anything"]) {
      assert.match(String(plannerDenialReason(name, {})), /MCP/, name);
    }
  });

  test("arbitrary unknown extensions and adversarial names are denied with actionable English", () => {
    for (const name of ["run_tests", "deploy", "write_file", "custom_vendor_tool", ""]) {
      const reason = plannerDenialReason(name, { evil: true });
      assert.match(String(reason), /is not on the Planner allowlist/, name);
      assert.match(String(reason), /The Planner role does not run the work/, name);
      assert.match(String(reason), /git_inspect/, name);
      assert.match(String(reason), /orchestrator_handoff\(plan\)/, name);
    }
    assert.doesNotMatch(String(plannerDenialReason("bash", {})), /[\u3400-\u9fff]/);
  });
});

// ---------------------------------------------------------------------------
// Payload guards for the two topic-memory write tools
// ---------------------------------------------------------------------------

describe("plannerDenialReason - topic payload guards", () => {
  test("topic_observe accepts every real kind and a text at the length limit", () => {
    for (const kind of ["decision", "finding", "constraint", "question"]) {
      assert.equal(plannerDenialReason("topic_observe", { kind, text: "x".repeat(1000) }), null, kind);
      assert.equal(topicObserveDenialReason({ kind, text: "short note" }), undefined, kind);
    }
  });

  test("topic_observe rejects invalid kinds and over-long text", () => {
    for (const kind of ["note", "DECISION", 42, undefined, null]) {
      assert.match(
        String(plannerDenialReason("topic_observe", { kind, text: "note" })),
        /kind must be decision, finding, constraint, or question/,
      );
    }
    assert.match(
      String(plannerDenialReason("topic_observe", { kind: "finding", text: "x".repeat(1001) })),
      /text is limited to 1000 characters/,
    );
    assert.match(String(plannerDenialReason("topic_observe", null)), /kind must be/);
  });

  test("topic_observe does not block non-string text (the tool schema validates it)", () => {
    assert.equal(plannerDenialReason("topic_observe", { kind: "finding" }), null);
    assert.equal(plannerDenialReason("topic_observe", { kind: "finding", text: 123 }), null);
  });

  test("topic_save accepts the real optional fields and boundary values", () => {
    assert.equal(plannerDenialReason("topic_save", { title: "T", conclusion: "C" }), null);
    for (const status of [undefined, "draft", "stable", "deprecated"]) {
      assert.equal(
        plannerDenialReason("topic_save", {
          title: "T", conclusion: "C", status, triggers: ["alpha", "beta"],
          open_questions: ["q?"], impact: ["core"], recommendations: "do it",
        }),
        null,
        String(status),
      );
    }
    assert.equal(plannerDenialReason("topic_save", { conclusion: "x".repeat(8000) }), null);
    assert.equal(
      plannerDenialReason("topic_save", { conclusion: "C", triggers: Array.from({ length: 12 }, (_, i) => `t${i}`) }),
      null,
    );
    assert.equal(topicSaveDenialReason({ conclusion: "C", triggers: "not-an-array" }), undefined);
  });

  test("topic_save rejects invalid status, over-long conclusion and too many triggers", () => {
    assert.match(
      String(plannerDenialReason("topic_save", { conclusion: "C", status: "archived" })),
      /status must be draft, stable, or deprecated/,
    );
    assert.match(
      String(plannerDenialReason("topic_save", { conclusion: "x".repeat(8001) })),
      /conclusion is limited to 8000 characters/,
    );
    assert.match(
      String(plannerDenialReason("topic_save", { conclusion: "C", triggers: Array.from({ length: 13 }, () => "t") })),
      /triggers is limited to 12 entries/,
    );
  });

  test("payload guard denials point the Planner back to the Handoff", () => {
    const reason = String(plannerDenialReason("topic_observe", { kind: "bad", text: "note" }));
    assert.match(reason, /Adjust the call, or hand the work to the Executor with orchestrator_handoff\(plan\)/);
  });
});

// ---------------------------------------------------------------------------
// NOTICES (English, architecture §4.3)
// ---------------------------------------------------------------------------

describe("NOTICES", () => {
  test("exposes the twelve notice kinds with English text", () => {
    assert.deepEqual(Object.keys(NOTICES), [
      "handoff",
      "review",
      "progress",
      "toolFailures",
      "abortedSummary",
      "comboNotConfigured",
      "unknownCombo",
      "resume",
      "interceptQuestions",
      "resumeLead",
      "finalReview",
      "undeliveredInputs",
    ]);
    for (const text of [
      NOTICES.handoff,
      NOTICES.review,
      NOTICES.abortedSummary,
      NOTICES.comboNotConfigured,
      NOTICES.unknownCombo(["glm"]),
      NOTICES.unknownCombo([]),
      NOTICES.resume,
      NOTICES.interceptQuestions,
      NOTICES.progress(30),
      NOTICES.toolFailures(2),
    ]) {
      assert.match(text, /[A-Za-z]/);
      assert.doesNotMatch(text, /[\u3400-\u9fff]/);
    }
  });

  test("progress / toolFailures interpolate the Guardrail numbers and abortedSummary is exact", () => {
    assert.match(NOTICES.progress(12), /12 steps/);
    assert.match(NOTICES.toolFailures(3), /3 consecutive tool failures/);
    assert.equal(
      NOTICES.abortedSummary,
      "Orchestration completed: Executor delivered the work, and the Planner's final reply was interrupted during review.",
    );
  });
});

// ---------------------------------------------------------------------------
// Role system sections
// ---------------------------------------------------------------------------

describe("renderRoleSystemSection - Planner first pass", () => {
  const text = renderRoleSystemSection(state(), LIMITS);

  test("audits the requirement and restricts exploration to read-only tools", () => {
    assert.match(text, /# Orchestrator loop/);
    assert.match(text, /## Your role: PLANNER/);
    assert.match(text, /## Requirement audit \(first pass\)/);
    assert.match(text, /read \/ grep \/ find \/ ls/);
    assert.match(text, /git_inspect/);
    assert.match(text, /ask_user_question/);
  });

  test("explains the direct-answer path and the Plan format", () => {
    assert.match(text, /Direct answer/);
    assert.match(text, /Handoff/);
    assert.match(text, /# <title>/);
    assert.match(text, /## Goal/);
    assert.match(text, /## Steps/);
    assert.match(text, /## Acceptance criteria/);
    assert.match(text, /## Proof/);
    assert.match(text, /## Re-plan triggers/);
    assert.match(text, /orchestrator_handoff\(plan\)/);
  });

  test("carries no plan block or Review Round context on the first pass", () => {
    assert.doesNotMatch(text, /<plan>/);
    assert.doesNotMatch(text, /Review round/);
    assert.doesNotMatch(text, /[\u3400-\u9fff]/);
  });

  test("mentions the interrupted Executor recovery path only when applicable", () => {
    const plain = renderRoleSystemSection(state({ reason: "activate", prev: null }), LIMITS);
    assert.doesNotMatch(plain, /Interrupted work/);
    const recovered = renderRoleSystemSection(state({ reason: "user", prev: "executor" }), LIMITS);
    assert.match(recovered, /## Interrupted work/);
    assert.match(recovered, /part of the work may already be done/);
    assert.match(recovered, /git_inspect/);
    const explicit = renderRoleSystemSection(state({ interrupted: true }), LIMITS);
    assert.match(explicit, /## Interrupted work/);
  });
});

describe("renderRoleSystemSection - Planner review", () => {
  const reviewBase: RolePromptState = state({
    role: "planner",
    reason: "review",
    plan: "# Fix core\n## Goal\nMake it work\n## Steps\n1. edit\n## Verification\n- tests",
    reviewRound: 1,
  });
  const text = renderRoleSystemSection(reviewBase, LIMITS);

  test("carries the plan, Review Round count and normal-completion trigger", () => {
    assert.match(text, /<plan>/);
    assert.match(text, /# Fix core/);
    assert.match(text, /<\/plan>/);
    assert.match(text, /Review round 1\/10/);
    assert.match(text, /Trigger: the Executor finished its work/);
    assert.match(text, /Verify independently with read-only tools and `git_inspect`/);
  });

  test("sends back with notes below the Review Round limit", () => {
    assert.match(text, /orchestrator_handoff\(plan, notes\)/);
    assert.doesNotMatch(text, /Review Round limit reached/);
    assert.match(text, /Accept/);
  });

  test("interprets progress and tool-failure triggers from Guardrail numbers", () => {
    const progress = renderRoleSystemSection(
      state({ ...reviewBase, reason: "progress", executorSteps: 30 }), LIMITS,
    );
    assert.match(progress, /step Guardrail after 30 steps \(cap 30\)/);
    const failures = renderRoleSystemSection(
      state({ ...reviewBase, reason: "tool-failures", consecutiveFailures: 2 }), LIMITS,
    );
    assert.match(failures, /2 consecutive tool failures \(threshold 2\)/);
  });

  test("forces a final answer when the Review Round limit is reached", () => {
    const exhausted = renderRoleSystemSection(state({ ...reviewBase, reviewRound: 10 }), LIMITS);
    assert.match(exhausted, /Review Round limit reached/);
    assert.match(exhausted, /do not call `orchestrator_handoff` again/);
    assert.doesNotMatch(exhausted, /\*\*Send back\*\*/);
    assert.match(exhausted, /native reply is shown directly/);
  });

  test("renders previous review notes and the truncation notice", () => {
    const withNotes = renderRoleSystemSection(
      state({ ...reviewBase, notes: "Fix the failing guardrail test", planTruncated: true }), LIMITS,
    );
    assert.match(withNotes, /<review_notes>/);
    assert.match(withNotes, /Fix the failing guardrail test/);
    assert.match(withNotes, /truncated to the length limit/);
    assert.doesNotMatch(text, /<review_notes>/);
  });

  test("is fully English", () => {
    assert.doesNotMatch(renderRoleSystemSection(state({ ...reviewBase, reason: "progress" }), LIMITS), /[\u3400-\u9fff]/);
  });
});

describe("renderRoleSystemSection - Executor", () => {
  const plan = "# Fix core\n## Goal\nShip it\n## Steps\n1. edit\n## Verification\n- npm test";
  const base: RolePromptState = state({ role: "executor", reason: "handoff", plan, reviewRound: 0 });
  const text = renderRoleSystemSection(base, LIMITS);

  test("carries the plan and optional review notes", () => {
    assert.match(text, /## Your role: EXECUTOR/);
    assert.match(text, /<plan>/);
    assert.match(text, /Ship it/);
    assert.match(text, /<\/plan>/);
    assert.doesNotMatch(text, /<review_notes>/);
    const reviewed = renderRoleSystemSection(state({ ...base, notes: "Round 1 notes" }), LIMITS);
    assert.match(reviewed, /<review_notes>/);
    assert.match(reviewed, /Round 1 notes/);
  });

  test("requires live todo_write progress and the ADR-0002 tool-call silence instruction", () => {
    assert.match(text, /todo_write/);
    assert.match(
      text,
      /Do not emit redundant commentary or status chatter between tool calls; invoke tools directly and only produce a concise report when blocked or finished/,
    );
  });

  test("returns control with a no-tool final reply and never hands off itself", () => {
    assert.match(text, /with no tool call/);
    assert.match(text, /returns control to the Planner/);
    assert.match(text, /Do not call `orchestrator_handoff`/);
    assert.doesNotMatch(text, /\| Executor \|/);
    assert.doesNotMatch(text, /[\u3400-\u9fff]/);
  });

  test("shows the step and failure Guardrails and the truncation notice", () => {
    assert.match(text, /30 steps/);
    assert.match(text, /2 consecutive failures/);
    const truncated = renderRoleSystemSection(state({ ...base, planTruncated: true }), LIMITS);
    assert.match(truncated, /truncated to the length limit/);
  });
});

describe("renderRoleSystemSection - inactive", () => {
  test("injects nothing while no role is active", () => {
    assert.equal(
      renderRoleSystemSection(state({ role: null, reason: "off", plan: null }), LIMITS),
      "",
    );
  });
});
