import assert from "node:assert/strict";
import { test } from "node:test";

import {
  computeHiddenToolNames,
  findTailAnchor,
  isStillOwnedTool,
  projectContextWithSystem,
} from "../../src/runtime/tool-visibility.ts";
import type { ToolInfoLike } from "../../src/runtime/tool-visibility.ts";

const EXT_PATH = "/extensions/pi-orchestrator/index.ts";
const OWNED_TOOLS = ["orchestrator_handoff", "git_inspect", "todo_write", "ask_user_question"];

interface TestMessage {
  role: string;
  content?: unknown;
  sections?: Record<string, string | null>;
  toolsAdded?: unknown[];
  toolsRemoved?: unknown[];
  timestamp?: number;
}

function allTools(paths: Record<string, string | null> = {}): ToolInfoLike[] {
  return OWNED_TOOLS.map((name) => {
    const path = Object.prototype.hasOwnProperty.call(paths, name) ? paths[name] : EXT_PATH;
    return path === null ? { name } : { name, sourceInfo: { path } };
  });
}

// ---------------------------------------------------------------------------
// computeHiddenToolNames
// ---------------------------------------------------------------------------

test("inactive hides every owned tool that still belongs to this extension", () => {
  const hidden = computeHiddenToolNames({
    ownedTools: OWNED_TOOLS,
    allTools: allTools(),
    extensionSourcePath: EXT_PATH,
    role: null,
  });
  assert.deepEqual([...hidden].sort(), [...OWNED_TOOLS].sort());
});

test("a same-named tool overridden by a later extension is never hidden", () => {
  const hidden = computeHiddenToolNames({
    ownedTools: OWNED_TOOLS,
    allTools: allTools({ todo_write: "/other/extension/index.ts" }),
    extensionSourcePath: EXT_PATH,
    role: null,
  });
  assert.equal(hidden.has("todo_write"), false);
  assert.equal(hidden.has("git_inspect"), true);
  assert.equal(hidden.has("orchestrator_handoff"), true);
});

test("executor hides only orchestrator_handoff; planner hides only the task update tool", () => {
  const base = { ownedTools: OWNED_TOOLS, allTools: allTools(), extensionSourcePath: EXT_PATH };
  const executor = computeHiddenToolNames({ ...base, role: "executor" });
  assert.deepEqual([...executor], ["orchestrator_handoff"]);
  const planner = computeHiddenToolNames({ ...base, role: "planner" });
  assert.deepEqual([...planner], ["orchestrator_task_update"]);
});

test("overridden orchestrator_handoff is also exposed to the executor", () => {
  const hidden = computeHiddenToolNames({
    ownedTools: OWNED_TOOLS,
    allTools: allTools({ orchestrator_handoff: "/foreign/handoff.ts" }),
    extensionSourcePath: EXT_PATH,
    role: "executor",
  });
  assert.equal(hidden.size, 0);
});

// ---------------------------------------------------------------------------
// projectContextWithSystem
// ---------------------------------------------------------------------------

test("filters object-shaped tool declarations and prunes empty mid system shells", () => {
  const messages: TestMessage[] = [
    {
      role: "system",
      content: "base prompt",
      sections: { existing: "kept" },
      timestamp: 0,
      toolsAdded: [
        { name: "orchestrator_handoff", description: "handoff" },
        { name: "read", description: "read" },
      ],
      toolsRemoved: [{ name: "git_inspect" }, { name: "legacy" }],
    },
    { role: "user", content: "hello", timestamp: 1 },
    { role: "system", content: "", timestamp: 2, toolsAdded: [{ name: "git_inspect" }] },
    { role: "assistant", content: [], timestamp: 3 },
  ];
  const before = structuredClone(messages);
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: new Set(["orchestrator_handoff", "git_inspect"]),
    rolePrompt: "ROLE",
  });

  assert.equal(projected.length, 3, "empty mid-conversation system shell must be pruned");
  assert.deepEqual(projected.map((message) => message.role), ["system", "user", "assistant"]);

  const head = projected[0];
  assert.deepEqual(head.toolsAdded, [{ name: "read", description: "read" }]);
  assert.deepEqual(head.toolsRemoved, [{ name: "legacy" }]);
  assert.deepEqual(head.sections, { existing: "kept", orchestrator_role: "ROLE" });
  assert.equal(head.content, "base prompt");

  // Pure: input array and every input message are untouched.
  assert.deepEqual(messages, before);
});

