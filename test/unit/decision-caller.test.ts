/**
 * Unit tests for the decision-layer caller (`src/core/decision/caller.ts`):
 * off/skipped/failed/ok semantics, the stats invariants
 * (`failures ⊆ calls`, `skipped` outside both), confidence derivation,
 * the hint renderers and state truncation. The registry is a mock — no
 * network, no host.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { decisionCaller, truncateState, STATE_MAX_CHARS } from "../../src/core/decision/caller.ts";
import type { DecisionCallerDeps, DecisionRegistryLike, DecisionConfigSlice } from "../../src/core/decision/caller.ts";
import type { DecisionOutcome } from "../../src/core/decision/caller.ts";

function config(overrides: Partial<DecisionConfigSlice> = {}): DecisionConfigSlice {
  return {
    decisionEnabled: true,
    decisionClassify: true,
    decisionReview: true,
    decisionGoal: true,
    decisionBackend: "",
    decisionModel: "",
    decisionTimeoutMs: 1000,
    ...overrides,
  };
}

/** A mock registry whose classify() records calls and answers as told. */
function mockRegistry(
  impl: (context: unknown) => { stopReason: "stop" | "error" | "aborted"; answers?: Record<string, unknown>; errorMessage?: string },
  log: { calls: number },
): DecisionRegistryLike {
  return {
    findOfType: (_type, provider, modelId) => {
      // Simulate the catalog: only the two known providers resolve.
      if (provider === "typesafe" || provider === "opencode-go") {
        return { id: modelId, provider } as never;
      }
      return undefined;
    },
    classify: async (_model, context) => {
      log.calls += 1;
      const outcome = impl(context);
      return {
        api: "typesafe-system-one",
        provider: "typesafe",
        model: "jev-latest",
        answers: (outcome.answers ?? {}) as never,
        stopReason: outcome.stopReason,
        ...(outcome.errorMessage !== undefined ? { errorMessage: outcome.errorMessage } : {}),
        timestamp: Date.now(),
      } as never;
    },
  };
}

function deps(
  cfg: DecisionConfigSlice,
  registry: DecisionRegistryLike | null,
  extra: Partial<DecisionCallerDeps> = {},
): DecisionCallerDeps {
  return { config: () => cfg, registry, ...extra };
}

describe("decision caller — gate semantics", () => {
  test("master off: zero registry interaction, zero stats movement", async () => {
    const log = { calls: 0 };
    const caller = decisionCaller(deps(config({ decisionEnabled: false }), mockRegistry(() => ({ stopReason: "stop", answers: {} }), log)));
    const result = await caller.classify("text");
    assert.deepEqual(result, { kind: "off" });
    assert.equal(log.calls, 0);
    assert.deepEqual(caller.getStats(), { calls: 0, failures: 0, skipped: 0, bySite: { classify: 0, review: 0, goal: 0 } });
  });

  test("site switches gate their own call: review off, classify on", async () => {
    const log = { calls: 0 };
    const caller = decisionCaller(
      deps(config({ decisionReview: false }), mockRegistry(() => ({ stopReason: "stop", answers: {} }), log)),
    );
    const review = await caller.review("report", null);
    assert.equal(review.kind, "off");
    assert.equal(log.calls, 0);
    const classify = await caller.classify("text");
    assert.equal(classify.kind, "failed"); // empty answers from the mock
    assert.equal(log.calls, 1);
  });

  test("null registry: skipped, failed/no-registry, calls stays 0", async () => {
    const caller = decisionCaller(deps(config(), null));
    const result = await caller.classify("text");
    assert.equal(result.kind, "failed");
    assert.equal((result as { code: string }).code, "no-registry");
    const stats = caller.getStats();
    assert.equal(stats.skipped, 1);
    assert.equal(stats.calls, 0);
    assert.equal(stats.failures, 0);
  });

  test("unknown backend provider: failed/backend counted as skipped", async () => {
    const log = { calls: 0 };
    const emptyCatalog: DecisionRegistryLike = {
      findOfType: () => undefined,
      classify: async () => ({ stopReason: "stop", answers: {} } as never),
    };
    const caller = decisionCaller(deps(config(), emptyCatalog));
    const result = await caller.classify("text");
    assert.equal(result.kind, "failed");
    assert.match((result as { message: string }).message, /no classifier model/);
    assert.equal(log.calls, 0);
    assert.equal(caller.getStats().skipped, 1);
    assert.equal(caller.getStats().calls, 0);
  });

  test("backend resolution: '' -> typesafe/jev-latest, opencode-go -> jev-1.14", async () => {
    const seen: string[] = [];
    const registry: DecisionRegistryLike = {
      findOfType: (_type, provider, modelId) => {
        seen.push(`${provider}/${modelId}`);
        return { id: modelId, provider } as never;
      },
      classify: async () => ({
        api: "x", provider: "p", model: "m",
        answers: { kind: { type: "choice", choice: "request", confidence: 0.9 } },
        stopReason: "stop", timestamp: 0,
      } as never),
    };
    const byDefault = decisionCaller(deps(config(), registry));
    await byDefault.classify("x");
    assert.deepEqual(seen, ["typesafe/jev-latest"]);
    const byGo = decisionCaller(deps(config({ decisionBackend: "opencode-go" }), registry));
    await byGo.classify("x");
    assert.deepEqual(seen, ["typesafe/jev-latest", "opencode-go/jev-1.14"]);
  });
});

