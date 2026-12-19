import assert from "node:assert/strict";
import { test } from "node:test";

import {
  HOST_CONTINUATION_HARD_MAX,
  PI_DURABLE_SESSION_ID_ENV,
  isDurableHost,
  isFinalReview,
  reviewContinuationBudget,
} from "../../src/runtime/continuation-budget.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

test("exposes the documented host cap and env var name", () => {
  assert.equal(HOST_CONTINUATION_HARD_MAX, 5);
  assert.equal(PI_DURABLE_SESSION_ID_ENV, "PI_DURABLE_SESSION_ID");
});

// ---------------------------------------------------------------------------
// isDurableHost
// ---------------------------------------------------------------------------

test("env missing the variable is not durable", () => {
  assert.equal(isDurableHost({}), false);
});

test("env with an empty-string value is not durable", () => {
  assert.equal(isDurableHost({ [PI_DURABLE_SESSION_ID_ENV]: "" }), false);
});

test("env with a non-empty session id is durable", () => {
  assert.equal(isDurableHost({ [PI_DURABLE_SESSION_ID_ENV]: "s-123" }), true);
});

test("reads env fresh on every call; no caching between calls", () => {
  const env: NodeJS.ProcessEnv = {};
  assert.equal(isDurableHost(env), false);

  env[PI_DURABLE_SESSION_ID_ENV] = "session-a";
  assert.equal(isDurableHost(env), true);

  env[PI_DURABLE_SESSION_ID_ENV] = "";
  assert.equal(isDurableHost(env), false);

  delete env[PI_DURABLE_SESSION_ID_ENV];
  assert.equal(isDurableHost(env), false);
});

// ---------------------------------------------------------------------------
// reviewContinuationBudget — decision table
// ---------------------------------------------------------------------------

test("non-durable host: budget is Infinity and final review never triggers", () => {
  const view = { used: 0, queuedInputs: 0, durable: false };
  assert.equal(reviewContinuationBudget(view), Number.POSITIVE_INFINITY);

  // Never final, no matter how many continuations were already spent.
  for (const used of [0, 1, 4, 5, 50, 1000]) {
    assert.equal(isFinalReview({ used, queuedInputs: 7, durable: false }), false);
  }
});

test("durable host with no queued inputs: budget is the host cap of 5", () => {
  assert.equal(reviewContinuationBudget({ used: 0, queuedInputs: 0, durable: true }), 5);
});

test("durable host with 2 queued inputs: budget is 3", () => {
  assert.equal(reviewContinuationBudget({ used: 0, queuedInputs: 2, durable: true }), 3);
});

test("durable host with queued inputs at or past the cap: budget floors at 1", () => {
  assert.equal(reviewContinuationBudget({ used: 0, queuedInputs: 5, durable: true }), 1);
  assert.equal(reviewContinuationBudget({ used: 0, queuedInputs: 9, durable: true }), 1);
});

// ---------------------------------------------------------------------------
// isFinalReview — used + 1 >= budget, only when budget is finite
// ---------------------------------------------------------------------------

test("durable budget 5: used 4 is the final review, used 3 is not", () => {
  assert.equal(isFinalReview({ used: 4, queuedInputs: 0, durable: true }), true);
  assert.equal(isFinalReview({ used: 3, queuedInputs: 0, durable: true }), false);
});

test("R7 boundary: over-budget chain (used 5) still final, never a new round", () => {
  assert.equal(isFinalReview({ used: 5, queuedInputs: 0, durable: true }), true);
});

test("queued inputs pull the final review earlier", () => {
  // budget = 3 → final at used 2.
  assert.equal(isFinalReview({ used: 2, queuedInputs: 2, durable: true }), true);
  assert.equal(isFinalReview({ used: 1, queuedInputs: 2, durable: true }), false);
});

test("budget floor 1: the very first review is the final one", () => {
  assert.equal(isFinalReview({ used: 0, queuedInputs: 5, durable: true }), true);
});
