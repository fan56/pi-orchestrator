import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

import { NOTICES } from "../../src/core/prompts.ts";
import { ENTRY_ROLE } from "../../src/core/types.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";
import { planArtifactsDir } from "../../src/infra/plan-artifacts.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";
import type { SessionRuntime } from "../../src/runtime/session-runtime.ts";
import { createHandoffTool, skillRunPlan } from "../../src/tools/handoff.ts";
import type { HandoffResultDetails } from "../../src/tools/handoff.ts";

/**
 * WP-09 unit tests for the handoff tool: structured task-graph validation
 * (`tasks[]` + `dependencyAnalysis`), the serial task run lifecycle
 * (`runtime.taskRun`, `plan-<round>.tasks.json`), the `beforeFirstHandoff`
 * hook gate, `pendingOff` refusal and `skillRunPlan`.
 *
 * A real `SessionRuntime` is hydrated into the Planner role from a seeded
 * role entry; `pi` / `ctx` are recording stubs, and `PI_CODING_AGENT_DIR`
 * points at a temp dir so task-graph artifacts never touch `~/.pi/agent`.
 */

// The loader runs each test file in its own process, so pointing the artifact
// root at a temp dir here is process-local and cannot leak into other files.
const AGENT_DIR = mkdtempSync(join(tmpdir(), "wp09-handoff-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;

const CONFIG_PATH = join(AGENT_DIR, "pi-orchestrator.json");
writeFileSync(
  CONFIG_PATH,
  `${JSON.stringify(
    {
      version: 1,
      enabled: true,
      workspaceScoped: true,
      planner: { provider: "planner-prov", model: "planner-model-1", effort: "high" },
      executor: { provider: "executor-prov", model: "executor-model-1", effort: "low" },
      executorStepCap: 30,
      toolFailThreshold: 2,
      maxReviewRounds: 2,
      workspaces: {},
    },
    null,
    2,
  )}\n`,
  "utf8",
);

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type RawExecute = (
  toolCallId: string,
  params: unknown,
  signal: AbortSignal | undefined,
  onUpdate: unknown,
  ctx: ExtensionToolContext,
) => Promise<AgentToolResult<HandoffResultDetails>>;

interface Notice {
  readonly message: Record<string, unknown>;
  readonly options: Record<string, unknown>;
}

interface Harness {
  readonly runtime: SessionRuntime;
  readonly sessionId: string;
  readonly branch: Record<string, unknown>[];
  readonly notices: Notice[];
  readonly hookCalls: { readonly signal: AbortSignal | undefined }[];
  /**
   * Mutable registry stub: tests flip these mid-hook to simulate the model
   * catalog / credentials (`/logout`) moving while the first ask waits.
   */
  readonly registry: { findMiss: boolean; authOk: boolean };
  execute(params: Record<string, unknown>, signal?: AbortSignal): Promise<AgentToolResult<HandoffResultDetails>>;
}

let sessionSeq = 0;

function roleEntry(
  reason: string,
  role: "planner" | "executor" | null,
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "custom",
    customType: ENTRY_ROLE,
    id: `role-${reason}-${role}`,
    timestamp: 1,
    data: {
      v: 1,
      role,
      reason,
      plan: null,
      notes: null,
      reviewRound: 0,
      prev: null,
      selection: null,
      ...patch,
    },
  };
}

function roleEntryCount(branch: readonly Record<string, unknown>[]): number {
  return branch.filter((entry) => entry.customType === ENTRY_ROLE).length;
}

function makeHarness(
  beforeFirstHandoff?: (ctx: ExtensionToolContext, signal: AbortSignal | undefined) => Promise<boolean>,
  withSessionId = true,
): Harness {
  sessionSeq += 1;
  const sessionId = `wp09-${sessionSeq}`;
  const runtime = createSessionRuntime({ configStore: new ConfigStore(CONFIG_PATH) });
  const activate = roleEntry("activate", "planner");
  runtime.rehydrateFromBranch([activate]);

  const branch: Record<string, unknown>[] = [activate];
  const notices: Notice[] = [];
  const hookCalls: { readonly signal: AbortSignal | undefined }[] = [];
  let entrySeq = 0;

  const pi = {
    appendEntry: (customType: string, data: unknown) => {
      entrySeq += 1;
      branch.push({ type: "custom", customType, id: `custom-${entrySeq}`, timestamp: 1_000 + entrySeq, data });
    },
    sendMessage: (message: Record<string, unknown>, options: Record<string, unknown>) => {
      notices.push({ message, options });
    },
  } as unknown as ExtensionAPI;

  const registry = { findMiss: false, authOk: true };
  const ctx = {
    cwd: AGENT_DIR,
    modelRegistry: {
      find: () =>
        registry.findMiss
          ? undefined
          : { provider: "executor-prov", id: "executor-model-1", hasAuth: true },
      hasConfiguredAuth: () => registry.authOk,
    },
    sessionManager: {
      getBranch: () => branch,
      ...(withSessionId ? { getSessionId: () => sessionId } : {}),
    },
  } as unknown as ExtensionToolContext;

  const hooks =
    beforeFirstHandoff === undefined
      ? {}
      : {
          beforeFirstHandoff: (hookCtx: ExtensionToolContext, signal: AbortSignal | undefined) => {
            hookCalls.push({ signal });
            return beforeFirstHandoff(hookCtx, signal);
          },
        };
  const tool = createHandoffTool(pi, runtime, hooks);
  const execute = tool.execute as unknown as RawExecute;

  return {
    runtime,
    sessionId,
    branch,
    notices,
    hookCalls,
    registry,
    execute: (params, signal) => execute("handoff-1", params, signal, undefined, ctx),
  };
}

function textOf(result: AgentToolResult<HandoffResultDetails>): string {
  const block = result.content[0];
  return block !== undefined && "text" in block ? block.text : "";
}

const PLAN = "# Plan\n## Goal\nShip it.\n## Steps\n1. Do it — verify: ls.\n## Verification\n- Done.";

const DIAMOND = [
  { id: "a", title: "Root", instruction: "Do the root work.", verify: "ls a", dependsOn: [], writes: ["a.txt"] },
  { id: "b", title: "Left", instruction: "Do the left work.", verify: "ls b", dependsOn: ["a"], writes: ["b.txt"] },
  { id: "c", title: "Right", instruction: "Do the right work.", verify: "ls c", dependsOn: ["a"], writes: ["c.txt"] },
  {
    id: "d",
    title: "Join",
    instruction: "Do the join work.",
    verify: "ls d",
    dependsOn: ["b", "c"],
    writes: ["d.txt"],
  },
];

const DIAMOND_ANALYSIS = "Diamond DAG; every task writes a disjoint file, so the serial order is safe.";

function artifactPath(sessionId: string, round: number): string {
  return join(planArtifactsDir(sessionId, AGENT_DIR), `plan-${round}.tasks.json`);
}

// ---------------------------------------------------------------------------
// Structured task graph
// ---------------------------------------------------------------------------

describe("orchestrator_handoff task graph", () => {
  test("diamond DAG commits: taskRun opens, artifact written, order and notice carry the graph", async () => {
    const h = makeHarness();
    const result = await h.execute({ plan: PLAN, tasks: DIAMOND, dependencyAnalysis: DIAMOND_ANALYSIS });

    assert.notEqual(result.isError, true);
    assert.ok(textOf(result).includes("Tasks: 4 (serial order: a → b → c → d)"));
    assert.equal(result.details.reviewRound, 0);

    const taskRun = h.runtime.taskRun;
    assert.notEqual(taskRun, null);
    assert.equal(taskRun?.round, 0);
    assert.deepEqual(taskRun?.order, ["a", "b", "c", "d"]);
    assert.equal(taskRun?.tasks.length, 4);
    assert.ok(taskRun?.tasks.every((task) => task.status === "pending"));

    // The role entry was written and folded: the runtime is now the Executor.
    assert.equal(roleEntryCount(h.branch), 2);
    assert.equal(h.runtime.getState().role, "executor");
    assert.equal(h.runtime.getState().reviewRound, 0);

    assert.ok(existsSync(artifactPath(h.sessionId, 0)));

    // The steer notice becomes the executor tail notice with the task graph;
    // the call shape stays `deliverAs: "steer"` without `triggerTurn` (I-H1).
    assert.equal(h.notices.length, 1);
    const notice = h.notices[0]!;
    assert.equal(notice.options.deliverAs, "steer");
    assert.equal("triggerTurn" in notice.options, false);
    const content = String(notice.message.content);
    assert.ok(content.includes('<orchestrator-state role="executor">'));
    assert.ok(content.includes("Task graph (execute serially"));
    assert.ok(content.includes("- a (deps: none; writes: a.txt): Root"));
    assert.ok(content.includes("- d (deps: b, c; writes: d.txt): Join"));
  });

  test("dependency cycle is rejected: isError, reviewRound unchanged, no entry, no artifact", async () => {
    const h = makeHarness();
    const cycle = [
      { id: "a", title: "A", instruction: "Work a.", verify: "ls a", dependsOn: ["b"], writes: ["a.txt"] },
      { id: "b", title: "B", instruction: "Work b.", verify: "ls b", dependsOn: ["a"], writes: ["b.txt"] },
    ];

    const result = await h.execute({ plan: PLAN, tasks: cycle, dependencyAnalysis: "cycle" });

    assert.equal(result.isError, true);
    assert.ok(textOf(result).includes("dependency cycle"));
    assert.equal(result.details.reviewRound, 0);
    assert.equal(h.runtime.getState().reviewRound, 0);
    assert.equal(roleEntryCount(h.branch), 1);
    assert.equal(h.runtime.taskRun, null);
    assert.equal(h.notices.length, 0);
    assert.equal(existsSync(artifactPath(h.sessionId, 0)), false);
  });

  test("dangling dependency is rejected", async () => {
    const h = makeHarness();
    const dangling = [
      { id: "a", title: "A", instruction: "Work a.", verify: "ls a", dependsOn: ["ghost"], writes: ["a.txt"] },
      { id: "b", title: "B", instruction: "Work b.", verify: "ls b", dependsOn: ["a"], writes: ["b.txt"] },
    ];

    const result = await h.execute({ plan: PLAN, tasks: dangling, dependencyAnalysis: DIAMOND_ANALYSIS });

    assert.equal(result.isError, true);
    assert.ok(textOf(result).includes('unknown task "ghost"'));
    assert.equal(result.details.reviewRound, 0);
    assert.equal(roleEntryCount(h.branch), 1);
    assert.equal(h.runtime.taskRun, null);
    assert.equal(h.notices.length, 0);
  });

  test("self dependency is rejected", async () => {
    const h = makeHarness();
    const selfDep = [
      { id: "a", title: "A", instruction: "Work a.", verify: "ls a", dependsOn: ["a"], writes: ["a.txt"] },
      { id: "b", title: "B", instruction: "Work b.", verify: "ls b", dependsOn: ["a"], writes: ["b.txt"] },
    ];

    const result = await h.execute({ plan: PLAN, tasks: selfDep, dependencyAnalysis: DIAMOND_ANALYSIS });

    assert.equal(result.isError, true);
    assert.ok(textOf(result).includes('cannot depend on itself'));
    assert.equal(result.details.reviewRound, 0);
    assert.equal(roleEntryCount(h.branch), 1);
    assert.equal(h.runtime.taskRun, null);
  });

  test("concurrent write conflict is rejected", async () => {
    const h = makeHarness();
    const conflict = [
      {
        id: "a",
        title: "A",
        instruction: "Work a on the shared file.",
        verify: "ls shared",
        dependsOn: [],
        writes: ["shared.txt"],
      },
      {
        id: "b",
        title: "B",
        instruction: "Work b on the shared file too.",
        verify: "ls shared",
        dependsOn: [],
        writes: ["shared.txt"],
      },
    ];

    const result = await h.execute({ plan: PLAN, tasks: conflict, dependencyAnalysis: "conflict" });

    assert.equal(result.isError, true);
    assert.ok(textOf(result).includes("concurrent write conflict"));
    assert.equal(result.details.reviewRound, 0);
    assert.equal(roleEntryCount(h.branch), 1);
    assert.equal(h.runtime.taskRun, null);
    assert.equal(h.notices.length, 0);
  });

  test("two tasks without dependencyAnalysis are rejected", async () => {
    const h = makeHarness();
    const pair = [
      { id: "a", title: "A", instruction: "Work a.", verify: "ls a", dependsOn: [], writes: ["a.txt"] },
      { id: "b", title: "B", instruction: "Work b.", verify: "ls b", dependsOn: ["a"], writes: ["b.txt"] },
    ];

    const result = await h.execute({ plan: PLAN, tasks: pair });

    assert.equal(result.isError, true);
    assert.ok(textOf(result).includes("dependencyAnalysis must be non-empty"));
    assert.equal(roleEntryCount(h.branch), 1);
  });

  test("a single task degrades to the plain serial path", async () => {
    const h = makeHarness();
    const single = [
      { id: "a", title: "A", instruction: "Work a.", verify: "ls a", dependsOn: [], writes: ["a.txt"] },
    ];

    const result = await h.execute({ plan: PLAN, tasks: single, dependencyAnalysis: DIAMOND_ANALYSIS });

    assert.notEqual(result.isError, true);
    assert.equal(textOf(result).includes("Tasks:"), false);
    assert.equal(h.runtime.taskRun, null);
    assert.equal(existsSync(artifactPath(h.sessionId, 0)), false);
    // Notice identical to the pre-tasks behavior; no extra executor tool calls.
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0]!.message.content, NOTICES.handoff);
    assert.equal(h.notices[0]!.options.deliverAs, "steer");
    assert.equal(roleEntryCount(h.branch), 2);
    assert.equal(h.runtime.getState().role, "executor");
  });

  test("plan and results artifacts land in the session-id directory (R-4/C-4)", async () => {
    const h = makeHarness();
    const result = await h.execute({ plan: PLAN, tasks: DIAMOND, dependencyAnalysis: DIAMOND_ANALYSIS });
    assert.notEqual(result.isError, true);

    // The harness ctx carries a real getSessionId; both artifacts must live
    // under the per-session directory, not the shared fallback.
    assert.ok(existsSync(artifactPath(h.sessionId, 0)), "plan-0.tasks.json is session-scoped");

    // Same call shape as the review boundary's settle (hooks.ts).
    h.runtime.settleTaskRunLedger(h.sessionId);
    const resultsPath = join(planArtifactsDir(h.sessionId, AGENT_DIR), "results-0.json");
    assert.ok(existsSync(resultsPath), "results-0.json is session-scoped");
    const results = JSON.parse(readFileSync(resultsPath, "utf8")) as { id: string }[];
    assert.deepEqual(results.map((entry) => entry.id), ["a", "b", "c", "d"]);
  });

  test("a context without getSessionId still commits and degrades to the shared directory (R-4)", async () => {
    const h = makeHarness(undefined, false);
    const result = await h.execute({ plan: PLAN, tasks: DIAMOND, dependencyAnalysis: DIAMOND_ANALYSIS });

    // R-4: the defensive session-id read must not throw AFTER the entry was
    // written (previously the throw would fail the whole handoff mid-commit).
    assert.notEqual(result.isError, true, `handoff failed: ${textOf(result)}`);
    assert.equal(h.runtime.getState().role, "executor");
    assert.equal(h.runtime.taskRun?.round, 0);
    assert.ok(existsSync(artifactPath("", 0)), "the empty id degrades to the shared session/ dir");
    assert.equal(existsSync(artifactPath(h.sessionId, 0)), false);
  });
});

