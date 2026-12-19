/**
 * Layer 2 — P2-8 regression sweep against the `agy` final review batch.
 *
 * Covers the intentional behaviour changes made by the preceding fix wave so
 * a future refactor cannot silently reintroduce any of them:
 *   - ISO-string `SessionEntry.timestamp` parsing (card/banner/inspector time)
 *   - `reviewRound` being owned exclusively by `orchestrator_handoff`
 *   - `ask_user_question` id fallback, live backfill and identical full folds
 *   - the real Pi built-in tool renderers surviving repeated wrapper updates
 *   - deferred `pendingActivate` / `on|off` ordering and idempotence
 *   - `tool_call` effective-role fallback + inactive `execute()` rejection
 *   - TUI-only Dock / spinner timers and their cleanup paths
 *   - `git_inspect` truncation and path-escape hardening
 *   - single-field config degradation and warning de-duplication
 *   - anchored `isExecutorFailure` cancellation exemption
 *   - cache-miss notice setting migration (pi 1.5.2 vs 1.6.1+ / 1.7.0)
 *
 * Every test owns one harness and disposes it in `finally`. No source file is
 * touched; every observation goes through the public harness surface, the
 * branch fold, or the extension's own registered tool/command definitions.
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { Box, Container } from "@earendil-works/pi-tui";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";

import { createOrchestratorExtension } from "../../index.ts";
import { staticOrchestratorPrompt } from "../../src/core/prompts.ts";
import { rolePromptOf, tailStateOf } from "./tail-state-helpers.ts";
// @ts-ignore pure ESM helper, no declaration file needed at runtime
import { resolveHostPkgDir } from "../../scripts/host-resolver.mjs";
import { foldOrchestratorBranch, isExecutorFailure } from "../../src/core/fold.ts";
import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { ENTRY_ROLE, MSG_NOTICE } from "../../src/core/types.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";
import { buildInspectorTabs } from "../../src/tui/inspector.ts";
import { plainStyleTheme } from "../../src/tui/theme.ts";
import { createToolRendererResolver, WRAP_KEY } from "../../src/tui/tool-folding.ts";
import {
  createMockPiHarness,
  DEFAULT_EXECUTOR_MODEL,
  DEFAULT_PLANNER_MODEL,
  type MockHarnessOptions,
  type MockPiHarness,
  type MockSessionEntry,
} from "./harness.ts";

const PLAN =
  "# Plan\n## Goal\nCover P2-8 regressions.\n## Steps\n1. Verify the fix.\n## Verification\n- All tests pass.";
const THEME = plainStyleTheme() as unknown as Theme;
const RESULT_OPTIONS = { expanded: false, isPartial: false, isError: false };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface BlockResult {
  readonly block?: boolean;
  readonly reason?: string;
}

interface SetupResult {
  readonly harness: MockPiHarness;
  /** Raw `tool_call` handler results (the harness reads `blocked`, not `block`). */
  readonly toolCallResults: BlockResult[];
}

function setup(options: MockHarnessOptions = {}): SetupResult {
  const harness = createMockPiHarness(options);
  const toolCallResults: BlockResult[] = [];
  const originalOn = harness.pi.on;
  const api = harness.pi as unknown as {
    on: (event: string, handler: (...args: unknown[]) => unknown) => () => void;
  };
  api.on = (event, handler): (() => void) => {
    const wrapped = async (...args: unknown[]): Promise<unknown> => {
      const result = await handler(...args);
      if (event === "tool_call") {
        toolCallResults.push(
          typeof result === "object" && result !== null && !Array.isArray(result)
            ? (result as BlockResult)
            : {},
        );
      }
      return result;
    };
    return (originalOn as (name: string, value: (...args: unknown[]) => unknown) => () => void)(
      event,
      event === "tool_call" ? wrapped : handler,
    );
  };
  createOrchestratorExtension({ configPath: harness.configPath })(harness.pi);
  return { harness, toolCallResults };
}

function lastBlock(results: readonly BlockResult[]): BlockResult {
  const result = results.at(-1);
  assert.ok(result !== undefined, "tool_call handler must have produced a result");
  return result;
}

function roleData(
  reason: string,
  role: "planner" | "executor" | null,
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: 1,
    role,
    reason,
    plan: null,
    notes: null,
    reviewRound: 0,
    prev: null,
    selection: null,
    ...patch,
  };
}

let roleSequence = 0;
function roleEntry(
  reason: string,
  role: "planner" | "executor" | null,
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  roleSequence += 1;
  return {
    type: "custom",
    customType: ENTRY_ROLE,
    id: `regression-role-${roleSequence}`,
    timestamp: new Date().toISOString(),
    data: roleData(reason, role, patch),
  };
}

function reasonOf(entry: MockSessionEntry | Record<string, unknown> | undefined): string | undefined {
  if (entry === undefined) return undefined;
  const data = (entry as { data?: unknown }).data;
  return typeof data === "object" && data !== null
    ? (data as { reason?: string }).reason
    : undefined;
}

function roleEntries(harness: MockPiHarness): MockSessionEntry[] {
  return harness.getBranch().filter((entry) => entry.customType === ENTRY_ROLE);
}

function patchConfig(harness: MockPiHarness, patch: Partial<OrchestratorConfigFile>): void {
  const current = JSON.parse(readFileSync(harness.configPath, "utf8")) as OrchestratorConfigFile;
  harness.writeConfig({ ...current, ...patch });
}

interface ToolResultSnapshot {
  readonly isError?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly content?: readonly unknown[];
}