test("writes the role section into sections while preserving other sections", () => {
  const messages: TestMessage[] = [
    { role: "system", content: "base", sections: { one: "1", two: null }, timestamp: 0 },
  ];
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: [],
    rolePrompt: "PLANNER SECTION",
  });
  assert.deepEqual(projected[0].sections, {
    one: "1",
    two: null,
    orchestrator_role: "PLANNER SECTION",
  });
  assert.equal(projected[0].content, "base");
});

test("appends the role section to string and block content when sections are absent", () => {
  const asString = projectContextWithSystem(
    [{ role: "system", content: "base", timestamp: 0 }],
    { hiddenToolNames: [], rolePrompt: "ROLE" },
  );
  assert.equal(asString[0].content, "base\n\nROLE");

  const asBlocks = projectContextWithSystem(
    [{ role: "system", content: [{ type: "text", text: "base" }], timestamp: 0 }],
    { hiddenToolNames: [], rolePrompt: "ROLE" },
  );
  assert.deepEqual(asBlocks[0].content, [
    { type: "text", text: "base" },
    { type: "text", text: "ROLE" },
  ]);
});

test("prepends a new system message when messages[0] is not a system message", () => {
  const messages: TestMessage[] = [{ role: "user", content: "go", timestamp: 0 }];
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: [],
    rolePrompt: "ROLE",
  });
  assert.deepEqual(projected.map((message) => message.role), ["system", "user"]);
  assert.equal(projected[0].content, "ROLE");
  assert.equal(projected[1], messages[0]);
});

test("never drops messages[0], even when it becomes an empty tool-declaration shell", () => {
  const messages: TestMessage[] = [
    { role: "system", content: "", timestamp: 0, toolsAdded: [{ name: "git_inspect" }] },
    { role: "system", content: "", timestamp: 1, toolsAdded: [{ name: "git_inspect" }] },
  ];
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: ["git_inspect"],
    rolePrompt: "",
  });
  assert.equal(projected.length, 1);
  assert.equal(projected[0].role, "system");
  assert.equal("toolsAdded" in projected[0], false);
});

test("tolerates plain string tool declarations and keeps unidentified entries", () => {
  const messages: TestMessage[] = [
    {
      role: "system",
      content: "base",
      timestamp: 0,
      toolsAdded: ["git_inspect", "read", 42],
      toolsRemoved: ["orchestrator_handoff"],
    },
  ];
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: ["git_inspect", "orchestrator_handoff"],
    rolePrompt: "",
  });
  assert.deepEqual(projected[0].toolsAdded, ["read", 42]);
  assert.equal("toolsRemoved" in projected[0], false);
});

test("filters tool declarations even when no role prompt is injected", () => {
  const messages: TestMessage[] = [
    {
      role: "system",
      content: "base",
      timestamp: 0,
      toolsAdded: [{ name: "orchestrator_handoff" }, { name: "read" }],
    },
  ];
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: ["orchestrator_handoff"],
    rolePrompt: "",
  });
  assert.deepEqual(projected[0].toolsAdded, [{ name: "read" }]);
  assert.equal("sections" in projected[0], false);
});

// ---------------------------------------------------------------------------
// P1-5 / P1-4 / P2-3 regressions
// ---------------------------------------------------------------------------

test("unknown extensionSourcePath never fail-opens our own tools", () => {
  // `orchestrator_handoff` got filtered by the CLI, so sourcePath is null and
  // every registered tool still points at our own extension path.
  const hidden = computeHiddenToolNames({
    ownedTools: OWNED_TOOLS,
    allTools: allTools(),
    extensionSourcePath: null,
    role: null,
  });
  assert.deepEqual([...hidden].sort(), [...OWNED_TOOLS].sort());
});

test("isStillOwnedTool attributes tools by sourceInfo.path", () => {
  const owned = new Set(OWNED_TOOLS);
  assert.equal(isStillOwnedTool("git_inspect", allTools(), owned, EXT_PATH), true);
  assert.equal(
    isStillOwnedTool("git_inspect", allTools({ git_inspect: "/foreign/tool.ts" }), owned, EXT_PATH),
    false,
  );
  // Unknown own path: fail closed, never treat the name as foreign.
  assert.equal(
    isStillOwnedTool("git_inspect", allTools({ git_inspect: "/foreign/tool.ts" }), owned, null),
    true,
  );
  assert.equal(isStillOwnedTool("bash", allTools(), owned, EXT_PATH), false);
});

test("a section-deletion mid system message is never pruned as an empty shell", () => {
  const messages: TestMessage[] = [
    { role: "system", content: "base", timestamp: 0 },
    { role: "user", content: "hello", timestamp: 1 },
    { role: "system", content: "", sections: { foo: null }, timestamp: 2 },
  ];
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: [],
    rolePrompt: "",
  });
  assert.equal(projected.length, 3, "sections: { foo: null } is a real section deletion");
  assert.deepEqual(projected[2].sections, { foo: null });
});