describe("decision caller — outcome mapping and stats", () => {
  test("stopReason error: failed/error counted in failures AND calls", async () => {
    const log = { calls: 0 };
    const caller = decisionCaller(
      deps(config(), mockRegistry(() => ({ stopReason: "error", errorMessage: "boom" }), log)),
    );
    const result = await caller.classify("text");
    assert.equal(result.kind, "failed");
    assert.equal((result as { code: string }).code, "error");
    assert.equal((result as { message: string }).message, "boom");
    const stats = caller.getStats();
    assert.equal(stats.calls, 1);
    assert.equal(stats.failures, 1); // failures ⊆ calls
    assert.equal(stats.skipped, 0);
  });

  test("stopReason aborted: failed/timeout", async () => {
    const log = { calls: 0 };
    const caller = decisionCaller(
      deps(config(), mockRegistry(() => ({ stopReason: "aborted" }), log)),
    );
    const result = await caller.goal("context");
    assert.equal(result.kind, "failed");
    assert.equal((result as { code: string }).code, "timeout");
  });

  test("ok: answers, confidence and latency land; bySite counts", async () => {
    const log = { calls: 0 };
    let tick = 0;
    const caller = decisionCaller(
      deps(config(), mockRegistry(() => ({
        stopReason: "stop",
        answers: {
          kind: { type: "choice", choice: "request", confidence: 0.88 },
          multi: { type: "bool", probability: 0.2 },
        },
      }), log), { now: () => { tick += 50; return tick; } }),
    );
    const result = await caller.classify("text", "m1");
    assert.equal(result.kind, "ok");
    assert.equal((result as { confidence: number }).confidence, 0.88);
    assert.equal((result as { model: string }).model, "jev-latest");
    const stats = caller.getStats();
    assert.equal(stats.calls, 1);
    assert.equal(stats.bySite.classify, 1);
  });

  test("bool confidence is |probability - 0.5| * 2", async () => {
    const log = { calls: 0 };
    const caller = decisionCaller(
      deps(config(), mockRegistry(() => ({
        stopReason: "stop",
        answers: { needs_goal: { type: "bool", probability: 0.9 }, looks_complete: { type: "bool", probability: 0.5 } },
      }), log)),
    );
    const result = await caller.goal("x");
    assert.equal((result as { confidence: number }).confidence, 0.8); // |0.9-0.5|*2
  });

  test("review combines report+plan state and classifies per site", async () => {
    const log = { calls: 0 };
    const seenStates: unknown[] = [];
    const caller = decisionCaller(
      deps(
        config(),
        mockRegistry((context) => {
          seenStates.push((context as { state: unknown }).state);
          return {
            stopReason: "stop",
            answers: {
              verdict: { type: "choice", choice: "accept", confidence: 0.91 },
              criteria_met: { type: "bool", probability: 0.8 },
            },
          };
        }, log),
      ),
    );
    const result = await caller.review("the report", "# The plan");
    assert.equal((result as { confidence: number }).confidence, 0.91);
    assert.deepEqual(seenStates[0], { plan: "# The plan", report: "the report" });
    // Without a plan only the report travels.
    await caller.review("the report", null);
    assert.deepEqual(seenStates[1], { report: "the report" });
    assert.equal(caller.getStats().bySite.review, 2);
  });

  test("telemetry hook receives flattened outcomes; a throwing sink never breaks the call", async () => {
    const log = { calls: 0 };
    const outcomes: DecisionOutcome[] = [];
    const caller = decisionCaller(
      deps(config(), mockRegistry(() => ({
        stopReason: "stop",
        answers: { kind: { type: "choice", choice: "status", confidence: 0.7 } },
      }), log), {
        onResult: (outcome) => {
          outcomes.push(outcome);
          throw new Error("sink bug");
        },
      }),
    );
    const result = await caller.classify("text", "m9");
    assert.equal(result.kind, "ok");
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0]?.site, "classify");
    assert.equal(outcomes[0]?.messageId, "m9");
    assert.equal(outcomes[0]?.primary, "status");
    assert.equal(outcomes[0]?.confidence, 0.7);
  });
});