async function activate(harness: MockPiHarness): Promise<void> {
  await harness.runCommand("orchestrator", "on");
  assert.equal(harness.currentModelModel?.provider, "orchestrator");
}

async function handoff(
  harness: MockPiHarness,
  plan = PLAN,
  notes?: string,
  callId = "handoff-1",
): Promise<ToolResultSnapshot> {
  const tool = harness.getRegisteredTool("orchestrator_handoff");
  assert.ok(tool !== undefined, "orchestrator_handoff must be registered");
  const execute = tool.definition.execute as (
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<ToolResultSnapshot>;
  const params = notes === undefined ? { plan } : { plan, notes };
  const result = await execute(callId, params, undefined, undefined, harness.getToolContext());
  assert.notEqual(result.isError, true, "handoff must succeed");
  return result;
}

/**
 * Observe the live WP-13a tail `<orchestrator-state>` notice (the review
 * round lives there; the system section is the byte-invariant static prompt).
 */
async function rolePrompt(harness: MockPiHarness): Promise<string> {
  return await tailStateOf(harness);
}

// ---------------------------------------------------------------------------
// 1. ISO-string timestamps
// ---------------------------------------------------------------------------

test("ISO string entry timestamps produce positive card times and a sane completion duration", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" }); // Executor -> Review
    await sleep(40);
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" }); // Review -> Done
    await harness.dispatchAgentSettled(false);

    const roleBranch = roleEntries(harness);
    assert.ok(roleBranch.length >= 4);
    for (const entry of roleBranch) {
      assert.equal(typeof entry.timestamp, "string", "real Pi writes ISO strings");
      assert.ok(Number.isFinite(Date.parse(entry.timestamp)), `bad timestamp ${entry.timestamp}`);
    }

    const done = roleBranch.at(-1);
    assert.equal(reasonOf(done), "done");
    const durationMs = (done?.data as { durationMs?: number } | undefined)?.durationMs;
    assert.equal(typeof durationMs, "number", "the banner must carry a measured duration");
    assert.ok(
      durationMs !== undefined && durationMs >= 0 && durationMs < 60_000,
      `durationMs must be a sane interval, got ${durationMs} (56 years would mean epoch 0)`,
    );

    const runtime = createSessionRuntime();
    runtime.rehydrateFromBranch(harness.getBranch());
    const cards = runtime.getCardsInOrder();
    assert.ok(cards.length > 0);
    for (const card of cards) {
      assert.ok(card.time > 0, `card ${card.entryId} has time=${card.time}`);
    }
  } finally {
    harness.dispose();
  }
});

test("Inspector Tab 3 associates each timeline row by entryId when ISO timestamps collide", () => {
  const sameTime = "2026-12-02T10:20:30.000Z";
  const activation = roleEntry("activate", "planner");
  activation.timestamp = sameTime;
  const handoffEntry = roleEntry("handoff", "executor", {
    plan: "# P",
    prev: "planner",
    reviewRound: 0,
    phase: { toolCalls: 3, toolFailures: 1, reasoningBlocks: 0, byTool: { read: 3 } },
    phaseSteps: 3,
  });
  handoffEntry.timestamp = sameTime;
  const review = roleEntry("review", "planner", {
    plan: "# P",
    prev: "executor",
    reviewRound: 0,
    phase: { toolCalls: 7, toolFailures: 2, reasoningBlocks: 1, byTool: { bash: 7 } },
    phaseSteps: 7,
  });
  review.timestamp = sameTime;

  const runtime = createSessionRuntime();
  runtime.rehydrateFromBranch([activation, handoffEntry, review]);
  const cards = runtime.getCardsInOrder();
  assert.equal(cards.length, 3);
  assert.ok(cards.every((card) => card.time === Date.parse(sameTime) && card.time > 0));

  const tabs = buildInspectorTabs(runtime, 0);
  const timeline = tabs[2]?.lines.filter(
    (line) => line.includes("  Planner  ") || line.includes("  Executor  "),
  ) ?? [];
  assert.equal(timeline.length, 3, "one row per role transition");
  assert.match(timeline[0] ?? "", /steps=3  tools=3  failures=1/);
  assert.match(timeline[1] ?? "", /steps=7  tools=7  failures=2/);
  assert.match(timeline[2] ?? "", /steps=0  tools=0  failures=0/);
  assert.equal(timeline.some((line) => line.includes("--:--:--")), false, "no unknown-time rows");
});

// ---------------------------------------------------------------------------
// 2. reviewRound semantics
// ---------------------------------------------------------------------------

test("a clean single pass writes a completion banner with reviewRound 0", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    const done = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    assert.equal(reasonOf(done.entries[0]), "done");
    assert.equal((done.entries[0]?.data as { reviewRound?: number })?.reviewRound, 0);
  } finally {
    harness.dispose();
  }
});

test("one handoff send-back advances reviewRound to 1 and the banner keeps it", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" }); // Review round 0
    const sendBack = await handoff(harness, PLAN, "Please fix the failing step.", "handoff-2");
    assert.equal(sendBack.details?.reviewRound, 1);
    assert.equal(
      (roleEntries(harness).at(-1)?.data as { reviewRound?: number })?.reviewRound,
      1,
      "only orchestrator_handoff increments reviewRound",
    );
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" }); // Executor -> Review again
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" }); // Review -> Done
    const done = roleEntries(harness).at(-1);
    assert.equal(reasonOf(done), "done");
    assert.equal((done?.data as { reviewRound?: number })?.reviewRound, 1);
  } finally {
    harness.dispose();
  }
});

