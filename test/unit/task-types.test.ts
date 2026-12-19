/**
 * Unit tests for the task graph shared types and constants
 * (`src/core/task-types.ts`): the exported limit constants' values and the
 * task id grammar enforced by `TASK_ID_RE`.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  MAX_PLAN_TASKS,
  TASK_ERROR_MAX_CHARS,
  TASK_ID_RE,
  TASK_INSTRUCTION_MAX_CHARS,
  TASK_RESULTS_NOTICE_BUDGET,
  TASK_SUMMARY_MAX_CHARS,
  TASK_TITLE_MAX_CHARS,
  TASK_VERIFY_MAX_CHARS,
} from "../../src/core/task-types.ts";

describe("task-types constants", () => {
  test("limit constants have their design values", () => {
    assert.equal(MAX_PLAN_TASKS, 20);
    assert.equal(TASK_TITLE_MAX_CHARS, 120);
    assert.equal(TASK_INSTRUCTION_MAX_CHARS, 2000);
    assert.equal(TASK_VERIFY_MAX_CHARS, 500);
    assert.equal(TASK_SUMMARY_MAX_CHARS, 300);
    assert.equal(TASK_ERROR_MAX_CHARS, 240);
    assert.equal(TASK_RESULTS_NOTICE_BUDGET, 6000);
  });
});

describe("TASK_ID_RE", () => {
  test("regex value", () => {
    assert.equal(TASK_ID_RE.source, "^[a-z][a-z0-9_-]{0,23}$");
    assert.equal(TASK_ID_RE.flags, "");
  });

  test("accepts well-formed ids", () => {
    assert.ok(TASK_ID_RE.test("a"));
    assert.ok(TASK_ID_RE.test("a-b_1"));
  });

  test("rejects a leading uppercase id", () => {
    assert.equal(TASK_ID_RE.test("Ab"), false);
  });

  test("rejects an id longer than 24 chars", () => {
    assert.equal(TASK_ID_RE.test("a".repeat(25)), false);
  });
});
