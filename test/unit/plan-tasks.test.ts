/**
 * Unit tests for static task-graph validation (`src/core/plan-tasks.ts`):
 * path normalization/overlap, DAG acceptance and topological order, id /
 * length / traversal rejections, dependency integrity, concurrency conflicts,
 * the over-split guard, `mode: "subagent"` normalization and single-task
 * plans. Ported from `dsh-orchestrator/src/test/plan-validator.test.ts`
 * (minus the removed `parallelizable` verdict).
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PlanTaskSpec } from "../../src/core/task-types.ts";
import { normalizeScopePath, pathsOverlap, validatePlanTasks } from "../../src/core/plan-tasks.ts";

const task = (over: Partial<PlanTaskSpec> & { id: string }): PlanTaskSpec => ({
  dependsOn: [],
  writes: [],
  title: `Task ${over.id}`,
  instruction: "Implement module changes cleanly and check edge cases thoroughly.",
  verify: "npm test",
  ...over,
});

describe("normalizeScopePath / pathsOverlap", () => {
  test("handles files, dirs, and globs accurately", () => {
    assert.equal(normalizeScopePath("./src\\foo//bar/"), "src/foo/bar");
    assert.equal(normalizeScopePath("./"), ".");
    assert.equal(pathsOverlap("./", "src/a.ts"), true);
    assert.equal(pathsOverlap(".", "src/a.ts"), true);
    assert.equal(pathsOverlap("src/a.ts", "src/a.ts"), true);
    assert.equal(pathsOverlap("src", "src/a.ts"), true);
    assert.equal(pathsOverlap("src/a.ts", "src"), true);
    assert.equal(pathsOverlap("src/*.ts", "src/a.ts"), true);
    assert.equal(pathsOverlap("**/*.ts", "src/nested/a.ts"), true);
    assert.equal(pathsOverlap("*.md", "src/a.ts"), false);
    assert.equal(pathsOverlap("src/a.ts", "src/b.ts"), false);
    assert.equal(pathsOverlap("src/api/a.ts", "src/ui/b.ts"), false);
  });
});

