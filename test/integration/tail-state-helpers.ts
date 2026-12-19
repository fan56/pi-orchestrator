/**
 * Shared helpers for tail-state tests (design §4.3 / §5, sync-dsh-1.8.1).
 *
 * WP-19 created this file with `withToolsAdded` only; WP-13a appends
 * `rolePromptOf(harness)` and `tailStateOf(harness)` later.
 */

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