describe("decision caller — hint renderers", () => {
  test("classifyNotice renders kind, bundled-ask line and the marker reminder", async () => {
    const log = { calls: 0 };
    const caller = decisionCaller(
      deps(config(), mockRegistry(() => ({
        stopReason: "stop",
        answers: { kind: { type: "choice", choice: "change", confidence: 0.82 }, multi: { type: "bool", probability: 0.9 } },
      }), log)),
    );
    const notice = caller.classifyNotice(await caller.classify("text"));
    assert.match(notice ?? "", /Decision layer classified this message: change \(confidence 0\.82\)/);
    assert.match(notice ?? "", /bundle more than one independent ask/);
    assert.match(notice ?? "", /Classification: request\|change\|unrelated\|status\|cancel/);
    assert.equal(caller.classifyNotice({ kind: "off" }), undefined);
  });

  test("reviewHint renders the verdict and criteria line", async () => {
    const log = { calls: 0 };
    const caller = decisionCaller(
      deps(config(), mockRegistry(() => ({
        stopReason: "stop",
        answers: { verdict: { type: "choice", choice: "send-back", confidence: 0.64 }, criteria_met: { type: "bool", probability: 0.3 } },
      }), log)),
    );
    const hint = caller.reviewHint(await caller.review("r", null));
    assert.match(hint ?? "", /reviewed the executor's report: send-back \(confidence 0\.64\)/);
    assert.match(hint ?? "", /claiming at least one criterion without stating how it was checked/);
    assert.match(hint ?? "", /your review decides/);
  });

  test("goalHint renders both hints; off results render nothing", async () => {
    const log = { calls: 0 };
    const caller = decisionCaller(
      deps(config(), mockRegistry(() => ({
        stopReason: "stop",
        answers: { needs_goal: { type: "bool", probability: 0.95 } },
      }), log)),
    );
    const hint = caller.goalHint(await caller.goal("task"));
    assert.match(hint ?? "", /needs a session goal/);
    assert.doesNotMatch(hint ?? "", /finished/);
    assert.equal(caller.goalHint({ kind: "off" }), undefined);
  });
});

describe("truncateState", () => {
  test("keeps short text and marks long text with the omitted budget", () => {
    const short = truncateState("hello");
    assert.deepEqual(short, { text: "hello", truncated: false });
    const long = truncateState("x".repeat(STATE_MAX_CHARS + 500));
    assert.equal(long.truncated, true);
    assert.ok(long.text.startsWith("x".repeat(STATE_MAX_CHARS)));
    assert.match(long.text, /\[truncated: 500 characters omitted\]$/);
  });
});
