/**
 * Durable-host projection fixtures (design: sync-dsh-1.8.1 §4.1, F9).
 *
 * Under `pi-durable-tui` the `context_with_system` handler receives the
 * UNMERGED transcript: a leading system message carrying `sections` and the
 * full `toolsAdded`, followed by one delta system message per later
 * section/tool change (design §0 difference table, row 1). The host merges
 * them only when converting to a provider request, so the projection must be
 * safe for both the single-message (D1) and multi-delta (D2) shapes, plus the
 * stable content-only shape (D3).
 *
 * The merge helpers below mirror the semantics of `getCurrentSystemMessage` /
 * `getCurrentTools` / `contentText` / `getSystemMessageText` from the
 * pi-durable-tui 0.16.0 bundle
 * (`bundle/chunks/chunk-FHBFZECI.js`, `chunk-LHHXC2LL.js`), so the final
 * assertion per group checks the merged outbound system text and tool list
 * the way the durable host itself would build them.
 *
 * This file is a fixture contract only: `projectContextWithSystem` is treated
 * as read-only. A failing fixture here means a projection defect to be fixed
 * in a dedicated work package, never by weakening these assertions.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { projectContextWithSystem } from "../../src/runtime/tool-visibility.ts";

interface TestMessage {
  role: string;
  content?: unknown;
  sections?: Record<string, string | null>;
  toolsAdded?: unknown[];
  toolsRemoved?: unknown[];
  timestamp?: number;
}

// ---------------------------------------------------------------------------
// Fixtures (design §4.1: D1 / D2 / D3)
// ---------------------------------------------------------------------------

function tool(name: string): { name: string; description: string } {
  return { name, description: `${name} tool` };
}

const HOST_TOOL_NAMES = ["read", "bash"];
const ORCHESTRATOR_TOOL_NAMES = [
  "orchestrator_handoff",
  "git_inspect",
  "todo_write",
  "ask_user_question",
];

/** D1: single already-merged system message (host tools + orchestrator tools). */
function buildD1(): TestMessage[] {
  return [
    {
      role: "system",
      content: "",
      sections: { tools: "TOOLS SECTION", rules: "RULES SECTION" },
      toolsAdded: [
        tool("read"),
        tool("bash"),
        tool("orchestrator_handoff"),
        tool("git_inspect"),
        tool("todo_write"),
      ],
      timestamp: 0,
    },
    { role: "user", content: "do the task", timestamp: 1 },
  ];
}

/**
 * D2: multi-delta transcript. Leading system message with host tools only,
 * then a delta registering the orchestrator tools mid-run, then a delta
 * deleting the `rules` section and removing `bash`, then a bare tool-only
 * delta (no section update) registering the remaining orchestrator tools.
 */
function buildD2(): TestMessage[] {
  return [
    {
      role: "system",
      content: "",
      sections: { tools: "TOOLS SECTION", rules: "RULES SECTION" },
      toolsAdded: [tool("read"), tool("bash")],
      timestamp: 0,
    },
    { role: "user", content: "do the task", timestamp: 1 },
    {
      role: "system",
      content: "",
      sections: { tools: "TOOLS SECTION V2" },
      toolsAdded: [tool("orchestrator_handoff"), tool("git_inspect")],
      timestamp: 2,
    },
    { role: "assistant", content: [{ type: "text", text: "working" }], timestamp: 3 },
    {
      role: "system",
      content: "",
      sections: { rules: null },
      toolsRemoved: [{ name: "bash" }],
      timestamp: 4,
    },
    {
      role: "system",
      content: "",
      toolsAdded: [tool("todo_write"), tool("ask_user_question")],
      timestamp: 5,
    },
  ];
}

/** D3: stable content-only system message without any `sections` field. */
function buildD3(): TestMessage[] {
  return [
    {
      role: "system",
      content: "You are a coding agent.",
      toolsAdded: [
        tool("read"),
        tool("bash"),
        tool("orchestrator_handoff"),
        tool("git_inspect"),
      ],
      timestamp: 0,
    },
    { role: "user", content: "do the task", timestamp: 1 },
  ];
}

// ---------------------------------------------------------------------------
// Roles (design §4.1: inactive / planner / executor)
// ---------------------------------------------------------------------------

interface RoleSpec {
  readonly label: "inactive" | "planner" | "executor";
  readonly hiddenToolNames: ReadonlySet<string>;
  readonly rolePrompt: string;
}