test("mid system shells are pruned only when our tool filter changed them", () => {
  const messages: TestMessage[] = [
    { role: "system", content: "base", timestamp: 0 },
    { role: "user", content: "hello", timestamp: 1 },
    { role: "system", content: "", timestamp: 2 },
    { role: "system", content: "", timestamp: 3, toolsAdded: [{ name: "git_inspect" }] },
  ];
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: ["git_inspect"],
    rolePrompt: "",
  });
  assert.equal(projected.length, 3, "only the tool-declaration shell we emptied is dropped");
  assert.equal(projected[2].timestamp, 2, "the untouched empty message must survive");
});

// ---------------------------------------------------------------------------
// WP-08: tail-state anchoring
// ---------------------------------------------------------------------------

test("tailState is appended to the last text-bearing user message, in place", () => {
  const messages: TestMessage[] = [
    { role: "system", content: "base", timestamp: 0 },
    { role: "user", content: "first", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 },
    { role: "user", content: [{ type: "text", text: "second" }], timestamp: 3 },
    { role: "assistant", content: [], timestamp: 4 },
  ];
  const before = structuredClone(messages);
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: [],
    rolePrompt: "",
    tailState: "STATE",
  });

  assert.equal(projected.length, messages.length, "no message may be added or removed");
  assert.deepEqual(projected[0], messages[0], "non-anchor messages stay deep-equal");
  assert.deepEqual(projected[1], messages[1]);
  assert.deepEqual(projected[2], messages[2]);
  assert.deepEqual(projected[4], messages[4]);

  // Anchor: the LAST user message carrying text, replaced at its position,
  // gaining exactly one trailing text block.
  const content = projected[3].content as unknown[];
  assert.equal(content.length, 2);
  assert.deepEqual(content, [
    { type: "text", text: "second" },
    { type: "text", text: "\n\nSTATE" },
  ]);
  assert.equal(projected[1].content, "first", "earlier user messages stay untouched");
  assert.deepEqual(messages, before, "input must not be mutated");
});

test("tailState appends to string user content, preserving the string shape", () => {
  const messages: TestMessage[] = [{ role: "user", content: "do the task", timestamp: 0 }];
  const before = structuredClone(messages);
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: [],
    rolePrompt: "",
    tailState: "STATE",
  });
  assert.equal(projected.length, 1);
  assert.equal(projected[0].content, "do the task\n\nSTATE");
  assert.deepEqual(messages, before);
});

test("tailState anchor skips user messages whose content carries no text", () => {
  const messages: TestMessage[] = [
    { role: "user", content: "text-bearing", timestamp: 0 },
    { role: "assistant", content: [], timestamp: 1 },
    { role: "user", content: [{ type: "image", source: {} }], timestamp: 2 },
    { role: "user", content: "", timestamp: 3 },
  ];
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: [],
    rolePrompt: "",
    tailState: "STATE",
  });
  assert.equal(projected.length, 4);
  assert.equal(projected[0].content, "text-bearing\n\nSTATE");
  assert.deepEqual(projected[3].content, "", "textless user messages stay untouched");
});

test("tailState falls back to the first message after messages[0] without a user message", () => {
  const messages: TestMessage[] = [
    { role: "system", content: "head", timestamp: 0 },
    { role: "assistant", content: [{ type: "text", text: "only assistant" }], timestamp: 1 },
  ];
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: [],
    rolePrompt: "",
    tailState: "STATE",
  });
  assert.equal(projected.length, 2, "no message may be added or removed");
  assert.deepEqual(projected[1].content, [
    { type: "text", text: "only assistant" },
    { type: "text", text: "\n\nSTATE" },
  ]);
});

test("tailState fallback onto a filter-emptied system delta keeps the message alive", () => {
  const messages: TestMessage[] = [
    { role: "system", content: "head", timestamp: 0 },
    {
      role: "system",
      content: "",
      timestamp: 1,
      toolsAdded: [{ name: "orchestrator_handoff" }],
    },
  ];
  const projected = projectContextWithSystem(messages, {
    hiddenToolNames: ["orchestrator_handoff"],
    rolePrompt: "",
    tailState: "STATE",
  });
  assert.equal(projected.length, 2, "the appended tail text stops the shell prune");
  assert.equal(projected[1].content, "STATE");
  assert.equal("toolsAdded" in projected[1], false);
});