test("maxReviewRounds 1 allows the first send-back and rejects the second handoff", async () => {
  const { harness } = setup();
  try {
    patchConfig(harness, { maxReviewRounds: 1 });
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" });

    const first = await handoff(harness, PLAN, "Fix round 1.", "send-back-1");
    assert.notEqual(first.isError, true);
    assert.equal(first.details?.reviewRound, 1);

    await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    const tool = harness.getRegisteredTool("orchestrator_handoff");
    assert.ok(tool !== undefined);
    const execute = tool.definition.execute as (
      id: string,
      params: unknown,
      signal: unknown,
      onUpdate: unknown,
      ctx: unknown,
    ) => Promise<ToolResultSnapshot>;
    const denial = await execute("send-back-2", { plan: PLAN, notes: "Again" }, undefined, undefined, harness.getToolContext());
    assert.equal(denial.isError, true);
    assert.match(String(denial.details?.error ?? ""), /Review round limit reached \(1\)/);
    assert.equal(denial.details?.reviewRound, 1);
  } finally {
    harness.dispose();
  }
});

test("maxReviewRounds 2 shows Review round 1/2, never 3/2, after one send-back", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    await handoff(harness, PLAN, "Fix it.", "send-back-1");
    await harness.dispatchAgentBeforeSettle({ outcome: "completed" });

    assert.equal(await rolePromptOf(harness), staticOrchestratorPrompt(), "the system section is the static prompt");
    const prompt = await rolePrompt(harness);
    assert.match(prompt, /Review round 1\/2/);
    assert.doesNotMatch(prompt, /Review round 3\/2/);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. ask_user_question: id fallback, live backfill, full-fold parity
// ---------------------------------------------------------------------------

test("ask_user_question without id is backfilled by tool_execution_end and survives a full fold", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchTurnStart();

    const args = { questions: [{ question: "Which path?" }] }; // deliberate: no `id`
    await harness.dispatchMessageEnd({
      role: "assistant",
      content: [{ type: "toolCall", id: "ask-1", name: "ask_user_question", arguments: JSON.stringify(args) }],
      stopReason: "toolUse",
      timestamp: 10,
    });
    await harness.dispatchToolExecutionEnd({
      toolCallId: "ask-1",
      toolName: "ask_user_question",
      result: {
        content: [{ type: "text", text: "Answers recorded" }],
        details: { cancelled: false, answers: [{ id: "1", question: "Which path?", selected: ["Option B"], custom: "" }] },
      },
      isError: false,
    });

    const review = await harness.dispatchAgentBeforeSettle({ outcome: "completed" });
    const closedCard = (review.entries[0]?.data as { closedCard?: { asks?: readonly unknown[] } })?.closedCard;
    assert.ok(closedCard !== undefined && Array.isArray(closedCard.asks));
    assert.equal(closedCard.asks?.length, 1, "the pending batch is updated in place, not duplicated");
    const liveItem = (closedCard.asks as { items: readonly { id: string; answer: string | null; status: string }[] }[])[0]?.items[0];
    assert.deepEqual(
      { id: liveItem?.id, answer: liveItem?.answer, status: liveItem?.status },
      { id: "1", answer: "Option B", status: "answered" },
      "tool_execution_end must backfill the answer into the active card",
    );

    const folded = foldOrchestratorBranch(harness.getBranch());
    const executorEntry = roleEntries(harness).find((entry) => reasonOf(entry) === "handoff");
    assert.ok(executorEntry !== undefined);
    const foldedCard = folded.cardsByEntryId.get(executorEntry.id);
    assert.ok(foldedCard !== undefined && foldedCard.kind === "phase");
    if (foldedCard.kind === "phase") {
      assert.deepEqual(foldedCard.card.asks, closedCard.asks, "full fold must equal live state 100%");
    }
  } finally {
    harness.dispose();
  }
});

test("a second recordAskBatch with the same callId updates in place without a duplicate batch", () => {
  const runtime = createSessionRuntime();
  const activation = roleEntry("activate", "planner");
  const executor = roleEntry("handoff", "executor", { plan: "# P", prev: "planner" });
  runtime.rehydrateFromBranch([activation, executor]);
  const cardEntry = runtime.getCard(String(executor.id));
  assert.ok(cardEntry !== undefined && cardEntry.kind === "phase");

  runtime.recordAskBatch({
    callId: "q-dup",
    items: [{ id: "1", question: "Pick one", answer: null, status: "pending" }],
  });
  runtime.recordAskBatch({
    callId: "q-dup",
    items: [{ id: "1", question: "Pick one", answer: "B", status: "answered" }],
  });
  if (cardEntry.kind === "phase") {
    assert.equal(cardEntry.card.asks.length, 1);
    assert.deepEqual(cardEntry.card.asks[0]?.items, [
      { id: "1", question: "Pick one", answer: "B", status: "answered" },
    ]);
  }
});

// ---------------------------------------------------------------------------
// 4. Real Pi built-in renderers: repeated updateDisplay() chain
// ---------------------------------------------------------------------------

interface RendererModule {
  readonly readRenderers: {
    renderCall: (args: unknown, theme: Theme, ctx: unknown) => ComponentLike;
    renderResult: (result: unknown, options: unknown, theme: Theme, ctx: unknown) => ComponentLike;
  };
  readonly editRenderers: {
    renderCall: (args: unknown, theme: Theme, ctx: unknown) => ComponentLike;
    renderResult: (result: unknown, options: unknown, theme: Theme, ctx: unknown) => ComponentLike;
  };
  readonly createShellRenderers: (prompt: string) => {
    renderCall: (args: unknown, theme: Theme, ctx: unknown) => ComponentLike;
    renderResult: (result: unknown, options: unknown, theme: Theme, ctx: unknown) => ComponentLike;
  };
}