const ROLES: readonly RoleSpec[] = [
  {
    label: "inactive",
    hiddenToolNames: new Set(ORCHESTRATOR_TOOL_NAMES),
    rolePrompt: "",
  },
  {
    label: "planner",
    hiddenToolNames: new Set<string>(),
    rolePrompt: "PLANNER ROLE PROMPT",
  },
  {
    label: "executor",
    hiddenToolNames: new Set(["orchestrator_handoff"]),
    rolePrompt: "EXECUTOR ROLE PROMPT",
  },
];

// ---------------------------------------------------------------------------
// Bundle-equivalent merge helpers (pi-durable-tui getCurrentSystemMessage)
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toolNameOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  const record = asRecord(value);
  const name = record === null ? undefined : record.name;
  return typeof name === "string" ? name : null;
}

/** Bundle `contentText`: string as-is; block content filtered to text blocks. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => asRecord(block)?.type === "text")
      .map((block) => String(asRecord(block)?.text ?? ""))
      .join("\n");
  }
  return "";
}

/** Bundle `getCurrentTools`: kept in Map insertion order (first appearance); removals applied before additions within each message. */
function getCurrentTools(messages: readonly TestMessage[]): unknown[] {
  const tools = new Map<string, unknown>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const removed of message.toolsRemoved ?? []) {
      const name = toolNameOf(removed);
      if (name !== null) tools.delete(name);
    }
    for (const added of message.toolsAdded ?? []) {
      const name = toolNameOf(added);
      if (name !== null) tools.set(name, added);
    }
  }
  return [...tools.values()];
}

/**
 * Bundle `getCurrentSystemMessage`: joins system content with blank lines,
 * applies `sections` with `null` as deletion, keeps the first system
 * timestamp, and re-adds the surviving tool declarations.
 */
function getCurrentSystemMessage(messages: readonly TestMessage[]): TestMessage | null {
  const content: string[] = [];
  const sections = new Map<string, string | null>();
  let timestamp: number | undefined;
  for (const message of messages) {
    if (message.role !== "system") continue;
    timestamp ??= message.timestamp;
    const text = contentText(message.content);
    if (text.length > 0) content.push(text);
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(name);
      else sections.set(name, value);
    }
  }
  const tools = getCurrentTools(messages);
  if (timestamp === undefined && tools.length === 0) return null;
  const merged: TestMessage = { role: "system", content: content.join("\n\n") };
  if (sections.size > 0) merged.sections = Object.fromEntries(sections);
  if (tools.length > 0) merged.toolsAdded = tools;
  merged.timestamp = timestamp ?? 0;
  return merged;
}

/** Bundle `getSystemMessageText`: content plus non-null section values. */
function mergedSystemText(merged: TestMessage): string {
  const parts = [contentText(merged.content)];
  for (const text of Object.values(merged.sections ?? {})) {
    if (text !== null) parts.push(text);
  }
  return parts.filter((part) => part.length > 0).join("\n\n");
}

// ---------------------------------------------------------------------------
// Shared assertion sweep (design §4.1 five-point checklist)
// ---------------------------------------------------------------------------

function declaredToolNames(message: TestMessage): string[] {
  const names: string[] = [];
  for (const key of ["toolsAdded", "toolsRemoved"] as const) {
    for (const item of message[key] ?? []) {
      const name = toolNameOf(item);
      if (name !== null) names.push(name);
    }
  }
  return names;
}

function roleHintIndexes(
  projected: readonly TestMessage[],
  rolePrompt: string,
): number[] {
  const indexes: number[] = [];
  for (let index = 0; index < projected.length; index += 1) {
    const message = projected[index];
    if (message.role !== "system") continue;
    const section = message.sections?.orchestrator_role;
    if (section === rolePrompt && rolePrompt !== "") {
      indexes.push(index);
      continue;
    }
    if (typeof message.content === "string" && rolePrompt !== "" && message.content.includes(rolePrompt)) {
      indexes.push(index);
    }
  }
  return indexes;
}

/**
 * Run the §4.1 checklist for one fixture × one role.
 *
 * `prunedSystemTimestamps` names the input system messages the projection is
 * expected to prune (only filter-emptied deltas may ever disappear).
 */
