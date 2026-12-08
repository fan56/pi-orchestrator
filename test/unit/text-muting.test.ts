/**
 * Unit tests for ADR-0005 native assistant-body muting: the pure dispatch
 * table (`decideBodyExempt`), the bounded exact-text exemption store, the
 * fold write path (live + full rebuild parity), the rendering transformer
 * (pass-through gates + active muting + failure containment), and the
 * `muteIntermediateText` config leaf (default / parse / normalize / patch).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import type { MarkdownTransformContext } from "@earendil-works/pi-coding-agent";

import { ENTRY_ROLE } from "../../src/core/types.ts";
import type { OrchestratorRole, RoleReason } from "../../src/core/types.ts";
import {
  applyAssistantMessageToFold,
  applyRoleEntryToFold,
  createFoldWorkspace,
  foldOrchestratorBranch,
} from "../../src/core/fold.ts";
import {
  MUTE_EXEMPT_CAP,
  MuteExemptStore,
  assistantBodyText,
  decideBodyExempt,
} from "../../src/core/text-muting.ts";
import { applyScopePatch, resolveEffectiveConfig } from "../../src/core/config-model.ts";
import { DEFAULT_ORCHESTRATOR_CONFIG, normalizeOrchestratorConfigFile, parseOrchestratorConfigFile } from "../../src/core/schema.ts";
import { ConfigStore } from "../../src/infra/config-store.ts";
import { createSessionRuntime } from "../../src/runtime/session-runtime.ts";
import { createAssistantBodyMuter } from "../../src/tui/text-mute-transformer.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let seq = 0;
function roleEntry(
  reason: RoleReason,
  role: OrchestratorRole | null = "planner",
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  seq += 1;
  return {
    type: "custom",
    customType: ENTRY_ROLE,
    id: `role-${seq}`,
    timestamp: seq * 100,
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

function assistantMessage(
  blocks: readonly unknown[],
  stopReason?: string,
): Record<string, unknown> {
  return {
    role: "assistant",
    content: [...blocks],
    ...(stopReason === undefined ? {} : { stopReason }),
  };
}

function assistantEntry(
  blocks: readonly unknown[],
  stopReason?: string,
): Record<string, unknown> {
  seq += 1;
  return {
    type: "message",
    id: `assistant-${seq}`,
    timestamp: seq * 100,
    message: assistantMessage(blocks, stopReason),
  };
}

function textBlock(text: string): Record<string, unknown> {
  return { type: "text", text };
}

function toolCall(id: string): Record<string, unknown> {
  return { type: "toolCall", id, name: "read", arguments: {} };
}

function ctx(messageType: MarkdownTransformContext["messageType"] = "assistant"): MarkdownTransformContext {
  return { messageType, isStreaming: false, availableWidth: 80 };
}

function tempConfigFile(value: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-orchestrator-mute-test-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "pi-orchestrator.json");
  writeFileSync(path, JSON.stringify({ version: 1, ...value }));
  return path;
}

function configFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    enabled: true,
    workspaceScoped: true,
    planner: { provider: "anthropic", model: "opus", effort: "high" },
    executor: { provider: "anthropic", model: "sonnet", effort: "low" },
    executorStepCap: 30,
    toolFailThreshold: 2,
    maxReviewRounds: 2,
    workspaces: {},
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. decideBodyExempt — the five-row dispatch table, every boundary
// ---------------------------------------------------------------------------

describe("decideBodyExempt", () => {
  test("error / aborted are exempt for any role and plan", () => {
    assert.equal(decideBodyExempt("error", null, null), true);
    assert.equal(decideBodyExempt("error", "planner", "# P"), true);
    assert.equal(decideBodyExempt("aborted", "executor", null), true);
    assert.equal(decideBodyExempt("aborted", "executor", "# P"), true);
  });

  test("stop / length + planner + plan != null (done path) is exempt", () => {
    assert.equal(decideBodyExempt("stop", "planner", "# P"), true);
    assert.equal(decideBodyExempt("length", "planner", "# P"), true);
  });

  test("stop / length + planner + plan === null (seal direct answer) is NOT exempt", () => {
    assert.equal(decideBodyExempt("stop", "planner", null), false);
    assert.equal(decideBodyExempt("length", "planner", null), false);
  });

  test("stop / length + executor is NOT exempt (card expands the report)", () => {
    assert.equal(decideBodyExempt("stop", "executor", "# P"), false);
    assert.equal(decideBodyExempt("length", "executor", null), false);
  });

  test("toolUse / deferred and unknown stopReasons are NOT exempt", () => {
    assert.equal(decideBodyExempt("toolUse", "planner", "# P"), false);
    assert.equal(decideBodyExempt("deferred", "executor", "# P"), false);
    assert.equal(decideBodyExempt(undefined, "planner", "# P"), false);
    // role === null never reaches the fold, but the pure table still answers.
    assert.equal(decideBodyExempt("stop", null, "# P"), false);
  });
});

// ---------------------------------------------------------------------------
// 2. MuteExemptStore — insert, eviction, conflict removal, resetFrom
// ---------------------------------------------------------------------------

describe("MuteExemptStore", () => {
  test("exempt adds once, empty text is ignored, snapshot keeps insertion order", () => {
    const store = new MuteExemptStore();
    store.exempt("A");
    store.exempt("A"); // idempotent
    store.exempt("B");
    store.exempt(""); // never stored
    assert.deepEqual([...store.snapshot()], ["A", "B"]);
    assert.equal(store.size, 2);
    assert.equal(store.has("A"), true);
    assert.equal(store.has(""), false);
  });

  test("capacity eviction drops the oldest insertion past MUTE_EXEMPT_CAP", () => {
    const store = new MuteExemptStore();
    for (let i = 0; i < MUTE_EXEMPT_CAP + 5; i += 1) store.exempt(`t${i}`);
    assert.equal(store.size, MUTE_EXEMPT_CAP);
    assert.equal(store.has("t0"), false, "oldest evicted");
    assert.equal(store.has("t4"), false, "pre-cap tail evicted");
    assert.equal(store.has("t5"), true, "first survivor");
    assert.equal(store.has(`t${MUTE_EXEMPT_CAP + 4}`), true, "newest kept");
    assert.deepEqual([...store.snapshot()][0], "t5");
  });

  test("mute removes an exempted text so re-folds stay authoritative", () => {
    const store = new MuteExemptStore();
    store.exempt("A");
    store.exempt("B");
    store.mute("A");
    assert.deepEqual([...store.snapshot()], ["B"]);
    store.mute("missing"); // no-op
    store.mute(""); // no-op
    assert.deepEqual([...store.snapshot()], ["B"]);
  });

  test("resetFrom replaces the whole content in the other store's order", () => {
    const a = new MuteExemptStore();
    a.exempt("X");
    a.exempt("Y");
    const b = new MuteExemptStore();
    b.exempt("stale");
    b.resetFrom(a);
    assert.deepEqual([...b.snapshot()], ["X", "Y"]);
    assert.equal(b.has("stale"), false);
    // Mutating the source afterwards does not leak into the copy.
    a.exempt("Z");
    assert.equal(b.has("Z"), false);
  });
});

// ---------------------------------------------------------------------------
// 3. assistantBodyText — exact body extraction
// ---------------------------------------------------------------------------

describe("assistantBodyText", () => {
  test("returns '' for non-objects, missing or non-array content", () => {
    assert.equal(assistantBodyText(undefined), "");
    assert.equal(assistantBodyText(null), "");
    assert.equal(assistantBodyText("text"), "");
    assert.equal(assistantBodyText({}), "");
    assert.equal(assistantBodyText({ content: "nope" }), "");
  });

  test("concatenates text blocks and skips everything else", () => {
    assert.equal(assistantBodyText({ content: [] }), "");
    assert.equal(assistantBodyText({ content: [toolCall("c1")] }), "");
    assert.equal(assistantBodyText({ content: [{ type: "thinking", thinking: "hmm" }] }), "");
    assert.equal(assistantBodyText({ content: [{ type: "text", text: 42 }] }), "");
    assert.equal(
      assistantBodyText({ content: [{ type: "text", text: "a" }, toolCall("c1"), { type: "text", text: "b" }] }),
      "ab",
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Fold write path — dispatch + store parity across both paths
// ---------------------------------------------------------------------------

describe("fold mute-exempt dispatch", () => {
  test("applyAssistantMessageToFold writes/withdraws the store per dispatch row", () => {
    const ws = createFoldWorkspace();
    applyRoleEntryToFold(ws, "r1", {
      v: 1,
      role: "planner",
      reason: "activate",
      plan: null,
      notes: null,
      reviewRound: 0,
      prev: null,
      selection: null,
    });

    // planner + plan === null (seal path): mute, not exempt.
    applyAssistantMessageToFold(ws, "m1", assistantMessage([textBlock("direct")], "stop"));
    assert.equal(ws.muteExemptTexts.has("direct"), false);

    // done role entry keeps role=planner and plan != null; the next assistant
    // message_end is the done-path final reply → exempt.
    applyRoleEntryToFold(ws, "r2", {
      v: 1,
      role: "planner",
      reason: "done",
      plan: "# P",
      notes: null,
      reviewRound: 0,
      prev: "planner",
      selection: null,
    });
    applyAssistantMessageToFold(ws, "m2", assistantMessage([textBlock("FINAL")], "stop"));
    assert.equal(ws.muteExemptTexts.has("FINAL"), true);

    // Executor step report (stop) is NOT exempt; aborted half text IS.
    applyRoleEntryToFold(ws, "r3", {
      v: 1,
      role: "executor",
      reason: "handoff",
      plan: "# P",
      notes: null,
      reviewRound: 0,
      prev: "planner",
      selection: null,
    });
    applyAssistantMessageToFold(ws, "m3", assistantMessage([textBlock("step report")], "stop"));
    assert.equal(ws.muteExemptTexts.has("step report"), false);
    applyAssistantMessageToFold(ws, "m4", assistantMessage([textBlock("half text")], "aborted"));
    assert.equal(ws.muteExemptTexts.has("half text"), true);

    // A conflicting dispatch withdraws an earlier exemption (byte-identical body).
    applyAssistantMessageToFold(ws, "m5", assistantMessage([textBlock("FINAL")], "stop"));
    assert.equal(ws.muteExemptTexts.has("FINAL"), false);

    // Empty bodies never touch the store.
    applyAssistantMessageToFold(ws, "m6", assistantMessage([toolCall("c1")], "stop"));
    assert.equal(ws.muteExemptTexts.size, 1); // only "half text"
  });

  test("role === null messages never dispatch (inactive fold)", () => {
    const ws = createFoldWorkspace();
    applyAssistantMessageToFold(ws, "m1", assistantMessage([textBlock("plain")], "stop"));
    assert.equal(ws.muteExemptTexts.size, 0);
  });

  test("foldOrchestratorBranch rebuild produces the same store as the live path", () => {
    const branch = [
      roleEntry("activate"),
      assistantEntry([textBlock("intermediate")], "stop"),
      roleEntry("done", "planner", { plan: "# P", prev: "planner" }),
      assistantEntry([textBlock("FINAL")], "stop"),
      roleEntry("handoff", "executor", { plan: "# P", prev: "planner" }),
      assistantEntry([textBlock("report")], "stop"),
      assistantEntry([textBlock("half")], "error"),
    ];
    const folded = foldOrchestratorBranch(branch);
    assert.deepEqual([...folded.muteExemptTexts.snapshot()], ["FINAL", "half"]);

    // Live application of the same entries reaches the identical verdicts.
    const ws = createFoldWorkspace();
    for (const entry of branch) {
      if (entry.type === "custom") {
        applyRoleEntryToFold(ws, String(entry.id), entry.data as never);
      } else {
        applyAssistantMessageToFold(ws, String(entry.id), entry.message as Record<string, unknown>);
      }
    }
    assert.deepEqual([...ws.muteExemptTexts.snapshot()], [...folded.muteExemptTexts.snapshot()]);
  });
});

// ---------------------------------------------------------------------------
// 5. Transformer — pass-through gates and active muting
// ---------------------------------------------------------------------------

describe("createAssistantBodyMuter", () => {
  function activatedRuntime(configValue?: Record<string, unknown>) {
    const configPath = configValue === undefined ? join(tmpdir(), "pi-orchestrator-mute-missing.json") : tempConfigFile(configValue);
    const runtime = createSessionRuntime({ configStore: new ConfigStore(configPath) });
    runtime.applyCommittedEntry(roleEntry("activate"));
    return runtime;
  }

  test("inactive runtime passes every markdown through", () => {
    const muter = createAssistantBodyMuter(createSessionRuntime());
    assert.equal(muter("visible", ctx()), "visible");
    assert.equal(muter("visible", ctx("user")), "visible");
  });

  test("active runtime mutes intermediate assistant bodies only", () => {
    const runtime = activatedRuntime();
    const muter = createAssistantBodyMuter(runtime);
    assert.equal(muter("intermediate", ctx()), "", "assistant body muted while active");
    assert.equal(muter("question", ctx("user")), "question", "user surface untouched");
    assert.equal(muter("thought", ctx("assistant-thinking")), "thought", "thinking surface untouched");
  });

  test("exempt bodies (done-path final reply) pass through natively", () => {
    const runtime = activatedRuntime();
    const muter = createAssistantBodyMuter(runtime);
    runtime.applyCommittedEntry(roleEntry("done", "planner", { plan: "# P", prev: "planner" }));
    runtime.applyCommittedEntry(assistantEntry([textBlock("FINAL REPLY")], "stop"));
    assert.equal(runtime.muteExemptTexts.has("FINAL REPLY"), true);
    assert.equal(muter("FINAL REPLY", ctx()), "FINAL REPLY");
    assert.equal(muter("still-muted", ctx()), "");
  });

  test("muteIntermediateText=false passes everything through while active", () => {
    const runtime = activatedRuntime({ muteIntermediateText: false });
    const muter = createAssistantBodyMuter(runtime);
    assert.equal(runtime.getEffectiveConfig("").muteIntermediateText, false);
    assert.equal(muter("intermediate", ctx()), "intermediate");
  });

  test("a config-store failure never breaks the render path", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-orchestrator-mute-eisdir-"));
    after(() => rmSync(dir, { recursive: true, force: true }));
    // statSync succeeds on a directory; readFileSync throws EISDIR → load() throws.
    const runtime = createSessionRuntime({ configStore: new ConfigStore(dir) });
    runtime.applyCommittedEntry(roleEntry("activate"));
    const muter = createAssistantBodyMuter(runtime);
    assert.equal(muter("kept", ctx()), "kept");
  });
});

// ---------------------------------------------------------------------------
// 6. Config leaf — default, strict parse, normalize, scope patch
// ---------------------------------------------------------------------------

describe("muteIntermediateText config leaf", () => {
  test("defaults to true on absent/legacy files and resolves into EffectiveConfig", () => {
    assert.equal(DEFAULT_ORCHESTRATOR_CONFIG.muteIntermediateText, true);
    const resolved = resolveEffectiveConfig(normalizeOrchestratorConfigFile(configFixture()), "");
    assert.equal(resolved.muteIntermediateText, true);
    const off = resolveEffectiveConfig(
      normalizeOrchestratorConfigFile(configFixture({ muteIntermediateText: false })),
      "",
    );
    assert.equal(off.muteIntermediateText, false);
  });

  test("strict parser accepts only booleans; normalize treats non-false as true", () => {
    assert.equal(parseOrchestratorConfigFile(configFixture({ muteIntermediateText: false }))?.muteIntermediateText, false);
    assert.equal(parseOrchestratorConfigFile(configFixture({ muteIntermediateText: true }))?.muteIntermediateText, true);
    assert.equal(parseOrchestratorConfigFile(configFixture({ muteIntermediateText: "yes" })), null);
    assert.equal(parseOrchestratorConfigFile(configFixture({ muteIntermediateText: 1 })), null);
    const normalized = normalizeOrchestratorConfigFile(configFixture({ muteIntermediateText: "yes" }));
    assert.equal(normalized.muteIntermediateText, true, "normalize is lenient: !== false");
  });

  test("global patch applies, null restores the default, undefined keeps the file", () => {
    const base = normalizeOrchestratorConfigFile(configFixture());
    const off = applyScopePatch(base, "global", "", { muteIntermediateText: false });
    assert.equal(off.muteIntermediateText, false);
    const kept = applyScopePatch(off, "global", "", {});
    assert.equal(kept.muteIntermediateText, false, "undefined keeps the file value");
    const reverted = applyScopePatch(off, "global", "", { muteIntermediateText: null });
    assert.equal(reverted.muteIntermediateText, true, "null restores the built-in default");
  });

  test("workspace patches never touch the global-only leaf", () => {
    const base = normalizeOrchestratorConfigFile(configFixture());
    const patched = applyScopePatch(base, "workspace", "/w", { muteIntermediateText: false, enabled: false });
    assert.equal(patched.muteIntermediateText, true, "unchanged globally");
    assert.deepEqual(patched.workspaces["/w"], { enabled: false }, "leaf not written into the override");
  });
});
