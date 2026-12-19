/**
 * Shared helpers for tail-state tests (design §4.3 / §5, sync-dsh-1.8.1).
 *
 * `withToolsAdded` builds real-shape tool declarations (WP-19); `rolePromptOf`
 * / `tailStateOf` observe a live harness's projected request exactly as a real
 * provider would see it (WP-13a).
 */

import type { MockPiHarness } from "./harness.ts";

/** Minimal real-shape pi-ai `Tool` declaration. */
interface DeclaredTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: { readonly type: "object"; readonly properties: Record<string, never> };
}

/** Any message shape with a role (AgentMessage or converted pi-ai Message). */
interface RoleBearing {
  readonly role: string;
}

function declareTool(name: string): DeclaredTool {
  return {
    name,
    description: `Test declaration of the ${name} tool.`,
    parameters: { type: "object", properties: {} },
  };
}

/**
 * Return a copy of `messages` whose leading system message declares exactly
 * `names` under `toolsAdded`, mirroring the real host shape: a system message
 * that grows a `toolsAdded` array of pi-ai `Tool` objects (`name`,
 * `description`, JSON-Schema `parameters`).
 *
 * When `messages[0]` is not a system message, a fresh leading system message
 * carrying only the declarations is prepended. Existing `toolsAdded` entries
 * are preserved ahead of the new ones; the input array is never mutated.
 */
export function withToolsAdded<T extends RoleBearing>(
  messages: readonly T[],
  names: readonly string[],
): T[] {
  const toolsAdded = names.map(declareTool);
  const head = messages[0];
  if (head !== undefined && head.role === "system") {
    const existing = (head as { toolsAdded?: readonly DeclaredTool[] }).toolsAdded ?? [];
    const merged = { ...head, toolsAdded: [...existing, ...toolsAdded] };
    return [merged as unknown as T, ...messages.slice(1)];
  }
  const head2: Record<string, unknown> = {
    role: "system",
    content: "",
    toolsAdded,
    timestamp: 0,
  };
  return [head2 as unknown as T, ...(head === undefined ? [] : messages)];
}

/** Probe context every observer helper sends through the live projection. */
const PROBE_MESSAGES = [
  { role: "system", content: "base", sections: {}, timestamp: 0 },
  { role: "user", content: "probe", timestamp: 1 },
];

/**
 * The static `orchestrator_role` section the projected request carries.
 * Since WP-13a this is the byte-invariant static prompt; `""` while inactive.
 */
export async function rolePromptOf(harness: MockPiHarness): Promise<string> {
  const messages = await harness.emitContextWithSystem(PROBE_MESSAGES.map((m) => ({ ...m })));
  const sections = (messages[0] as { sections?: Record<string, unknown> } | undefined)?.sections;
  const value = sections?.orchestrator_role;
  return typeof value === "string" ? value : "";
}

/** Text of every text block of the projected request, last message first. */
function textBlocksFromEnd(messages: readonly unknown[]): string[] {
  const blocks: string[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { content?: unknown } | undefined;
    const content = message?.content;
    if (typeof content === "string") {
      blocks.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content as { type?: unknown; text?: unknown }[]) {
      if (block?.type === "text" && typeof block.text === "string") blocks.push(block.text);
    }
  }
  return blocks;
}

/**
 * The tail `<orchestrator-state>` notice carried by the projected request's
 * anchor message (the last text-bearing user message); `""` when no tail is
 * attached (inactive session or no anchor).
 */
export async function tailStateOf(harness: MockPiHarness): Promise<string> {
  const messages = await harness.emitContextWithSystem(PROBE_MESSAGES.map((m) => ({ ...m })));
  for (const text of textBlocksFromEnd(messages)) {
    if (text.includes("<orchestrator-state")) return text;
  }
  return "";
}