function assertDurableGroup(
  group: string,
  build: () => TestMessage[],
  role: RoleSpec,
  prunedSystemTimestamps: readonly number[],
): void {
  const context = `${group} x ${role.label}`;
  const messages = build();
  const before = structuredClone(messages);
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: role.hiddenToolNames,
    rolePrompt: role.rolePrompt,
  });

  // 1. Purity: the input transcript is deep-equal to its clone afterwards.
  assert.deepEqual(messages, before, `${context}: input must not be mutated`);

  // 2. No hidden tool name survives in any projected system message.
  for (const message of projected) {
    if (message.role !== "system") continue;
    for (const name of declaredToolNames(message)) {
      assert.equal(
        role.hiddenToolNames.has(name),
        false,
        `${context}: hidden tool "${name}" survived in a system message`,
      );
    }
  }

  // 3. The role hint appears exactly once, at result index 0 (inactive: never).
  const hintIndexes = roleHintIndexes(projected, role.rolePrompt);
  if (role.rolePrompt === "") {
    for (const message of projected) {
      assert.equal(
        message.sections?.orchestrator_role,
        undefined,
        `${context}: inactive projection must not carry an orchestrator_role section`,
      );
    }
    assert.deepEqual(
      hintIndexes,
      [],
      `${context}: inactive projection must not carry a role hint`,
    );
  } else {
    assert.deepEqual(
      hintIndexes,
      [0],
      `${context}: role hint must appear exactly once, on the first message`,
    );
  }

  // 4 + 5. Survival set: every input system message survives unless it is an
  // expected filter-emptied delta. Messages with non-empty content, non-empty
  // sections, or null-deletion markers are inside the surviving set by
  // construction (only bare tool deltas appear in `prunedSystemTimestamps`).
  const survivingTimestamps = projected
    .filter((message) => message.role === "system")
    .map((message) => message.timestamp);
  const expectedTimestamps = messages
    .filter((message) => message.role === "system")
    .map((message) => message.timestamp)
    .filter(
      (timestamp): timestamp is number =>
        timestamp !== undefined && !prunedSystemTimestamps.includes(timestamp),
    );
  assert.deepEqual(
    survivingTimestamps,
    expectedTimestamps,
    `${context}: pruned system messages must match the expected set`,
  );

  // Merged outbound system text and tool list, per bundle semantics.
  const merged = getCurrentSystemMessage(projected);
  assert.ok(merged !== null, `${context}: merged system message must exist`);
  const text = mergedSystemText(merged);
  if (role.rolePrompt !== "") {
    assert.ok(
      text.includes(role.rolePrompt),
      `${context}: merged system text must contain the role prompt`,
    );
  } else {
    assert.equal(
      text.includes("ROLE PROMPT"),
      false,
      `${context}: merged system text must not contain a role prompt`,
    );
  }
  const mergedToolNames = (merged.toolsAdded ?? [])
    .map((item) => toolNameOf(item))
    .filter((name): name is string => name !== null);
  for (const name of mergedToolNames) {
    assert.equal(
      role.hiddenToolNames.has(name),
      false,
      `${context}: merged tool list must not contain hidden "${name}"`,
    );
  }
  if (role.label === "executor") {
    assert.ok(
      mergedToolNames.includes("git_inspect"),
      `${context}: executor must keep git_inspect in the merged tool list`,
    );
  }
  if (role.label === "planner") {
    assert.ok(
      mergedToolNames.includes("orchestrator_handoff"),
      `${context}: planner must keep orchestrator_handoff in the merged tool list`,
    );
  }

}

// ---------------------------------------------------------------------------
// D1: single merged system message
// ---------------------------------------------------------------------------

test("D1 inactive: strips owned tools and injects no role hint", () => {
  assertDurableGroup("D1", buildD1, ROLES[0], []);
  const projected = projectContextWithSystem(buildD1(), {
    hiddenToolNames: ROLES[0].hiddenToolNames,
    rolePrompt: ROLES[0].rolePrompt,
  });
  assert.equal(projected.length, 2, "D1 never prunes its leading system message");
  assert.deepEqual(projected[0].toolsAdded, [tool("read"), tool("bash")]);
  assert.deepEqual(projected[0].sections, { tools: "TOOLS SECTION", rules: "RULES SECTION" });
});

test("D1 planner: keeps every tool and writes the role section at index 0", () => {
  assertDurableGroup("D1", buildD1, ROLES[1], []);
  const projected = projectContextWithSystem(buildD1(), {
    hiddenToolNames: ROLES[1].hiddenToolNames,
    rolePrompt: ROLES[1].rolePrompt,
  });
  assert.equal(projected.length, 2);
  assert.deepEqual(projected[0].sections, {
    tools: "TOOLS SECTION",
    rules: "RULES SECTION",
    orchestrator_role: "PLANNER ROLE PROMPT",
  });
  assert.equal(projected[0].content, "");
});