interface ComponentLike {
  render(width: number): string[];
  invalidate(): void;
}

/**
 * Deliberately loose view of the resolver output: the host types pin the
 * render context to `ToolRenderContext`, while this test drives it with a
 * hand-built context that mirrors every field Pi supplies.
 */
interface LooseToolRenderers {
  renderShell?: string;
  renderCall?: (args: unknown, theme: Theme, ctx: unknown) => ComponentLike;
  renderResult?: (result: unknown, options: unknown, theme: Theme, ctx: unknown) => ComponentLike;
}

function looseResolver(
  runtime: ReturnType<typeof createSessionRuntime>,
  toolName: string,
  base: unknown,
): LooseToolRenderers {
  return createToolRendererResolver(runtime)(toolName, () => base as never) as unknown as LooseToolRenderers;
}

/** Load the host's real renderers through the same package root the test loader uses. */
async function loadHostRenderers(): Promise<RendererModule> {
  const pkgDir = resolveHostPkgDir();
  const url = pathToFileURL(join(pkgDir, "dist/core/tools/renderers/index.js")).href;
  return (await import(url)) as RendererModule;
}

function makeRenderCtx(toolCallId: string, state: Record<string, unknown>): Record<string, unknown> {
  return {
    toolCallId,
    state,
    lastComponent: undefined,
    args: {},
    cwd: "/tmp",
    invalidate: () => {},
    executionStarted: false,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: false,
    isError: false,
    durationMs: undefined,
    outputPad: 1,
    keyText: () => "",
    keyHint: () => "",
  };
}

const HOST_RENDERERS = await loadHostRenderers();
const HOST_BASH_RENDERERS = HOST_RENDERERS.createShellRenderers("$");
// Several built-in renderers read the host's global theme proxy; initialise it
// once so the chain exercises the REAL renderer code, not a stub.
initTheme();

test("real read/bash/edit renderers survive three consecutive updates with lastComponent chaining", () => {
  const cases = [
    { name: "read", base: HOST_RENDERERS.readRenderers, args: { path: "/tmp/a.txt" } },
    { name: "bash", base: HOST_BASH_RENDERERS, args: { command: "echo ok" } },
    {
      name: "edit",
      // Real Pi merges the tool definition's `renderShell: "self"` into the
      // built-in renderer object before handing it to the resolver.
      base: { ...HOST_RENDERERS.editRenderers, renderShell: "self" as const },
      args: { path: "/tmp/a.txt", edits: [{ oldText: "a", newText: "b" }] },
    },
  ] as const;

  for (const entry of cases) {
    // Pre-bind takeover: the resolver wraps every tool while !hydrated, which
    // is exactly when historical components are mounted before session_start.
    const runtime = createSessionRuntime();
    const renderers = looseResolver(runtime, entry.name, entry.base);
    assert.ok(renderers.renderCall !== undefined && renderers.renderResult !== undefined);
    const state: Record<string, unknown> = {};
    const ctx = makeRenderCtx(`chain-${entry.name}`, state);

    assert.doesNotThrow(() => {
      // Round 1: initial call.
      const first = renderers.renderCall?.(entry.args, THEME, ctx);
      assert.ok(first !== undefined);
      assert.ok(Array.isArray(first.render(80)));
      // Round 2: updateArgs / markExecutionStarted — pass the previous wrapper
      // component back as `lastComponent`, exactly like ToolExecutionComponent.
      const second = renderers.renderCall?.(
        entry.args,
        THEME,
        { ...ctx, lastComponent: first, executionStarted: true },
      );
      assert.ok(second !== undefined);
      assert.ok(Array.isArray(second.render(80)));
      // Round 3: updateResult.
      const third = renderers.renderResult?.(
        { content: [{ type: "text", text: "done" }], details: {} },
        RESULT_OPTIONS,
        THEME,
        { ...ctx, lastComponent: second },
      );
      assert.ok(third !== undefined);
      assert.ok(Array.isArray(third.render(80)));
    }, `${entry.name} must never throw TypeError across three updates`);
  }
});

test("muted tools fold to strictly [] and edit keeps a single native Box shell", () => {
  const runtime = createSessionRuntime();
  runtime.registerMutedToolCall("muted-read", "read");

  const readRenderers = looseResolver(runtime, "read", HOST_RENDERERS.readRenderers);
  const mutedState: Record<string, unknown> = {};
  const muted = readRenderers?.renderCall?.(
    { path: "/tmp/a.txt" },
    THEME,
    makeRenderCtx("muted-read", mutedState),
  );
  assert.ok(muted !== undefined);
  assert.deepEqual(muted.render(80), [], "a muted tool must fold to zero rows");

  runtime.registerMutedToolCall("muted-edit", "edit");
  const editRenderers = looseResolver(runtime, "edit", {
    ...HOST_RENDERERS.editRenderers,
    renderShell: "self" as const,
  });
  const editState: Record<string, unknown> = {};
  const editShell = editRenderers?.renderCall?.(
    { path: "/tmp/a.txt", edits: [{ oldText: "a", newText: "b" }] },
    THEME,
    makeRenderCtx("muted-edit", editState),
  );
  assert.ok(editShell !== undefined);
  const wrap = (editState as Record<string, unknown>)[WRAP_KEY] as {
    baseShell?: string;
    container?: unknown;
  };
  assert.equal(wrap.baseShell, "self", "edit declares its own Box");
  assert.ok(wrap.container instanceof Container, "the native Box is hosted in a plain Container");
  assert.equal(wrap.container instanceof Box, false, "no double Box / double padding");
});