describe("validatePlanTasks", () => {
  test("accepts a diamond DAG and computes topological order and wave width", () => {
    const res = validatePlanTasks(
      [
        task({ id: "t1", writes: ["src/contract.ts"] }),
        task({ id: "t2", dependsOn: ["t1"], writes: ["src/a.ts"] }),
        task({ id: "t3", dependsOn: ["t1"], writes: ["src/b.ts"] }),
        task({ id: "t4", dependsOn: ["t2", "t3"], writes: ["src/index.ts"], mode: "inline" }),
      ],
      {
        dependencyAnalysis: "t1 defines contract; t2/t3 are independent; t4 integrates.",
        requireDependencyAnalysis: true,
      },
    );

    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.equal(res.maxWaveWidth, 2);
    assert.equal(res.order[0], "t1");
    assert.equal(res.order[3], "t4");
  });

  test("rejects missing dependencyAnalysis when >=2 tasks, invalid ids, and traversal", () => {
    const missingAnalysis = validatePlanTasks(
      [task({ id: "t1", writes: ["src/a.ts"] }), task({ id: "t2", writes: ["src/b.ts"] })],
      { dependencyAnalysis: "   ", requireDependencyAnalysis: true },
    );
    assert.equal(missingAnalysis.ok, false);
    assert.match(missingAnalysis.errors[0]!, /dependencyAnalysis/);

    const badIdAndTraversal = validatePlanTasks([task({ id: "1bad", writes: ["../outside.ts"] })]);
    assert.equal(badIdAndTraversal.ok, false);
    assert.ok(badIdAndTraversal.errors.some((e) => e.includes("id must match")));
    assert.ok(badIdAndTraversal.errors.some((e) => e.includes("traversal")));
  });

  test("rejects self-dependency, dangling dependency, and cycles with cycle path", () => {
    const selfDep = validatePlanTasks([task({ id: "t1", dependsOn: ["t1"], writes: ["a.ts"] })]);
    assert.equal(selfDep.ok, false);
    assert.match(selfDep.errors[0]!, /cannot depend on itself/);

    const dangling = validatePlanTasks([task({ id: "t1", dependsOn: ["missing"], writes: ["a.ts"] })]);
    assert.equal(dangling.ok, false);
    assert.match(dangling.errors[0]!, /unknown task "missing"/);

    const cycle = validatePlanTasks(
      [
        task({ id: "t1", dependsOn: ["t3"], writes: ["a.ts"] }),
        task({ id: "t2", dependsOn: ["t1"], writes: ["b.ts"] }),
        task({ id: "t3", dependsOn: ["t2"], writes: ["c.ts"] }),
      ],
      { dependencyAnalysis: "test cycle", requireDependencyAnalysis: true },
    );
    assert.equal(cycle.ok, false);
    assert.match(cycle.errors[0]!, /cycle detected:/);
    assert.match(cycle.errors[0]!, /->/);
  });

  test("detects concurrent write and sharedResource conflicts, allows serialized writes", () => {
    const conflict = validatePlanTasks(
      [task({ id: "t1", writes: ["src/utils"] }), task({ id: "t2", writes: ["src/utils/helper.ts"] })],
      { dependencyAnalysis: "parallel", requireDependencyAnalysis: true },
    );
    assert.equal(conflict.ok, false);
    assert.match(conflict.errors[0]!, /concurrent write conflict/);

    const sharedResConflict = validatePlanTasks(
      [
        task({ id: "t1", writes: ["src/a.ts"], sharedResources: ["lockfile"] }),
        task({ id: "t2", writes: ["src/b.ts"], sharedResources: ["lockfile"] }),
      ],
      { dependencyAnalysis: "parallel", requireDependencyAnalysis: true },
    );
    assert.equal(sharedResConflict.ok, false);
    assert.match(sharedResConflict.errors[0]!, /sharedResource "lockfile"/);

    // Serialized via dependsOn: valid, and the wave width collapses to 1.
    const serialized = validatePlanTasks(
      [
        task({ id: "t1", writes: ["src/a.ts"], sharedResources: ["lockfile"] }),
        task({ id: "t2", dependsOn: ["t1"], writes: ["src/b.ts"], sharedResources: ["lockfile"] }),
      ],
      { dependencyAnalysis: "serial chain", requireDependencyAnalysis: true },
    );
    assert.equal(serialized.ok, true);
    assert.equal(serialized.maxWaveWidth, 1);
  });

  test("enforces anti-over-splitting and allows concurrent read-only tasks", () => {
    const singleFile = validatePlanTasks(
      [
        task({ id: "t1", writes: ["src/index.ts"] }),
        task({ id: "t2", dependsOn: ["t1"], writes: ["src/index.ts"] }),
      ],
      { dependencyAnalysis: "same file", requireDependencyAnalysis: true },
    );
    assert.equal(singleFile.ok, false);
    assert.match(singleFile.errors[0]!, /over-split single-file plan/);

    const readOnly = validatePlanTasks(
      [
        task({ id: "r1", writes: [], instruction: "Inspect auth module." }),
        task({ id: "r2", writes: [], instruction: "Inspect payment module thoroughly and document findings." }),
      ],
      { dependencyAnalysis: "parallel read-only audits", requireDependencyAnalysis: true },
    );
    assert.equal(readOnly.ok, true);
    assert.equal(readOnly.warnings.length, 1);
  });

  test("accepts mode \"subagent\" by normalizing it to inline", () => {
    const res = validatePlanTasks(
      [
        task({ id: "t1", writes: ["src/contract.ts"], mode: "subagent" }),
        task({ id: "t2", dependsOn: ["t1"], writes: ["src/a.ts"], mode: "subagent" }),
        task({ id: "t3", dependsOn: ["t1"], writes: ["src/b.ts"], mode: "inline" }),
      ],
      {
        dependencyAnalysis: "t1 defines contract; t2 and t3 consume it independently.",
        requireDependencyAnalysis: true,
      },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.equal(res.maxWaveWidth, 2);
    assert.deepEqual(res.order, ["t1", "t2", "t3"]);

    const rejected = validatePlanTasks([task({ id: "t1", writes: ["a.ts"], mode: "parallel" as never })]);
    assert.equal(rejected.ok, false);
    assert.ok(rejected.errors.some((e) => e.includes("mode must be")));
  });

  test("accepts a single well-formed task", () => {
    const res = validatePlanTasks([task({ id: "solo", writes: ["src/only.ts"] })]);
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(res.warnings, []);
    assert.deepEqual(res.order, ["solo"]);
    assert.equal(res.maxWaveWidth, 1);
  });
});

// Golden equivalence for WP-03b: outputs captured from the pre-change module
// before task-ledger.ts stopped carrying its private normalizeScopePath copy.
// One deliberate deviation since the capture: "./" normalizes to "." (whole
// repository) instead of "" (R-6).
describe("normalizeScopePath golden (WP-03b)", () => {
  test("outputs match the values captured from the pre-change module", () => {
    const inputs = [
      "src/a.ts",
      "./src\\foo//bar/",
      "src/",
      "./",
      ".",
      "",
      "  src/x.ts  ",
      "a\\b\\c.ts",
      "././src",
      "..",
      "../x",
      "/abs/path/",
      "src//deep///f.ts",
      "*",
      "src/*.ts",
    ];
    const expected = [
      "src/a.ts",
      "src/foo/bar",
      "src",
      ".",
      ".",
      "",
      "src/x.ts",
      "a/b/c.ts",
      "src",
      "..",
      "../x",
      "/abs/path",
      "src/deep/f.ts",
      "*",
      "src/*.ts",
    ];
    assert.deepEqual(inputs.map(normalizeScopePath), expected);
  });
});

describe("validatePlanTasks non-object elements (R-7)", () => {
  test("null / number / string / array elements are rejected without throwing", () => {
    for (const element of [null, 42, "x", []]) {
      const res = validatePlanTasks([element as unknown as PlanTaskSpec]);
      assert.equal(res.ok, false);
      assert.deepEqual(res.order, []);
      assert.ok(res.errors.length > 0, `expected errors for ${JSON.stringify(element)}`);
      if (element === null || typeof element !== "object") {
        assert.ok(
          res.errors.some((e) => e.includes("must be an object")),
          `expected a "must be an object" error for ${JSON.stringify(element)}: ${res.errors.join("; ")}`,
        );
      }
    }
  });

  test("a valid task next to a non-object element still reports the bad slot", () => {
    const res = validatePlanTasks([task({ id: "ok" }), null as unknown as PlanTaskSpec]);
    assert.equal(res.ok, false);
    assert.match(res.errors.join("\n"), /tasks\[1\] must be an object/);
  });
});
