import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  effectivePlannerExtraTools,
  executorDenialReason,
  PLANNER_ALLOWED_TOOLS,
  PLANNER_DENIED_GROUPS,
  PLANNER_EXTRA_TOOL_RE,
  normalizePlannerExtraTools,
  plannerDenialReason,
} from "../../src/core/policy.ts";

// Ported from dsh-orchestrator v1.7.0 `src/test/config.test.ts:149-216`,
// adapted to the pi-orchestrator tool surface (no goal tools, no
// working_directory; payload guards are topic_observe / topic_save).

describe("PLANNER_EXTRA_TOOL_RE - valid extra tool names", () => {
  test("accepts alphanumeric starts, inner punctuation, and the 128-char limit", () => {
    for (const name of ["a", "a-b_1", "Ab", "webfetch", "billion-context:compress", "mcp__jev__check", "my.plugin/read"]) {
      assert.equal(PLANNER_EXTRA_TOOL_RE.test(name), true, name);
    }
    assert.equal(PLANNER_EXTRA_TOOL_RE.test("x".repeat(128)), true, "128 chars is the limit");
    assert.equal(PLANNER_EXTRA_TOOL_RE.test("x".repeat(129)), false, "over 128 chars");
    assert.equal(PLANNER_EXTRA_TOOL_RE.test(""), false);
    assert.equal(PLANNER_EXTRA_TOOL_RE.test("-starts-with-dash"), false);
    assert.equal(PLANNER_EXTRA_TOOL_RE.test("bad name"), false);
    assert.equal(PLANNER_EXTRA_TOOL_RE.test("bad,name"), false);
    assert.equal(PLANNER_EXTRA_TOOL_RE.test('bad"quote'), false);
    assert.equal(PLANNER_EXTRA_TOOL_RE.test("bad\nline"), false);
  });
});

describe("normalizePlannerExtraTools", () => {
  test("trims, preserves case, deduplicates, and rejects invalid or injection-like names", () => {
    assert.deepEqual(
      normalizePlannerExtraTools([
        " webfetch ", "WebFetch", "webfetch", "billion-context:compress", "mcp__jev__check",
        "my.plugin/read", "a", "", "<bad>", "bad name", "bad,name", 'bad"quote', "bad\nline",
        "x".repeat(129), "x".repeat(128), 42, null, undefined, "-starts-with-dash",
      ]),
      ["webfetch", "WebFetch", "billion-context:compress", "mcp__jev__check", "my.plugin/read", "a", "x".repeat(128)],
    );
    assert.deepEqual(normalizePlannerExtraTools(undefined), []);
    assert.deepEqual(normalizePlannerExtraTools(["<script>"]), []);
  });
});

describe("effectivePlannerExtraTools", () => {
  test("excludes built-in PLANNER_ALLOWED_TOOLS names", () => {
    assert.ok(PLANNER_ALLOWED_TOOLS.has("read"));
    assert.ok(PLANNER_ALLOWED_TOOLS.has("grep"));
    assert.deepEqual(
      effectivePlannerExtraTools(["read", "webfetch", "grep", "compress", "webfetch"]),
      ["webfetch", "compress"],
    );
    assert.deepEqual(effectivePlannerExtraTools(["read", "grep"]), []);
    assert.deepEqual(effectivePlannerExtraTools([]), []);
    assert.deepEqual(effectivePlannerExtraTools(undefined), []);
  });

  test("excludes orchestrator-owned names (S-1): a listed task_update stays behind the role gate", () => {
    assert.deepEqual(
      effectivePlannerExtraTools(["webfetch", "orchestrator_task_update", "git_inspect"]),
      ["webfetch"],
    );
    assert.deepEqual(effectivePlannerExtraTools(["orchestrator_task_update"]), []);
  });
});

describe("plannerDenialReason - extraTools context", () => {
  test("allows names in context.extraTools and keeps unlisted tools denied", () => {
    const context = { extraTools: new Set(["webfetch", "compress"]) };
    assert.equal(plannerDenialReason("webfetch", undefined, context), null);
    assert.equal(plannerDenialReason("compress", {}, context), null);
    const denied = plannerDenialReason("bash", undefined, context);
    assert.ok(denied !== null);
    assert.match(denied, /does not run the work/);
    // Case-sensitive: extra tool names match exactly.
    assert.ok(plannerDenialReason("WebFetch", undefined, context) !== null);
    // Historical two-argument call (no context) keeps the conservative path.
    assert.ok(plannerDenialReason("webfetch", {}) !== null);
  });

  test("enforces built-in per-call payload guards even when the name is listed in extraTools", () => {
    const context = { extraTools: new Set(["topic_observe", "topic_save"]) };
    assert.match(
      String(plannerDenialReason("topic_observe", { kind: "note", text: "x" }, context)),
      /kind must be decision, finding, constraint, or question/,
    );
    assert.equal(plannerDenialReason("topic_observe", { kind: "finding", text: "x" }, context), null);
    assert.match(
      String(plannerDenialReason("topic_save", { status: "weird" }, context)),
      /status must be draft, stable, or deprecated/,
    );
    assert.equal(plannerDenialReason("topic_save", { status: "draft" }, context), null);
  });

  test("allows explicitly configured names from PLANNER_DENIED_GROUPS (pure passthrough)", () => {
    const names = PLANNER_DENIED_GROUPS.flatMap((group) => group.tools);
    const context = { extraTools: new Set(names) };
    for (const name of names) {
      assert.equal(plannerDenialReason(name, undefined, context), null, `${name} must pass through as configured`);
    }
  });
});

describe("executorDenialReason", () => {
  test("denies only ask_user_question; everything else is allowed", () => {
    const reason = executorDenialReason("ask_user_question");
    assert.ok(reason !== null && reason.length > 0);
    assert.match(reason, /planner-only/);
    for (const name of ["bash", "read", "edit", "git_inspect", "orchestrator_task_update", ""]) {
      assert.equal(executorDenialReason(name), null, name);
    }
  });
});