// ---------------------------------------------------------------------------
// 5. pendingActivate and /orchestrator on|off
// ---------------------------------------------------------------------------

test("pendingActivate switches to the virtual model before writing activate and emits no model-changed", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await harness.dispatchBeforeAgentStart("user", "first step"); // isRunning = true
    await harness.runCommand("orchestrator", "on");
    assert.ok(
      harness.notifications.some((notice) => /will activate after the current step/.test(notice.message)),
      "a running session defers activation",
    );
    assert.equal(roleEntries(harness).length, 0, "no entry is written while deferring");

    const modelCallsBefore = harness.setModelCalls.length;
    await harness.dispatchBeforeAgentStart("user", "next step");

    assert.equal(harness.setModelCalls.length, modelCallsBefore + 1);
    assert.equal(harness.setModelCalls.at(-1)?.provider, "orchestrator");
    assert.equal(roleEntries(harness).at(-1)?.data && reasonOf(roleEntries(harness).at(-1)), "activate");
    assert.equal(
      roleEntries(harness).some((entry) => reasonOf(entry) === "model-changed"),
      false,
      "the model must be switched before the activate entry lands",
    );
    assert.equal(harness.currentModelModel?.provider, "orchestrator");
  } finally {
    harness.dispose();
  }
});

test("pendingActivate with setModel false writes no activate entry and warns", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await harness.dispatchBeforeAgentStart("user", "first step");
    await harness.runCommand("orchestrator", "on");
    harness.setModelResultQueue = [false];
    await harness.dispatchBeforeAgentStart("user", "next step");

    assert.equal(roleEntries(harness).length, 0);
    assert.ok(
      harness.notifications.some(
        (notice) => notice.type === "warning" && /virtual model/i.test(notice.message),
      ),
    );
    assert.notEqual(harness.currentModelModel?.provider, "orchestrator");
  } finally {
    harness.dispose();
  }
});

test("/orchestrator on writes no activate entry when setModel refuses the virtual model", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    harness.setModelResultQueue = [false];
    await harness.runCommand("orchestrator", "on");
    assert.equal(roleEntries(harness).length, 0);
    assert.ok(
      harness.notifications.some((notice) => notice.type === "warning" && /virtual model/i.test(notice.message)),
    );
    assert.notEqual(harness.currentModelModel?.provider, "orchestrator");
  } finally {
    harness.dispose();
  }
});

test("/orchestrator off is a no-op in an inactive idle session", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await harness.runCommand("orchestrator", "off");

    assert.equal(roleEntries(harness).length, 0, "no dirty off entry");
    assert.equal(harness.setModelCalls.length, 0, "no physical-model switch");
    assert.ok(
      harness.notifications.some((notice) => notice.type === "info" && /already inactive/i.test(notice.message)),
    );
  } finally {
    harness.dispose();
  }
});

test("/orchestrator off is a no-op when inactive even if /model parks on the virtual model", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    // Simulate an inactive session whose current model is still the virtual
    // orchestrator/orchestrator (e.g. activation preconditions failed after
    // /model selected it). `ctx.model` is a live getter over this field.
    const mutable = harness as unknown as {
      currentModel: { provider: string; id: string; api?: string } | undefined;
    };
    mutable.currentModel =
      harness.findModel("orchestrator", "orchestrator") ??
      { provider: "orchestrator", id: "orchestrator", api: "pi-virtual" };
    assert.equal(harness.getCommandContext().model?.provider, "orchestrator", "model is virtual");
    assert.equal(roleEntries(harness).length, 0, "session is inactive");

    // Clear observations produced by session_start so the off handler is the
    // only thing that can contribute to them.
    harness.setModelCalls.length = 0;
    harness.hiddenThinkingLabelHistory.length = 0;
    harness.notifications.length = 0;

    await harness.runCommand("orchestrator", "off");

    assert.equal(roleEntries(harness).length, 0, "no dirty off entry");
    assert.equal(harness.setModelCalls.length, 0, "no physical-model switch");
    assert.equal(harness.hiddenThinkingLabelHistory.length, 0, "no hidden thinking label change");
    assert.ok(
      harness.notifications.some(
        (notice) => notice.type === "info" && notice.message === "Orchestrator is already inactive.",
      ),
    );
  } finally {
    harness.dispose();
  }
});

