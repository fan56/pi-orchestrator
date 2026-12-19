import assert from "node:assert/strict";
import { test } from "node:test";

import { decisionStyleUnanswered } from "../../src/core/decision-style.ts";
import type { DecisionStyle } from "../../src/core/decision-style.ts";
import type { TaskRecord, TaskRunState } from "../../src/core/task-types.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";

function taskFixture(id: string): TaskRecord {
  return {
    id,
    title: `Task ${id}`,
    dependsOn: [],
    writes: [],
    mode: "inline",
    status: "pending",
    verifyCmd: "true",
    filesChanged: [],
    scopeViolations: [],
  };
}

function taskRunFixture(): TaskRunState {
  return {
    round: 1,
    order: ["t-1"],
    tasks: [taskFixture("t-1")],
    failurePolicy: "continue",
  };
}

// ---------------------------------------------------------------------------
// Initial values and writability (WP-09a)
// ---------------------------------------------------------------------------

test("taskRun and decisionStyle start as null", () => {
  const runtime = createSessionRuntime();
  assert.equal(runtime.taskRun, null);
  assert.equal(runtime.decisionStyle, null);
});

test("taskRun and decisionStyle are writable and read back", () => {
  const runtime = createSessionRuntime();
  const taskRun = taskRunFixture();
  const decisionStyle: DecisionStyle = decisionStyleUnanswered();

  runtime.taskRun = taskRun;
  runtime.decisionStyle = decisionStyle;

  assert.equal(runtime.taskRun, taskRun);
  assert.equal(runtime.decisionStyle, decisionStyle);
});

// The session lifecycle events (`session_start` / `session_tree` /
// `session_shutdown`) reset both fields next to `resetRunTracking()`; the
// event wiring itself lives in the host hooks, so the unit test exercises the
// reset method those events call.
test("resetFeatureFields clears taskRun and decisionStyle on each session event", () => {
  const runtime = createSessionRuntime();

  for (const sessionEvent of ["session_start", "session_tree", "session_shutdown"] as const) {
    runtime.taskRun = taskRunFixture();
    runtime.decisionStyle = decisionStyleUnanswered();

    runtime.resetFeatureFields();

    assert.equal(runtime.taskRun, null, sessionEvent);
    assert.equal(runtime.decisionStyle, null, sessionEvent);
  }
});

// ---------------------------------------------------------------------------
// resetSessionScopedState clears the decision hint slots and the gesture mark
// ---------------------------------------------------------------------------

test("resetSessionScopedState clears the three decision slots and the slash gesture marker", () => {
  const runtime = createSessionRuntime();
  runtime.taskRun = taskRunFixture();
  runtime.decisionStyle = decisionStyleUnanswered();
  runtime.pendingAbortResume = { kind: "planner-review" };
  runtime.decisionReviewHint = "stale review hint";
  runtime.decisionClassifyNotice = "stale classify notice";
  runtime.decisionGoalHint = "stale goal hint";
  runtime.pendingSlashSkillName = "repo-audit";

  runtime.resetSessionScopedState();

  assert.equal(runtime.decisionReviewHint, null);
  assert.equal(runtime.decisionClassifyNotice, null);
  assert.equal(runtime.decisionGoalHint, null);
  assert.equal(runtime.pendingSlashSkillName, null);
  assert.equal(runtime.taskRun, null);
  assert.equal(runtime.pendingAbortResume, null);
  assert.equal(runtime.decisionStyle, null);
});