test("D1 executor: strips only orchestrator_handoff and writes the role section", () => {
  assertDurableGroup("D1", buildD1, ROLES[2], []);
  const projected = projectContextWithSystem(buildD1(), {
    hiddenToolNames: ROLES[2].hiddenToolNames,
    rolePrompt: ROLES[2].rolePrompt,
  });
  assert.deepEqual(projected[0].toolsAdded, [
    tool("read"),
    tool("bash"),
    tool("git_inspect"),
    tool("todo_write"),
  ]);
  assert.equal(projected[0].sections?.orchestrator_role, "EXECUTOR ROLE PROMPT");
});

// ---------------------------------------------------------------------------
// D2: multi-delta system transcript
// ---------------------------------------------------------------------------

test("D2 inactive: filter-emptied tool delta is pruned, marked deltas survive", () => {
  // Timestamp 5 is the bare tool-only delta; both of its tools are hidden for
  // the inactive role, so it becomes an empty shell and must be pruned.
  assertDurableGroup("D2", buildD2, ROLES[0], [5]);
  const projected = projectContextWithSystem(buildD2(), {
    hiddenToolNames: ROLES[0].hiddenToolNames,
    rolePrompt: ROLES[0].rolePrompt,
  });
  assert.equal(projected.length, 5, "exactly the bare tool delta is pruned");
  assert.deepEqual(
    projected.map((message) => message.timestamp),
    [0, 1, 2, 3, 4],
  );
  // The section-updating delta survives without tool fields; the null-marker
  // delta keeps its toolsRemoved payload.
  assert.deepEqual(projected[2].sections, { tools: "TOOLS SECTION V2" });
  assert.equal("toolsAdded" in projected[2], false);
  assert.deepEqual(projected[4].sections, { rules: null });
  assert.deepEqual(projected[4].toolsRemoved, [{ name: "bash" }]);
});

test("D2 planner: every delta survives and the merged tool list is complete", () => {
  assertDurableGroup("D2", buildD2, ROLES[1], []);
  const projected = projectContextWithSystem(buildD2(), {
    hiddenToolNames: ROLES[1].hiddenToolNames,
    rolePrompt: ROLES[1].rolePrompt,
  });
  assert.equal(projected.length, 6, "planner hides nothing, so nothing is pruned");
});

test("D2 executor: section deltas survive, merged tools keep git_inspect", () => {
  assertDurableGroup("D2", buildD2, ROLES[2], []);
  const projected = projectContextWithSystem(buildD2(), {
    hiddenToolNames: ROLES[2].hiddenToolNames,
    rolePrompt: ROLES[2].rolePrompt,
  });
  assert.equal(projected.length, 6);
  assert.equal(projected[2].toolsAdded?.some((item) => toolNameOf(item) === "git_inspect"), true);
  assert.equal(
    projected[2].toolsAdded?.some((item) => toolNameOf(item) === "orchestrator_handoff"),
    false,
  );
});

// ---------------------------------------------------------------------------
// D3: stable content-only system message (no sections)
// ---------------------------------------------------------------------------

test("D3 inactive: strips owned tools and appends nothing to the content", () => {
  assertDurableGroup("D3", buildD3, ROLES[0], []);
  const projected = projectContextWithSystem(buildD3(), {
    hiddenToolNames: ROLES[0].hiddenToolNames,
    rolePrompt: ROLES[0].rolePrompt,
  });
  assert.equal(projected.length, 2);
  assert.equal(projected[0].content, "You are a coding agent.");
  assert.deepEqual(projected[0].toolsAdded, [tool("read"), tool("bash")]);
});

test("D3 planner: role prompt is appended to the content exactly once", () => {
  assertDurableGroup("D3", buildD3, ROLES[1], []);
  const projected = projectContextWithSystem(buildD3(), {
    hiddenToolNames: ROLES[1].hiddenToolNames,
    rolePrompt: ROLES[1].rolePrompt,
  });
  assert.equal(projected.length, 2);
  assert.equal(projected[0].content, "You are a coding agent.\n\nPLANNER ROLE PROMPT");
  assert.equal("sections" in projected[0], false);
});

test("D3 executor: content role prompt present, orchestrator_handoff stripped", () => {
  assertDurableGroup("D3", buildD3, ROLES[2], []);
  const projected = projectContextWithSystem(buildD3(), {
    hiddenToolNames: ROLES[2].hiddenToolNames,
    rolePrompt: ROLES[2].rolePrompt,
  });
  assert.equal(projected[0].content, "You are a coding agent.\n\nEXECUTOR ROLE PROMPT");
  assert.deepEqual(projected[0].toolsAdded, [
    tool("read"),
    tool("bash"),
    tool("git_inspect"),
  ]);
});