test("on clears pendingOff and off clears pendingActivate", async () => {
  const first = setup();
  const second = setup();
  try {
    // pendingOff is set by a streaming /off; a subsequent /on must clear it.
    await first.harness.dispatchSessionStart();
    await first.harness.dispatchBeforeAgentStart("user", "work");
    await first.harness.runCommand("orchestrator", "off");
    await first.harness.runCommand("orchestrator", "on");
    const boundary = await first.harness.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(boundary.entries.length, 0, "on must clear a previously queued off");

    // pendingActivate is set by a streaming /on; a subsequent /off must clear it.
    await second.harness.dispatchSessionStart();
    await second.harness.dispatchBeforeAgentStart("user", "work");
    await second.harness.runCommand("orchestrator", "on");
    await second.harness.runCommand("orchestrator", "off");
    await second.harness.dispatchBeforeAgentStart("user", "next");
    assert.equal(roleEntries(second.harness).length, 0, "off must clear a previously queued activate");
  } finally {
    first.harness.dispose();
    second.harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// 6. tool_call fallback + inactive execute() rejection
// ---------------------------------------------------------------------------

test("stepRole null falls back to the committed Planner role for the tool allowlist", async () => {
  const { harness, toolCallResults } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness); // no turn_start => stepRole stays null

    await harness.dispatchToolCall({
      toolCallId: "fallback-write",
      toolName: "write",
      input: { file_path: "/tmp/x", content: "x" },
    });
    assert.equal(lastBlock(toolCallResults).block, true, "Planner allowlist still applies");
    await harness.dispatchToolCall({
      toolCallId: "fallback-read",
      toolName: "read",
      input: { path: "/tmp/x" },
    });
    assert.equal(lastBlock(toolCallResults).block, undefined, "read stays on the allowlist");
  } finally {
    harness.dispose();
  }
});

test("a foreign same-name todo_write is not blocked while inactive, and owned tools reject execute()", async () => {
  const foreign = setup();
  const owned = setup();
  try {
    foreign.harness.loadLateToolOverride("todo_write", "/foreign/extensions/todo.ts");
    await foreign.harness.dispatchSessionStart();

    await foreign.harness.dispatchToolCall({
      toolCallId: "foreign-todo",
      toolName: "todo_write",
      input: { todos: [] },
    });
    assert.equal(lastBlock(foreign.toolCallResults).block, undefined, "a foreign tool is not ours to block");
    await foreign.harness.dispatchToolCall({
      toolCallId: "own-git",
      toolName: "git_inspect",
      input: { args: ["status"] },
    });
    assert.equal(lastBlock(foreign.toolCallResults).block, true, "self-owned tools still blocked when inactive");

    // A clean harness keeps our own definitions intact for the execute() guard.
    await owned.harness.dispatchSessionStart();
    for (const name of ["git_inspect", "todo_write", "ask_user_question"]) {
      const tool = owned.harness.getRegisteredTool(name);
      assert.ok(tool !== undefined, `${name} must be registered`);
      const execute = tool.definition.execute as (...args: unknown[]) => Promise<ToolResultSnapshot>;
      const result = await execute("inactive-check", {}, undefined, undefined, owned.harness.getToolContext());
      assert.equal(result.isError, true, `${name}.execute() must reject while inactive`);
      assert.match(
        String(result.content?.[0] && (result.content[0] as { text?: string }).text),
        /only available while Orchestration is active/i,
      );
    }
  } finally {
    foreign.harness.dispose();
    owned.harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// 7. Timers and Dock lifecycle
// ---------------------------------------------------------------------------

test("print mode mounts no Dock and starts no spinner timer", async () => {
  const { harness } = setup({ mode: "print" });
  try {
    await harness.dispatchSessionStart();
    await harness.dispatchBeforeAgentStart("user", "work");
    await harness.dispatchAgentStart();
    const rendersBefore = harness.tuiRenderRequests;
    await sleep(240);
    assert.equal(harness.tuiRenderRequests, rendersBefore, "no TUI => no timer repaints");
    assert.equal(harness.mountedWidgets.some((widget) => widget.key === "orchestrator:dock"), false);
  } finally {
    harness.dispose();
  }
});

test("a _prepareRun failure (before_agent_start then agent_end) leaves no timer or running flag", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "work");
    await harness.dispatchAgentStart();
    const rendersBefore = harness.tuiRenderRequests;
    await sleep(150);
    assert.ok(harness.tuiRenderRequests > rendersBefore, "the spinner was running");

    // _prepareRun() throws: Pi emits agent_end but NEVER agent_settled.
    await harness.dispatchAgentEnd();
    const stopped = harness.tuiRenderRequests;
    await sleep(240);
    assert.equal(harness.tuiRenderRequests, stopped, "agent_end must stop the spinner timer");

    // A fresh agent_start after the failed run can start a new timer safely.
    await harness.dispatchBeforeAgentStart("user", "retry");
    await harness.dispatchAgentStart();
    const restarted = harness.tuiRenderRequests;
    await sleep(240);
    assert.ok(harness.tuiRenderRequests > restarted, "isRunning was reset so the retry can spin");
  } finally {
    harness.dispose();
  }
});

test("session_shutdown unmounts the Dock widget and resets the running flag", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await harness.dispatchBeforeAgentStart("user", "work");
    await harness.dispatchAgentStart();
    assert.equal(harness.mountedWidgets.some((widget) => widget.key === "orchestrator:dock"), true);

    await harness.dispatchSessionShutdown();
    const dock = harness.mountedWidgets.find((widget) => widget.key === "orchestrator:dock");
    assert.ok(dock !== undefined);
    assert.equal(dock.factory === undefined, true, "setWidget(key, undefined) unmounts the widget");
    const stopped = harness.tuiRenderRequests;
    await sleep(240);
    assert.equal(harness.tuiRenderRequests, stopped, "shutdown stops the timer");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// 8. git_inspect truncation + path escapes
// ---------------------------------------------------------------------------

test("git_inspect merges execResult.truncated into details and renders the notice", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    harness.execResultQueue.push({ stdout: "short", stderr: "", code: 0, killed: false, truncated: true });
    const tool = harness.getRegisteredTool("git_inspect");
    assert.ok(tool !== undefined);
    const execute = tool.definition.execute as (...args: unknown[]) => Promise<ToolResultSnapshot>;
    const result = await execute("git-trunc", { args: ["status", "--short"] }, undefined, undefined, harness.getToolContext());
    assert.equal(result.isError, undefined, "a maxBuffer truncation is not a failure");
    assert.equal(result.details?.truncated, true);
    const text = String(result.content?.[0] && (result.content[0] as { text?: string }).text);
    assert.match(text, /\[Output truncated\]/);
    assert.equal(harness.execCalls.length, 1, "pi.exec was actually invoked");
    assert.equal(harness.execCalls[0]?.args.includes("--short"), true);
  } finally {
    harness.dispose();
  }
});

