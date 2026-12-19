import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  NOTICES,
  executorStateNotice,
  formatTaskResultsForNotice,
  plannerStateNotice,
  renderRoleSystemSection,
  type ExecutorStateView,
  type PlannerStateView,
  type RolePromptLimits,
  type RolePromptState,
} from "../../src/core/prompts.ts";
import { TASK_RESULTS_NOTICE_BUDGET } from "../../src/core/task-types.ts";
import type { PlanTaskSpec, TaskResultSummary } from "../../src/core/task-types.ts";

const LIMITS: RolePromptLimits = {
  executorStepCap: 30,
  toolFailThreshold: 2,
  maxReviewRounds: 10,
};

const PLAN = `# Fix core
## Goal
Make the core work.
## Steps
1. edit the file — verify: npm test
## Acceptance criteria
- tests pass
## Proof
required
## Re-plan triggers
- red tests`;

function plannerView(overrides: Partial<PlannerStateView> = {}): PlannerStateView {
  return {
    plan: null,
    reviewRound: 0,
    maxReviewRounds: 10,
    planTruncated: false,
    interrupted: false,
    resume: false,
    finalReview: false,
    ...overrides,
  };
}

function executorView(overrides: Partial<ExecutorStateView> = {}): ExecutorStateView {
  return {
    plan: PLAN,
    notes: null,
    planTruncated: false,
    resume: false,
    stepCap: 30,
    toolFailThreshold: 2,
    ...overrides,
  };
}

function taskResult(overrides: Partial<TaskResultSummary> = {}): TaskResultSummary {
  return {
    id: "core-edit",
    title: "Edit the core module",
    mode: "inline",
    status: "completed",
    filesChanged: ["src/core/a.ts"],
    verify: { cmd: "npm test", passed: true },
    summary: "Edited the module; suite green.",
    error: null,
    scopeViolations: [],
    ...overrides,
  };
}

const TASKS: PlanTaskSpec[] = [
  { id: "a", dependsOn: [], writes: ["src/a.ts"], title: "Do a", instruction: "i", verify: "v" },
  { id: "b", dependsOn: ["a"], writes: [], title: "Do b after a", instruction: "i", verify: "v" },
];

// ---------------------------------------------------------------------------
// Notice envelope
// ---------------------------------------------------------------------------

