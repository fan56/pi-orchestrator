import assert from "node:assert/strict";
import { test } from "node:test";

import {
  computeHiddenToolNames,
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

test("executor hides only orchestrator_handoff; planner hides nothing", () => {
  const base = { ownedTools: OWNED_TOOLS, allTools: allTools(), extensionSourcePath: EXT_PATH };
  const executor = computeHiddenToolNames({ ...base, role: "executor" });
  assert.deepEqual([...executor], ["orchestrator_handoff"]);
  const planner = computeHiddenToolNames({ ...base, role: "planner" });
  assert.equal(planner.size, 0);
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
