import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  renderRoleSystemSection,
  staticOrchestratorPrompt,
  type RolePromptLimits,
  type RolePromptState,
} from "../../src/core/prompts.ts";

const LIMITS: RolePromptLimits = {
  executorStepCap: 30,
  toolFailThreshold: 2,
  maxReviewRounds: 10,
};

const PLAN = "# Fix core\n## Goal\nMake it work.\n## Steps\n1. edit\n## Acceptance criteria\n- tests pass";

function varyingRoleState(i: number): RolePromptState {
  const roles = [
    { role: "planner" as const, reason: "activate" as const, plan: null, reviewRound: 0 },
    {
      role: "planner" as const,
      reason: "review" as const,
      plan: PLAN,
      reviewRound: i % 5,
      reviewHint: i % 2 === 0 ? `Hint for turn ${i}` : undefined,
      decisionNotice: i % 3 === 0 ? `Notice for turn ${i}` : undefined,
    },
    {
      role: "executor" as const,
      reason: "handoff" as const,
      plan: PLAN,
      reviewRound: 0,
      executorSteps: i,
      consecutiveFailures: i % 3,
    },
  ];
  return roles[i % roles.length];
}

describe("staticOrchestratorPrompt - cache invariance", () => {
  test("byte-identical across 30 calls interleaved with role, round and hint changes", () => {
    const baseline = staticOrchestratorPrompt();
    for (let i = 0; i < 30; i += 1) {
      renderRoleSystemSection(varyingRoleState(i), LIMITS);
      assert.equal(staticOrchestratorPrompt(), baseline, `call ${i} must be byte-identical`);
    }
  });

  test("returns the same module constant reference semantics (non-empty, self-consistent)", () => {
    const a = staticOrchestratorPrompt();
    assert.ok(a.length > 0);
    assert.equal(a, staticOrchestratorPrompt());
  });

  test("carries the state protocol: always follow the latest <orchestrator-state>", () => {
    const text = staticOrchestratorPrompt();
    assert.match(text, /# Orchestrator loop/);
    assert.match(text, /Always follow the latest `<orchestrator-state>` notice/);
    assert.match(text, /<orchestrator-state role="executor">/);
  });

  test("search discipline: ls-files enumeration, $HOME ban, narrowing partial results", () => {
    const text = staticOrchestratorPrompt();
    assert.match(text, /Search discipline/);
    assert.match(text, /"ls-files"/);
    assert.match(text, /Never start a search from `\$HOME`/);
    assert.match(text, /Library\//);
    assert.match(text, /narrow the path \(or add a pathspec\) and retry/);
    assert.match(text, /git_inspect/);
  });

  test("planner first pass: audit, classification marker, plan format", () => {
    const text = staticOrchestratorPrompt();
    assert.match(text, /### Planner — First pass \(no active plan\)/);
    assert.match(text, /## Requirement audit \(first pass\)/);
    assert.match(text, /Classification: request\|change\|unrelated\|status\|cancel/);
    assert.match(text, /ask_user_question/);
    assert.match(text, /orchestrator_handoff\(plan\)/);
    assert.match(text, /## Acceptance criteria/);
    assert.match(text, /## Re-plan triggers/);
  });

  test("planner review: task_results ledger outranks executor prose, drill down by id, send back failed only", () => {
    const text = staticOrchestratorPrompt();
    assert.match(text, /### Planner — Review pass/);
    assert.match(text, /Trust the `<task_results>` ledger over the Executor's prose/);
    assert.match(text, /Drill down on failures or critical contract changes by task `id`/);
    assert.match(text, /targeted sub-plan fixing only the failed \/ blocked tasks/);
    assert.match(text, /orchestrator_handoff\(plan, notes\)/);
  });

  test("executor: serial order, per-task orchestrator_task_update, writes scope, no ask_user_question", () => {
    const text = staticOrchestratorPrompt();
    assert.match(text, /## Role: EXECUTOR/);
    assert.match(text, /run the tasks one at a time, strictly in the given `order` \(serial execution/);
    assert.match(text, /`orchestrator_task_update`/);
    assert.match(text, /Stay inside the task's `writes` scope/);
    assert.match(text, /Never call `ask_user_question`/);
    assert.match(text, /Do not call `orchestrator_handoff` \(Planner only\)/);
  });

  test("decision style rules: askStyle config, decision-style panel, categories", () => {
    const text = staticOrchestratorPrompt();
    assert.match(text, /Decision style/);
    assert.match(text, /`askStyle`/);
    assert.match(text, /id `decision-style`/);
    assert.match(text, /Technical decisions \/ Security decisions \/ Scope changes/);
    assert.match(text, /Session decision style/);
  });

  test("static section carries no per-session numeric state", () => {
    const text = staticOrchestratorPrompt();
    assert.doesNotMatch(text, /Review round \d/);
    assert.doesNotMatch(text, /step cap is \d/);
    assert.doesNotMatch(text, /threshold is \d/);
    assert.doesNotMatch(text, /unlimited/);
  });
});