describe("plannerStateNotice - envelope", () => {
  test("first pass opens with the planner first-pass header and closes the tag", () => {
    const text = plannerStateNotice(plannerView());
    assert.ok(text.startsWith('<orchestrator-state role="planner" mode="first-pass">'), text);
    assert.ok(text.endsWith("</orchestrator-state>"));
    assert.match(text, /Active role: PLANNER \(first pass/);
  });

  test("review opens with the planner review header and carries Review round n/max", () => {
    const text = plannerStateNotice(plannerView({ plan: PLAN, reviewRound: 2 }));
    assert.ok(text.startsWith('<orchestrator-state role="planner" mode="review">'), text);
    assert.ok(text.endsWith("</orchestrator-state>"));
    assert.match(text, /Review round 2\/10/);
    assert.match(text, /<plan>/);
    assert.ok(text.includes(PLAN));
    assert.match(text, /<\/plan>/);
  });

  test("truncated plan carries the truncation line", () => {
    const text = plannerStateNotice(plannerView({ plan: PLAN, planTruncated: true }));
    assert.match(text, /\(truncated to the length limit/);
  });
});

describe("executorStateNotice - envelope", () => {
  test("opens with the executor header and closes the tag", () => {
    const text = executorStateNotice(executorView());
    assert.ok(text.startsWith('<orchestrator-state role="executor">'), text);
    assert.ok(text.endsWith("</orchestrator-state>"));
    assert.match(text, /Active role: EXECUTOR/);
    assert.ok(text.includes(PLAN));
  });

  test("review notes render the send-back line and the notes block", () => {
    const text = executorStateNotice(executorView({ notes: "Fix the exports." }));
    assert.match(text, /The last review sent the work back/);
    assert.match(text, /<review_notes>\nFix the exports\.\n<\/review_notes>/);
  });
});

// ---------------------------------------------------------------------------
// Phase stability (cache invariance within a phase)
// ---------------------------------------------------------------------------

describe("phase stability", () => {
  test("planner notice is byte-identical when rendered twice for the same phase", () => {
    const view = plannerView({ plan: PLAN, reviewRound: 3, decisionText: "Hint text." });
    assert.equal(plannerStateNotice(view), plannerStateNotice(view));
  });

  test("executor notice is byte-identical across renders with only step counts changing in between", () => {
    const view = executorView();
    const first = executorStateNotice(view);
    // Between the two renders the executor takes steps and fails tools — none
    // of that may leak into the tail notice (phase-stability rule).
    const stepStates: RolePromptState[] = [
      { role: "executor", reason: "handoff", plan: PLAN, reviewRound: 0, executorSteps: 1 },
      { role: "executor", reason: "handoff", plan: PLAN, reviewRound: 0, executorSteps: 7, consecutiveFailures: 3 },
      { role: "executor", reason: "progress", plan: PLAN, reviewRound: 0, executorSteps: 31 },
    ];
    for (const s of stepStates) renderRoleSystemSection(s, LIMITS);
    const second = executorStateNotice(view);
    assert.equal(first, second);
    assert.doesNotMatch(first, /has run \d+ steps/);
    assert.doesNotMatch(first, /hit \d+ consecutive/);
  });

  test("no step-by-step quantities appear in the planner notice", () => {
    const text = plannerStateNotice(plannerView({ plan: PLAN, reviewRound: 1 }));
    assert.doesNotMatch(text, /has run \d+ steps/);
    assert.doesNotMatch(text, /hit \d+ consecutive/);
  });
});

// ---------------------------------------------------------------------------
// Numeric thresholds carried by the tail (M6)
// ---------------------------------------------------------------------------

describe("numeric thresholds", () => {
  test("stepCap 0 renders as unlimited", () => {
    const text = executorStateNotice(executorView({ stepCap: 0 }));
    assert.match(text, /the step cap is unlimited steps/);
  });

  test("a positive stepCap renders as a number", () => {
    const text = executorStateNotice(executorView({ stepCap: 30 }));
    assert.match(text, /the step cap is 30 steps/);
  });

  test("toolFailThreshold appears in the executor notice", () => {
    const text = executorStateNotice(executorView({ toolFailThreshold: 4 }));
    assert.match(text, /tool-failure threshold is 4 consecutive failures/);
  });

  test("maxReviewRounds appears in the planner review notice", () => {
    const text = plannerStateNotice(plannerView({ plan: PLAN, reviewRound: 1, maxReviewRounds: 5 }));
    assert.match(text, /Review round 1\/5/);
  });
});

// ---------------------------------------------------------------------------
// View fields
// ---------------------------------------------------------------------------

describe("plannerStateNotice - view fields", () => {
  test("rounds exhausted line replaces the two-outcomes line", () => {
    const text = plannerStateNotice(plannerView({ plan: PLAN, reviewRound: 10, maxReviewRounds: 10 }));
    assert.match(text, /rounds exhausted/);
    assert.match(text, /`orchestrator_handoff` is no longer available/);
    assert.doesNotMatch(text, /Two outcomes only/);
  });

  test("finalReview renders the closing-pass line instead of the exhausted line", () => {
    const text = plannerStateNotice(
      plannerView({ plan: PLAN, reviewRound: 4, maxReviewRounds: 5, finalReview: true }),
    );
    assert.match(text, /final review/);
    assert.match(text, /closing pass/);
    assert.doesNotMatch(text, /rounds exhausted/);
  });

  test("interrupted renders the interruption line on the first pass", () => {
    const text = plannerStateNotice(plannerView({ interrupted: true }));
    assert.match(text, /The user interrupted the Executor mid-task/);
  });

  test("resume renders the resume line in first pass and in review", () => {
    const first = plannerStateNotice(plannerView({ resume: true }));
    assert.match(first, /Resume: your previous reply ended without a handoff/);
    const review = plannerStateNotice(plannerView({ plan: PLAN, reviewRound: 1, resume: true }));
    assert.match(review, /Resume: your previous reply ended without a handoff/);
  });

  test("extraTools empty or absent renders no extra-tools line; non-empty renders one line", () => {
    const absent = plannerStateNotice(plannerView());
    assert.doesNotMatch(absent, /Extra allowed tools/);
    const empty = plannerStateNotice(plannerView({ extraTools: [] }));
    assert.doesNotMatch(empty, /Extra allowed tools/);
    const set = plannerStateNotice(plannerView({ extraTools: ["webfetch", "compress"] }));
    assert.match(set, /Extra allowed tools \(configured\): webfetch \/ compress\./);
  });

  test("decisionText renders a Decision layer section in first pass and review", () => {
    const first = plannerStateNotice(plannerView({ decisionText: "Classified: change." }));
    assert.match(first, /### Decision layer\nClassified: change\./);
    const review = plannerStateNotice(
      plannerView({ plan: PLAN, reviewRound: 1, decisionText: "The report contradicts git status." }),
    );
    assert.match(review, /### Decision layer\nThe report contradicts git status\./);
    const absent = plannerStateNotice(plannerView());
    assert.doesNotMatch(absent, /Decision layer/);
  });

  test("decisionStyleText renders the Session decision style section", () => {
    const text = plannerStateNotice(
      plannerView({ plan: PLAN, reviewRound: 1, decisionStyleText: "Needs the user: Security decisions." }),
    );
    assert.match(text, /## Session decision style\nNeeds the user: Security decisions\./);
  });

  test("taskResults render inside a <task_results> block as valid JSON", () => {
    const text = plannerStateNotice(
      plannerView({ plan: PLAN, reviewRound: 1, taskResults: [taskResult(), taskResult({ id: "b", status: "failed", error: "boom" })] }),
    );
    assert.match(text, /## Task results \(authoritative runtime ledger\)/);
    const match = text.match(/<task_results>\n(.*)\n<\/task_results>/s);
    assert.ok(match, "task_results block present");
    const entries = JSON.parse(match[1] as string) as Array<{ id: string; status: string; error: string | null }>;
    assert.equal(entries.length, 2);
    assert.equal(entries[0].id, "core-edit");
    assert.equal(entries[1].status, "failed");
    assert.equal(entries[1].error, "boom");
  });

  test("no taskResults field renders no task_results block", () => {
    const text = plannerStateNotice(plannerView({ plan: PLAN, reviewRound: 1 }));
    assert.doesNotMatch(text, /<task_results>/);
    const empty = plannerStateNotice(plannerView({ plan: PLAN, reviewRound: 1, taskResults: [] }));
    assert.doesNotMatch(empty, /<task_results>/);
  });
});

describe("executorStateNotice - view fields", () => {
  test("resume renders NOTICES.resumeLead as the first line", () => {
    const text = executorStateNotice(executorView({ resume: true }));
    const lines = text.split("\n");
    assert.equal(lines[1], NOTICES.resumeLead);
    const plain = executorStateNotice(executorView());
    assert.equal(plain.includes(NOTICES.resumeLead), false);
  });

  test("task graph renders the serial order with deps and writes", () => {
    const text = executorStateNotice(executorView({ tasks: TASKS, order: ["a", "b"] }));
    assert.match(text, /## Task graph \(execute serially, in this order\)/);
    assert.match(text, /- a \(deps: none; writes: src\/a\.ts\): Do a/);
    assert.match(text, /- b \(deps: a; writes: read-only\): Do b after a/);
    assert.match(text, /orchestrator_task_update/);
    assert.match(text, /never touch files outside the task's `writes` scope/);
  });

  test("empty writes render as read-only; missing order falls back to declaration order", () => {
    const text = executorStateNotice(executorView({ tasks: TASKS }));
    const a = text.indexOf("- a (deps:");
    const b = text.indexOf("- b (deps:");
    assert.ok(a !== -1 && b !== -1 && a < b);
  });

  test("no tasks field renders no task graph", () => {
    const text = executorStateNotice(executorView());
    assert.doesNotMatch(text, /Task graph/);
  });
});

// ---------------------------------------------------------------------------
// formatTaskResultsForNotice
// ---------------------------------------------------------------------------

describe("formatTaskResultsForNotice", () => {
  test("small input renders a bounded valid JSON array with the expected fields", () => {
    const json = formatTaskResultsForNotice([taskResult()]);
    const entries = JSON.parse(json) as Array<{ id: string; verify: { passed: boolean | null } }>;
    assert.equal(entries.length, 1);
    assert.deepEqual(Object.keys(entries[0]).sort(), [
      "error",
      "filesChanged",
      "id",
      "mode",
      "scopeViolations",
      "status",
      "summary",
      "title",
      "verify",
    ]);
    assert.equal(entries[0].verify.passed, true);
    assert.ok(json.length <= TASK_RESULTS_NOTICE_BUDGET);
  });

  test("input over the budget is trimmed progressively and stays valid JSON", () => {
    const longSummary = "x".repeat(2000);
    const results = Array.from({ length: 12 }, (_, i) =>
      taskResult({
        id: `t${i}`,
        title: `Task ${i} with a fairly long descriptive title`.repeat(3),
        summary: longSummary,
        filesChanged: Array.from({ length: 30 }, (_, j) => `src/file-${i}-${j}.ts`),
        scopeViolations: Array.from({ length: 15 }, (_, j) => `outside/${i}-${j}.ts`),
      }),
    );
    const json = formatTaskResultsForNotice(results);
    assert.ok(json.length > 0);
    const entries = JSON.parse(json) as Array<{ summary: string; filesChanged: string[]; scopeViolations: string[] }>;
    assert.equal(entries.length, 12);
    for (const entry of entries) {
      assert.ok(entry.summary.length <= 140, `summary trimmed, got ${entry.summary.length}`);
      assert.ok(entry.filesChanged.length <= 20);
      assert.ok(entry.scopeViolations.length <= 10);
    }
    // The full payload before trimming would exceed the budget.
    assert.ok(
      JSON.stringify(results).length > TASK_RESULTS_NOTICE_BUDGET,
      "fixture must exceed the untrimmed budget",
    );
    // Progressive trim reached a stage that fits the budget (empty summaries).
    const fullyTrimmed = formatTaskResultsForNotice(results, 500);
    const parsedSmall = JSON.parse(fullyTrimmed) as Array<{ summary: string; filesChanged: string[]; scopeViolations: string[] }>;
    assert.equal(parsedSmall.length, 12);
    for (const entry of parsedSmall) {
      assert.equal(entry.summary, "");
      assert.ok(entry.filesChanged.length <= 5);
      assert.ok(entry.scopeViolations.length <= 3);
    }
  });

  test("multi-line free text is clamped to one line with an ellipsis", () => {
    const json = formatTaskResultsForNotice([
      taskResult({ title: "a\n\nb\tc", summary: "p".repeat(400) }),
    ]);
    const entries = JSON.parse(json) as Array<{ title: string; summary: string }>;
    assert.equal(entries[0].title, "a b c");
    assert.ok(entries[0].summary.startsWith("p"));
    assert.ok(entries[0].summary.endsWith("…"));
    assert.ok(entries[0].summary.length <= 300);
  });
});

// Golden strings captured from the UNMODIFIED prompts.ts (pre-WP-01 shim)
// (renderRoleSystemSection must stay byte-identical across the rewrite).
const GOLDEN_PLANNER_FIRST_PASS = "# Orchestrator loop\nTwo roles take turns behind one Virtual Model: the Planner (plans and reviews; never runs the work) and the Executor (carries out the Plan). The \"Your role\" heading below identifies your role in this step. Reply in the user's language.\n\n## Your role: PLANNER\nYou are in the planning / review role. You may:\n- read and investigate with read / grep / find / ls and inspect the repository with `git_inspect` (argv array, no shell: status / log / diff / show and other read-only subcommands);\n- consult long-term memory with topic_search / topic_open / topic_history and record it with topic_save / topic_observe;\n- ask the user with `ask_user_question`, keep your checklist with `todo_write`, and hand work over with `orchestrator_handoff`.\n\nYou do not run the work. Denied in this role:\n- bash / powershell / codemode / run_code — runs commands or scripts (the Executor's job)\n- edit / write / apply_patch — writes or edits files (the Executor's job)\n- mcp__* — dispatches arbitrary MCP tools (one generic dispatcher cannot be classified as read-only)\n\nAllowed at all: read / grep / find / ls / git_inspect / todo_write / ask_user_question / orchestrator_handoff / topic_search / topic_open / topic_history / topic_save / topic_observe.\nDo not probe a denied tool: the Guardrail denial lands in the transcript and misleads the Executor.\n`git_inspect` cannot build, test, stage or commit: use it to observe repository state, and put verification commands in the Plan for the Executor to run.\n\nDecide:\n- **Direct answer** — when nothing has to be changed or run (a question, an explanation, a review of existing code): answer the user in your final reply and stop. Do not write a Plan and do not call `orchestrator_handoff`.\n- **Handoff** — for any change or command, however small: write the Plan below and call `orchestrator_handoff(plan)`.\n\n## Requirement audit (first pass)\nBefore writing a Plan, audit the request against the user's intent:\n- Explore with read-only tools only (read / grep / glob / git_inspect / web_search / web_fetch); do not edit files or run commands.\n- Emit your own classification marker on its own line as exactly `Classification: request|change|unrelated|status|cancel` — a decision-layer notice, when present below, is only an input to this line.\n- Raise every clarification through `ask_user_question` rather than asking in the reply body; a question written into prose is dropped, not asked. If the user declines or is unavailable, proceed with the best evidence-based assumption and state it in the Plan.\n- If the request depends on material you cannot read, add a verification step for the Executor instead of guessing.\n\n## Session goal\nA goal is the loop's completion contract across plans. When the task will span more than one handoff (a multi-step build, a migration, anything the Executor may need several review rounds for), agree the goal with the user before writing the Plan:\n- call `ask_user_question` with the objective text you propose and the **observable** done condition (what the user can check to call it finished);\n- once the user confirms, call `create_goal` with that objective;\n- if the user skips the question, do not create a goal — the loop then falls back to its plan-only completion rules.\n\n### Plan format\nWrite a Markdown Plan that starts with a `# ` heading and contains these five sections:\n```md\n# <title>\n## Goal\n<one paragraph: what the user wants and the done condition>\n## Steps\n1. <action> — verify: <command or check>\n2. ...\n## Acceptance criteria\n- <observable, checkable>\n## Proof\n<required | none — required when the change has a runtime surface; the Executor then runs the proof-it-works skill and reports evidence files under the proof root>\n## Re-plan triggers\n- <condition under which the Executor must stop and return instead of continuing>\n```\nKeep it under 60 lines and 8000 characters (longer plans are cut). Call `orchestrator_handoff(plan)` once after writing it — exactly one Handoff per Plan.";
const GOLDEN_PLANNER_REVIEW = "# Orchestrator loop\nTwo roles take turns behind one Virtual Model: the Planner (plans and reviews; never runs the work) and the Executor (carries out the Plan). The \"Your role\" heading below identifies your role in this step. Reply in the user's language.\n\n## Your role: PLANNER\nYou are in the planning / review role. You may:\n- read and investigate with read / grep / find / ls and inspect the repository with `git_inspect` (argv array, no shell: status / log / diff / show and other read-only subcommands);\n- consult long-term memory with topic_search / topic_open / topic_history and record it with topic_save / topic_observe;\n- ask the user with `ask_user_question`, keep your checklist with `todo_write`, and hand work over with `orchestrator_handoff`.\n\nYou do not run the work. Denied in this role:\n- bash / powershell / codemode / run_code — runs commands or scripts (the Executor's job)\n- edit / write / apply_patch — writes or edits files (the Executor's job)\n- mcp__* — dispatches arbitrary MCP tools (one generic dispatcher cannot be classified as read-only)\n\nAllowed at all: read / grep / find / ls / git_inspect / todo_write / ask_user_question / orchestrator_handoff / topic_search / topic_open / topic_history / topic_save / topic_observe.\nDo not probe a denied tool: the Guardrail denial lands in the transcript and misleads the Executor.\n`git_inspect` cannot build, test, stage or commit: use it to observe repository state, and put verification commands in the Plan for the Executor to run.\n\nReview the Executor's result against the Plan. Verify independently with read-only tools and `git_inspect` instead of trusting the report alone.\n\n## Review context\nReview round 2/10.\nTrigger: the Executor finished its work and returned control for review.\nIf the Plan declared `Proof: required`, the report must cite evidence files under the proof root; no evidence means the work is not accepted — send back.\n\n### Decision layer\nThe executor's report contradicts the git status.\n\n<review_notes>\nFix the exported types and rerun the suite.\n</review_notes>\n\n## Current plan\n(truncated to the length limit — the tail is missing)\n<plan>\n# Fix core\n## Goal\nMake the core work.\n## Steps\n1. edit the file — verify: npm test\n## Acceptance criteria\n- tests pass\n## Proof\nrequired\n## Re-plan triggers\n- red tests\n</plan>\n\n## Decide\n- **Accept** — when the Goal and Verification criteria are met, give the user a clear, complete final answer (what changed, how it was verified, anything open) with no tool call. The native reply is shown directly; do not try to pack the answer into a completion card.\n- **Send back** — if the work falls short, call `orchestrator_handoff(plan, notes)` with the same or a lightly amended Plan and precise notes on what fails. Do not redo the work yourself.";
const GOLDEN_EXECUTOR = "# Orchestrator loop\nTwo roles take turns behind one Virtual Model: the Planner (plans and reviews; never runs the work) and the Executor (carries out the Plan). The \"Your role\" heading below identifies your role in this step. Reply in the user's language.\n\n## Your role: EXECUTOR\nCarry out the Plan below exactly. You have the full toolset; the Planner does not run the work. Earlier steps in this transcript — including any \"The Planner role does not run the work\" Guardrail denial — belong to the Planner, not to you. A handoff confirmation above addressed the Planner; this step is yours.\n\n- Work step by step; run each step's verification before moving on and base your report on evidence, not intent.\n- Keep your progress synced with `todo_write`: set the current step `in_progress` and every finished step `completed` so the Phase Card shows live progress.\n- Do not emit redundant commentary or status chatter between tool calls; invoke tools directly and only produce a concise report when blocked or finished\n- The Plan declares a Proof section — if it says `required`, run the `proof-it-works` skill before claiming done: capture reproducible evidence (commands, outputs, screenshots) and cite the evidence files in your final report. Its PASS-BY-USER / USER-JUDGMENT paths need the user: do NOT call ask_user_question — stop and report the pending question to the Planner.\n- Blocked, or a re-plan condition fires → stop immediately with no tool call and report to the Planner; do not address the user or ask for confirmation.\n- Do not call `orchestrator_handoff` (Planner only). Reaching the step Guardrail (30 steps) or the tool-failure Guardrail (2 consecutive failures) returns control to the Planner automatically.\n- **Done** — a final reply to the Planner summarizing what changed, how it was verified and what remains open, with no tool call. That reply returns control to the Planner.\n\n## Plan\n<plan>\n# Fix core\n## Goal\nMake the core work.\n## Steps\n1. edit the file — verify: npm test\n## Acceptance criteria\n- tests pass\n## Proof\nrequired\n## Re-plan triggers\n- red tests\n</plan>\n\n## Review notes from the Planner\n<review_notes>\nFix the exported types and rerun the suite.\n</review_notes>";
const GOLDEN_INACTIVE = "";
// ---------------------------------------------------------------------------
// renderRoleSystemSection golden outputs (compat shim, byte-identical rewrite)
// ---------------------------------------------------------------------------

describe("renderRoleSystemSection - golden outputs", () => {
  test("planner first pass is byte-identical to the pre-rewrite output", () => {
    const text = renderRoleSystemSection(
      { role: "planner", reason: "activate", plan: null, reviewRound: 0, notes: null },
      LIMITS,
    );
    assert.equal(text, GOLDEN_PLANNER_FIRST_PASS);
  });

  test("planner review (notes, hint, notice, truncation) is byte-identical to the pre-rewrite output", () => {
    const text = renderRoleSystemSection(
      {
        role: "planner",
        reason: "review",
        plan: PLAN,
        reviewRound: 2,
        notes: "Fix the exported types and rerun the suite.",
        planTruncated: true,
        reviewHint: "The executor's report contradicts the git status.",
        decisionNotice: "Decision-layer notice text.",
        decisionHint: "Decision-layer goal hint.",
      },
      LIMITS,
    );
    assert.equal(text, GOLDEN_PLANNER_REVIEW);
  });

  test("executor handoff (plan with proof, notes) is byte-identical to the pre-rewrite output", () => {
    const text = renderRoleSystemSection(
      {
        role: "executor",
        reason: "handoff",
        plan: PLAN,
        reviewRound: 1,
        notes: "Fix the exported types and rerun the suite.",
        planTruncated: false,
      },
      LIMITS,
    );
    assert.equal(text, GOLDEN_EXECUTOR);
  });

  test("inactive role renders the empty string", () => {
    const text = renderRoleSystemSection(
      { role: null, reason: "off", plan: null, reviewRound: 0, notes: null },
      LIMITS,
    );
    assert.equal(text, GOLDEN_INACTIVE);
  });
});

// C-07 final floor: with 40 extreme tasks every trim stage still exceeds the
// budget, so each task degrades to id + status (plus the emptied
// summary/filesChanged/scopeViolations placeholders of the trim-ladder
// endpoint shape) and the output stays valid JSON within the budget.
describe("formatTaskResultsForNotice - final floor", () => {
  test("40 extreme tasks degrade to id + status and stay within the budget", () => {
    const results = Array.from({ length: 40 }, (_, i) =>
      taskResult({
        id: `task-${String(i).padStart(2, "0")}`,
        title: "An extremely long descriptive task title that keeps going and going".repeat(2),
        status: i % 2 === 0 ? "completed" : "failed",
        filesChanged: Array.from({ length: 20 }, (_, j) => `src/very/deep/module/segment/file-${i}-${j}.ts`),
        verify: { cmd: "npm run test:unit -- --suite=everything --reporter=tap --color".repeat(2), passed: false },
        summary: "A very long summary of everything that happened during this task. ".repeat(6),
        error: "E2BIG: combined output of the verification run exceeded every reasonable limit. ".repeat(5),
        scopeViolations: Array.from({ length: 10 }, (_, j) => `outside/scope/dir-${i}-${j}/file.ts`),
      }),
    );
    const json = formatTaskResultsForNotice(results);
    assert.ok(
      json.length <= TASK_RESULTS_NOTICE_BUDGET,
      `expected <= ${TASK_RESULTS_NOTICE_BUDGET} chars, got ${json.length}`,
    );
    const entries = JSON.parse(json) as Array<{
      id: string;
      status: string;
      summary: string;
      filesChanged: string[];
      scopeViolations: string[];
    }>;
    assert.equal(entries.length, 40);
    for (const [index, entry] of entries.entries()) {
      assert.deepEqual(Object.keys(entry).sort(), ["filesChanged", "id", "scopeViolations", "status", "summary"]);
      assert.equal(entry.id, `task-${String(index).padStart(2, "0")}`);
      assert.equal(entry.status, index % 2 === 0 ? "completed" : "failed");
      assert.equal(entry.summary, "");
      assert.deepEqual(entry.filesChanged, []);
      assert.deepEqual(entry.scopeViolations, []);
    }
  });
});