// ---------------------------------------------------------------------------
// Plain serial path, refusals and hooks
// ---------------------------------------------------------------------------

describe("orchestrator_handoff plain path and gates", () => {
  test("missing tasks keeps the original serial path", async () => {
    const h = makeHarness();
    const result = await h.execute({ plan: PLAN });

    assert.notEqual(result.isError, true);
    assert.equal(textOf(result).includes("Tasks:"), false);
    assert.equal(h.runtime.taskRun, null);
    assert.equal(existsSync(artifactPath(h.sessionId, 0)), false);
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0]!.message.content, NOTICES.handoff);
    assert.equal(h.notices[0]!.options.deliverAs, "steer");
  });

  test("pendingOff refuses the handoff without writing an entry", async () => {
    const h = makeHarness();
    h.runtime.pendingOff = true;

    const result = await h.execute({ plan: PLAN });

    assert.equal(result.isError, true);
    assert.ok(textOf(result).includes("off is pending"));
    assert.equal(result.details.reviewRound, 0);
    assert.equal(roleEntryCount(h.branch), 1);
    assert.equal(h.notices.length, 0);
  });

  // WP-13b: a session the user closed with off stays closed — the refusal
  // names the reason instead of the generic "not active".
  test("a user-closed (off after activation) session refuses the handoff", async () => {
    const h = makeHarness();
    const activate = h.branch[0]!;
    const off = roleEntry("off", null, { prev: "planner" });
    h.runtime.rehydrateFromBranch([activate, off]);
    h.branch.length = 0;
    h.branch.push(activate, off);

    const result = await h.execute({ plan: PLAN });

    assert.equal(result.isError, true);
    assert.ok(textOf(result).includes("closed by the user"));
    assert.equal(roleEntryCount(h.branch), 2);
    assert.equal(h.notices.length, 0);
  });

  test("beforeFirstHandoff returning true aborts: isError, no entry, hook got the signal", async () => {
    const controller = new AbortController();
    const h = makeHarness(async (_ctx, signal) => {
      assert.equal(signal, controller.signal);
      return true;
    });

    const result = await h.execute({ plan: PLAN }, controller.signal);

    assert.equal(result.isError, true);
    assert.ok(textOf(result).includes("aborted before the first handoff"));
    assert.equal(h.hookCalls.length, 1);
    assert.equal(h.hookCalls[0]!.signal, controller.signal);
    assert.equal(roleEntryCount(h.branch), 1);
    assert.equal(h.notices.length, 0);
    assert.equal(h.runtime.getState().plan, null);
  });

  test("beforeFirstHandoff returning false lets the handoff through", async () => {
    const h = makeHarness(async () => false);

    const result = await h.execute({ plan: PLAN });

    assert.notEqual(result.isError, true);
    assert.equal(h.hookCalls.length, 1);
    assert.equal(roleEntryCount(h.branch), 2);
    assert.equal(h.runtime.getState().role, "executor");
  });

  test("the second handoff does not call beforeFirstHandoff again", async () => {
    const h = makeHarness(async () => false);

    const first = await h.execute({ plan: PLAN });
    assert.notEqual(first.isError, true);
    assert.equal(h.hookCalls.length, 1);

    // Fold the executor's review entry: control is back with the Planner and
    // the send-back handoff below is the second handoff of the same plan.
    const review = roleEntry("review", "planner", { plan: PLAN, reviewRound: 1, prev: "executor" });
    h.branch.push(review);
    h.runtime.applyCommittedEntry(review);

    const second = await h.execute({ plan: PLAN, notes: "fix the notes section" });
    assert.notEqual(second.isError, true);
    assert.equal(h.hookCalls.length, 1, "review send-back must not re-trigger the hook");
    assert.equal(second.details.reviewRound, 2);
    assert.equal(h.runtime.getState().reviewRound, 2);
  });

  // R-3: the hook moved inside commitHandoff, AFTER every validation — a
  // refused handoff must never have asked (the panel would have popped and a
  // user answer would already be persisted to global config).
  test("a plan-format refusal never calls beforeFirstHandoff (R-3)", async () => {
    const h = makeHarness(async () => false);

    const result = await h.execute({ plan: "just some prose, no heading" });

    assert.equal(result.isError, true);
    assert.equal(h.hookCalls.length, 0, "the hook must not fire before the validations pass");
    assert.equal(roleEntryCount(h.branch), 1);
    assert.equal(h.notices.length, 0);
  });

  test("a task-graph validation refusal never calls beforeFirstHandoff (R-3)", async () => {
    const h = makeHarness(async () => false);
    const cycle = [
      { id: "a", title: "A", instruction: "Work a.", verify: "ls a", dependsOn: ["b"], writes: ["a.txt"] },
      { id: "b", title: "B", instruction: "Work b.", verify: "ls b", dependsOn: ["a"], writes: ["b.txt"] },
    ];

    const result = await h.execute({ plan: PLAN, tasks: cycle, dependencyAnalysis: "cycle" });

    assert.equal(result.isError, true);
    assert.equal(h.hookCalls.length, 0, "the hook must not fire before the validations pass");
  });

  test("hook abort on a task-graph handoff writes no entry and opens no ledger (R-3)", async () => {
    const h = makeHarness(async () => true);

    const result = await h.execute({ plan: PLAN, tasks: DIAMOND, dependencyAnalysis: DIAMOND_ANALYSIS });

    assert.equal(result.isError, true);
    assert.equal(h.hookCalls.length, 1);
    assert.equal(roleEntryCount(h.branch), 1, "no role entry after the abort");
    assert.equal(h.runtime.taskRun, null, "no ledger after the abort");
    assert.equal(h.notices.length, 0);
    assert.equal(existsSync(artifactPath(h.sessionId, 0)), false, "no artifact after the abort");
  });

  // R-3 stale state: the first-ask hook can wait minutes for the user's
  // answer. A gate (`/orchestrator off` here) that fires while the ask is
  // pending must still refuse after the user answers "continue" — the
  // pre-ask state snapshot must not commit a handoff the gates now deny.
  test("a gate raised while the first-ask hook is pending still refuses after it resolves to continue", async () => {
    let openAsk: (() => void) | undefined;
    const askOpened = new Promise<void>((resolve) => {
      openAsk = resolve;
    });
    let answerAsk: (() => void) | undefined;
    const answer = new Promise<boolean>((resolve) => {
      answerAsk = () => resolve(false);
    });
    const h = makeHarness(async () => {
      openAsk!();
      return answer;
    });

    const pending = h.execute({ plan: PLAN });
    await askOpened;

    // The user runs `/orchestrator off` while the panel is open, THEN
    // answers the ask with "continue".
    h.runtime.pendingOff = true;
    answerAsk!();

    const result = await pending;
    assert.equal(result.isError, true, "the handoff must be refused after the wait");
    assert.ok(textOf(result).includes("off is pending"), "same refusal text as the pre-ask gate");
    assert.equal(roleEntryCount(h.branch), 1, "no role entry is written after the wait");
    assert.equal(h.notices.length, 0, "no executor anchor notice after the wait");
    assert.equal(h.runtime.taskRun, null, "no ledger after the wait");
    assert.equal(h.runtime.getState().role, "planner", "the runtime stays the Planner");
  });

  test("a config file made invalid while the first-ask hook is pending still refuses after it resolves to continue", async () => {
    const originalConfig = readFileSync(CONFIG_PATH, "utf8");
    let openAsk: (() => void) | undefined;
    const askOpened = new Promise<void>((resolve) => {
      openAsk = resolve;
    });
    let answerAsk: (() => void) | undefined;
    const answer = new Promise<boolean>((resolve) => {
      answerAsk = () => resolve(false);
    });
    const h = makeHarness(async () => {
      openAsk!();
      return answer;
    });

    try {
      const pending = h.execute({ plan: PLAN });
      await askOpened;

      // `/orchestrator config` writes a colliding route pair (Planner and
      // Executor on the same provider/model/effort) while the panel is open,
      // THEN the user answers the ask with "continue". Each field is
      // individually legal (so ConfigStore normalizes without clamping), but
      // the effective snapshot fails validateEffectiveConfig — the pre-ask
      // snapshot was valid, so only a post-wait re-check can refuse.
      writeFileSync(
        CONFIG_PATH,
        `${JSON.stringify(
          {
            version: 1,
            enabled: true,
            workspaceScoped: true,
            planner: { provider: "executor-prov", model: "executor-model-1", effort: "low" },
            executor: { provider: "executor-prov", model: "executor-model-1", effort: "low" },
            executorStepCap: 30,
            toolFailThreshold: 2,
            maxReviewRounds: 2,
            workspaces: {},
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      answerAsk!();

      const result = await pending;
      assert.equal(result.isError, true, "the handoff must be refused after the wait");
      assert.ok(
        textOf(result).includes("configuration is invalid"),
        "same refusal text as the pre-ask config gate",
      );
      assert.equal(roleEntryCount(h.branch), 1, "no role entry is written after the wait");
      assert.equal(h.notices.length, 0, "no executor anchor notice after the wait");
      assert.equal(h.runtime.taskRun, null, "no ledger after the wait");
    } finally {
      writeFileSync(CONFIG_PATH, originalConfig, "utf8");
    }
  });

  test("executor credentials revoked while the first-ask hook is pending still refuse after it resolves to continue", async () => {
    let openAsk: (() => void) | undefined;
    const askOpened = new Promise<void>((resolve) => {
      openAsk = resolve;
    });
    let answerAsk: (() => void) | undefined;
    const answer = new Promise<boolean>((resolve) => {
      answerAsk = () => resolve(false);
    });
    const h = makeHarness(async () => {
      openAsk!();
      return answer;
    });

    const pending = h.execute({ plan: PLAN });
    await askOpened;

    // `/logout executor-prov` drops the credentials while the panel is open,
    // THEN the user answers the ask with "continue". The registry stub flips
    // so only a post-wait re-check can see the revocation.
    h.registry.authOk = false;
    answerAsk!();

    const result = await pending;
    assert.equal(result.isError, true, "the handoff must be refused after the wait");
    assert.ok(
      textOf(result).includes("No credentials configured"),
      "same refusal text as the pre-ask auth gate",
    );
    assert.equal(roleEntryCount(h.branch), 1, "no role entry is written after the wait");
    assert.equal(h.notices.length, 0, "no executor anchor notice after the wait");
    assert.equal(h.runtime.taskRun, null, "no ledger after the wait");
  });

  test("a review round consumed while the first-ask hook is pending commits from the re-read round, not the pre-ask snapshot", async () => {
    let openAsk: (() => void) | undefined;
    const askOpened = new Promise<void>((resolve) => {
      openAsk = resolve;
    });
    let answerAsk: (() => void) | undefined;
    const answer = new Promise<boolean>((resolve) => {
      answerAsk = () => resolve(false);
    });
    const h = makeHarness(async () => {
      openAsk!();
      return answer;
    });

    const pending = h.execute({
      plan: PLAN,
      tasks: DIAMOND,
      dependencyAnalysis: DIAMOND_ANALYSIS,
    });
    await askOpened;

    // A review send-back commits elsewhere while the panel is open (round 0
    // -> 1, plan no longer null), THEN the user answers with "continue". The
    // committed entry and the task ledger must both derive from the re-read
    // state, not from the pre-ask snapshot (which still said round 0).
    h.runtime.applyCommittedEntry(
      roleEntry("review", "planner", {
        plan: "# Plan\n## Goal\nR.\n## Steps\n1. Fix.\n## Verification\n- Fixed.",
        notes: "fix and resend",
        reviewRound: 1,
        prev: "executor",
      }),
    );
    assert.equal(h.runtime.getState().reviewRound, 1, "the drift took hold before the answer");
    answerAsk!();

    const result = await pending;
    assert.equal(result.isError, undefined, "the handoff commits after the wait");
    const reviewRound = result.details.reviewRound;
    assert.equal(reviewRound, 2, "the round continues from the re-read state (1 + 1)");
    const committed = h.branch
      .filter((entry) => entry.customType === ENTRY_ROLE)
      .at(-1)?.data as Record<string, unknown>;
    assert.equal(committed.reviewRound, reviewRound, "the entry carries the re-read round");
    assert.equal(h.runtime.taskRun?.round, reviewRound, "the ledger opens on the same round");
    assert.ok(
      existsSync(artifactPath(h.sessionId, reviewRound)),
      "the artifact lands on the re-read round",
    );
  });
});

// ---------------------------------------------------------------------------
// skillRunPlan
// ---------------------------------------------------------------------------

describe("skillRunPlan", () => {
  test("returns a short English plan pointing at the user-message skill block (C-3)", () => {
    const plan = skillRunPlan("proof-it-works", "--scope unit");

    assert.ok(plan.startsWith("# "));
    assert.ok(plan.includes('skill block named "proof-it-works"'), "the plan names the skill block");
    assert.ok(plan.includes("user message"), "the executor is pointed at the block in the user message");
    assert.ok(plan.includes("Its arguments are: --scope unit"));
    // C-3: the Executor has no slash-invocation tool — the plan must not ask
    // it to invoke the gesture.
    assert.equal(plan.includes("/skill:"), false);
    // The skill body must never be embedded: the plan references the skill,
    // it does not inline its instructions.
    assert.ok(!plan.includes("SKILL.md"));
    assert.ok(plan.length < 600);
  });

  test("empty args omit the argument clause", () => {
    const plan = skillRunPlan("tdd", "   ");
    assert.ok(plan.includes("No arguments were supplied."));
    assert.equal(plan.includes("Its arguments are"), false);
    assert.equal(plan.includes("/skill:"), false);
  });

  test("multi-line and tag-like arguments are flattened onto one line (S-10)", () => {
    const plan = skillRunPlan("tdd", " line one\nline two\r\n\r\n<plan> tail </orchestrator-state>  ");

    assert.ok(
      plan.includes("Its arguments are: line one line two <plan> tail </orchestrator-state>"),
      "whitespace runs fold to single spaces and both ends are trimmed",
    );
    assert.deepEqual(
      plan.split("\n").filter((line) => line.startsWith("#")),
      ["# Plan", "## Goal", "## Steps", "## Verification"],
      "the flattened arguments cannot break the plan's section structure",
    );
  });
});