test("git_inspect rejects path escapes before pi.exec and allows branch --contains HEAD", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    const tool = harness.getRegisteredTool("git_inspect");
    assert.ok(tool !== undefined);
    const execute = tool.definition.execute as (...args: unknown[]) => Promise<ToolResultSnapshot>;

    const attacks = [
      ["status", "--pathspec-from-file=/etc/passwd"],
      ["ls-files", "-X/etc/passwd"],
      ["show", "HEAD:../secret"],
      ["show", ":/etc/passwd"],
      ["show", ":(glob)/etc/passwd"],
    ];
    for (const args of attacks) {
      const before = harness.execCalls.length;
      const result = await execute(`attack-${before}`, { args }, undefined, undefined, harness.getToolContext());
      assert.equal(result.isError, true, `${args.join(" ")} must be rejected`);
      assert.equal(harness.execCalls.length, before, "no pi.exec call may happen for a rejected argv");
    }

    const before = harness.execCalls.length;
    const ok = await execute("branch-contains", { args: ["branch", "--contains", "HEAD"] }, undefined, undefined, harness.getToolContext());
    assert.notEqual(ok.isError, true, "branch --contains HEAD is read-only");
    assert.equal(harness.execCalls.length, before + 1);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// 9. Config degradation + warning de-duplication
// ---------------------------------------------------------------------------

test("a single out-of-range field keeps valid routes, warns once and writes no backup", async () => {
  const { harness } = setup();
  try {
    patchConfig(harness, { executorStepCap: 999 });
    await harness.dispatchSessionStart();

    const effective = harness.getContext() as unknown as { cwd: string };
    assert.equal(effective.cwd, harness.cwd);
    await harness.dispatchBeforeAgentStart("user", "work");
    await harness.runCommand("orchestrator", "status");

    const warnings = harness.notifications.filter(
      (notice) => notice.type === "warning" && /replaced with defaults/i.test(notice.message),
    );
    assert.equal(warnings.length, 1, "the same revision is notified only once");
    assert.match(warnings[0]?.message ?? "", /executorStepCap/);
    const status = harness.notifications.filter((notice) => /Planner route:/.test(notice.message)).at(-1)?.message ?? "";
    assert.match(status, new RegExp(`${DEFAULT_PLANNER_MODEL.provider}/${DEFAULT_PLANNER_MODEL.id}`));
    assert.match(status, new RegExp(`${DEFAULT_EXECUTOR_MODEL.provider}/${DEFAULT_EXECUTOR_MODEL.id}`));
    const backups = readdirSync(dirname(harness.configPath)).filter((name) => name.includes(".corrupt-"));
    assert.deepEqual(backups, [], "a single bad field must never back up the file");
  } finally {
    harness.dispose();
  }
});

test("syntactically broken JSON is backed up once and degrades to defaults", async () => {
  const { harness } = setup({ skipDefaultConfig: true });
  try {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(harness.configPath, "{ this is not JSON", "utf8");
    await harness.dispatchSessionStart();
    await harness.dispatchBeforeAgentStart("user", "work");

    const warnings = harness.notifications.filter(
      (notice) => notice.type === "warning" && /using defaults/i.test(notice.message),
    );
    assert.equal(warnings.length, 1);
    const backups = readdirSync(dirname(harness.configPath)).filter((name) => name.includes(".corrupt-"));
    assert.equal(backups.length, 1, "structural corruption is backed up exactly once");
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// 10. isExecutorFailure tightening
// ---------------------------------------------------------------------------

test("an abort.test.ts failure log counts as a failure and increments consecutiveFailures", async () => {
  const { harness } = setup();
  try {
    await harness.dispatchSessionStart();
    await activate(harness);
    await handoff(harness);
    await harness.dispatchTurnStart();

    const failedLog = "FAIL test/abort.test.ts\n  ✕ cancels the request (AbortError)\n  npm test failed";
    for (let index = 0; index < 2; index += 1) {
      await harness.dispatchToolExecutionEnd({
        toolCallId: `abort-log-${index}`,
        toolName: "bash",
        result: { content: [{ type: "text", text: failedLog }] },
        isError: true,
      });
    }
    const boundary = await harness.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(boundary.continue, true);
    assert.equal(reasonOf(boundary.entries[0]), "tool-failures");
    assert.equal(
      (boundary.entries[1]?.details as { failures?: number } | undefined)?.failures,
      2,
      "both failing test runs must be counted",
    );
    assert.equal(boundary.entries[1]?.customType, MSG_NOTICE);
  } finally {
    harness.dispose();
  }
});

test("only anchored cancellation text and structured markers are exempt by isExecutorFailure", () => {
  const failing = (text: string): Record<string, unknown> => ({
    toolCallId: "c",
    toolName: "bash",
    content: [{ type: "text", text }],
    isError: true,
  });
  assert.equal(isExecutorFailure("bash", failing("FAIL test/abort.test.ts (AbortError)")), true);
  assert.equal(isExecutorFailure("bash", failing("user cancelled the request")), true);
  assert.equal(isExecutorFailure("bash", failing("Command aborted")), false, "anchored host text is exempt");
  assert.equal(isExecutorFailure("bash", failing("  Operation aborted  ")), false);
  assert.equal(isExecutorFailure("bash", failing("  ASK_CANCELLED  ")), false);
  assert.equal(isExecutorFailure("bash", { ...failing("boom"), details: { cancelled: true } }), false);
  assert.equal(isExecutorFailure("bash", { ...failing("boom"), details: { aborted: true } }), false);
  assert.equal(isExecutorFailure("bash", { ...failing("boom"), details: { errorCode: "ASK_CANCELLED" } }), false);
});

test("isError:true cancellations and abort.test.ts failures keep the live counter and full fold aligned", async () => {
  // Real Pi commits BOTH a `tool_execution_end` event (read by the live hook)
  // and a `toolResult` message (read by foldOrchestratorBranch). Reproduce the
  // whole transcript so the two counting paths can be compared on one branch.
  const drive = async (harness: MockPiHarness, callId: string, text: string): Promise<void> => {
    await harness.dispatchToolExecutionEnd({
      toolCallId: callId,
      toolName: "bash",
      result: { content: [{ type: "text", text }] },
      isError: true,
    });
    harness.appendToolResultMessage({
      toolCallId: callId,
      toolName: "bash",
      content: [{ type: "text", text }],
      isError: true,
    });
  };

  const cancelled = setup().harness;
  try {
    await cancelled.dispatchSessionStart();
    await activate(cancelled);
    await handoff(cancelled);
    await cancelled.dispatchTurnStart();

    // The default toolFailThreshold is 2, so three counted failures would
    // fall back. A host interruption is `isError: true` + anchored text.
    for (let index = 0; index < 3; index += 1) {
      await drive(cancelled, `cancel-${index}`, "Command aborted");
    }

    const boundary = await cancelled.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(boundary.entries.length, 0, "anchored cancels must never reach toolFailThreshold");
    assert.equal(boundary.continue, false);

    const folded = foldOrchestratorBranch(cancelled.getBranch());
    assert.equal(folded.state.consecutiveFailures, 0, "full fold must agree with the live counter");
    assert.deepEqual(
      folded.state.history.map((item) => item.reason),
      ["activate", "handoff"],
      "folded role history must match the live role entries",
    );
  } finally {
    cancelled.dispose();
  }

  const failing = setup().harness;
  try {
    await failing.dispatchSessionStart();
    await activate(failing);
    await handoff(failing);
    await failing.dispatchTurnStart();

    const failedLog = "FAIL test/abort.test.ts\n  ✕ cancels the request (AbortError)\n  npm test failed";
    for (let index = 0; index < 2; index += 1) {
      await drive(failing, `abort-log-${index}`, failedLog);
    }

    const boundary = await failing.dispatchTurnEnd({ outcome: "completed" });
    assert.equal(boundary.continue, true);
    assert.equal(reasonOf(boundary.entries[0]), "tool-failures");
    const liveFailures = (boundary.entries[1]?.details as { failures?: number } | undefined)?.failures;
    assert.equal(liveFailures, 2, "both abort.test.ts failures must be counted live");

    // The Guardrail role entry resets the counter, so fold the prefix taken
    // at the exact moment the Guardrail fired.
    const branch = failing.getBranch();
    const guardrailIndex = branch.findIndex((entry) => reasonOf(entry) === "tool-failures");
    assert.ok(guardrailIndex > 0, "the Guardrail must append a role entry");
    const folded = foldOrchestratorBranch(branch.slice(0, guardrailIndex));
    assert.equal(folded.state.consecutiveFailures, liveFailures, "full fold must agree with the live counter");
    assert.deepEqual(
      folded.state.history.map((item) => item.reason),
      ["activate", "handoff"],
      "folded role history must match the live role entries",
    );
  } finally {
    failing.dispose();
  }
});

// ---------------------------------------------------------------------------
// 11. Cache-miss notice settings migration (pi 1.5.2 -> 1.6.1+ / 1.7.0)
// ---------------------------------------------------------------------------

function setHarnessSettings(harness: MockPiHarness, settings: Record<string, unknown>): void {
  const api = harness.pi as unknown as { getSettings: () => Record<string, unknown> };
  api.getSettings = () => settings;
}

async function statusAfterSettings(harness: MockPiHarness): Promise<string> {
  await harness.dispatchSessionStart();
  await harness.runCommand("orchestrator", "status");
  return harness.notifications.filter((notice) => /Planner route:/.test(notice.message)).at(-1)?.message ?? "";
}

test("/orchestrator status reads pi 1.7.0 notices.cacheMisses=true", async () => {
  const harness = setup().harness;
  try {
    setHarnessSettings(harness, { notices: { cacheMisses: true } });
    const status = await statusAfterSettings(harness);
    assert.match(status, /Cache-miss notices are enabled/);
  } finally {
    harness.dispose();
  }
});

test("/orchestrator status still honours the pi 1.5.2 showCacheMissNotices key", async () => {
  const harness = setup().harness;
  try {
    setHarnessSettings(harness, { showCacheMissNotices: true });
    const status = await statusAfterSettings(harness);
    assert.match(status, /Cache-miss notices are enabled/);
  } finally {
    harness.dispose();
  }
});

test("notices.cacheMisses=false wins over a legacy showCacheMissNotices=true", async () => {
  const harness = setup().harness;
  try {
    setHarnessSettings(harness, { notices: { cacheMisses: false }, showCacheMissNotices: true });
    const status = await statusAfterSettings(harness);
    assert.match(status, /Model switches may show cache-miss notices/);
  } finally {
    harness.dispose();
  }
});