test("empty or missing tailState appends nothing", () => {
  const messages: TestMessage[] = [
    { role: "system", content: "head", timestamp: 0 },
    { role: "user", content: "go", timestamp: 1 },
  ];
  const before = structuredClone(messages);
  const empty = projectContextWithSystem(messages, {
    hiddenToolNames: [],
    rolePrompt: "",
    tailState: "",
  });
  const missing = projectContextWithSystem(messages, { hiddenToolNames: [], rolePrompt: "" });
  assert.equal(empty.length, 2);
  assert.equal(missing.length, 2);
  assert.equal(empty[1].content, "go");
  assert.equal(missing[1].content, "go");
  assert.deepEqual(messages, before);
});

test("an empty message list stays empty even with a tail state", () => {
  const projected = projectContextWithSystem([], {
    hiddenToolNames: [],
    rolePrompt: "",
    tailState: "STATE",
  });
  assert.deepEqual(projected, []);
});

test("rolePrompt yields a byte-identical messages[0] across repeated calls", () => {
  const plain = (): TestMessage[] => [{ role: "system", content: "base", timestamp: 0 }];
  const sections = (): TestMessage[] => [
    { role: "system", content: "base", sections: { a: "1" }, timestamp: 0 },
  ];
  const foreignHead = (): TestMessage[] => [{ role: "user", content: "go", timestamp: 0 }];

  const first = projectContextWithSystem(plain(), { hiddenToolNames: [], rolePrompt: "ROLE" });
  const second = projectContextWithSystem(plain(), { hiddenToolNames: [], rolePrompt: "ROLE" });
  assert.equal(JSON.stringify(first[0]), JSON.stringify(second[0]));

  const firstS = projectContextWithSystem(sections(), { hiddenToolNames: [], rolePrompt: "ROLE" });
  const secondS = projectContextWithSystem(sections(), { hiddenToolNames: [], rolePrompt: "ROLE" });
  assert.equal(JSON.stringify(firstS[0]), JSON.stringify(secondS[0]));

  const firstH = projectContextWithSystem(foreignHead(), {
    hiddenToolNames: [],
    rolePrompt: "ROLE",
  });
  const secondH = projectContextWithSystem(foreignHead(), {
    hiddenToolNames: [],
    rolePrompt: "ROLE",
  });
  assert.equal(JSON.stringify(firstH[0]), JSON.stringify(secondH[0]));
  assert.equal(firstH[0].content, "ROLE", "injected head carries only the role prompt");
});

test("planner hidden tool set contains orchestrator_task_update", () => {
  const hidden = computeHiddenToolNames({
    ownedTools: ["orchestrator_task_update", "orchestrator_handoff", "git_inspect"],
    allTools: [
      { name: "orchestrator_task_update", sourceInfo: { path: EXT_PATH } },
      { name: "orchestrator_handoff", sourceInfo: { path: EXT_PATH } },
      { name: "git_inspect", sourceInfo: { path: EXT_PATH } },
    ],
    extensionSourcePath: EXT_PATH,
    role: "planner",
  });
  assert.equal(hidden.has("orchestrator_task_update"), true);
  assert.equal(hidden.has("orchestrator_handoff"), false);
  assert.equal(hidden.has("git_inspect"), false);
});

test("planner does not hide a same-named orchestrator_task_update owned by another extension (S-4)", () => {
  const foreignPath = "/extensions/some-other-bundle/index.ts";
  const hidden = computeHiddenToolNames({
    ownedTools: ["orchestrator_task_update", "orchestrator_handoff", "git_inspect"],
    allTools: [
      { name: "orchestrator_task_update", sourceInfo: { path: foreignPath } },
      { name: "orchestrator_handoff", sourceInfo: { path: EXT_PATH } },
      { name: "git_inspect", sourceInfo: { path: EXT_PATH } },
    ],
    extensionSourcePath: EXT_PATH,
    role: "planner",
  });
  assert.equal(
    hidden.has("orchestrator_task_update"),
    false,
    "a foreign override is never hidden (ADR-0004 / P1-5)",
  );
  // Our own still-owned tools keep the planner set at exactly task_update.
  assert.deepEqual([...hidden], []);
});

test("findTailAnchor: last text-bearing user message, else index 1, else -1", () => {
  assert.equal(findTailAnchor([]), -1);
  assert.equal(findTailAnchor([{ role: "system", content: "" }]), -1);
  assert.equal(
    findTailAnchor([
      { role: "user", content: "a" },
      { role: "assistant", content: [] },
      { role: "user", content: [{ type: "text", text: "b" }] },
    ]),
    2,
  );
  assert.equal(
    findTailAnchor([
      { role: "user", content: [{ type: "image", source: {} }] },
      { role: "system", content: "head" },
      { role: "assistant", content: "x" },
    ]),
    1,
    "no qualifying user message: fall back to the first message after messages[0]",
  );
});
