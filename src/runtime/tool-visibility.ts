/**
 * `context_with_system` projection: request-level tool visibility (ADR-0004).
 *
 * The extension never calls `pi.setActiveTools()`. Instead, hidden tool names
 * are stripped from `toolsAdded` / `toolsRemoved` on a per-request basis, and
 * the active role section is injected into the leading system message. The
 * input is Pi's `structuredClone(messages)`, and every helper here is pure:
 * no input object is mutated, no transcript is written, no module-level
 * mutable state exists.
 *
 * Verified against `@earendil-works/pi-coding-agent@1.5.2`:
 *   - `pi-ai/dist/types.d.ts:360-376`: `SystemMessage.toolsAdded?: Tool[]`
 *     and `toolsRemoved?: ToolReference[]`, `sections?: Record<string, string | null>`.
 *   - `pi-ai/dist/utils/transcript.js:41-52, 126-142`: both arrays hold
 *     objects carrying a `.name` field (`{name, description, parameters, ...}`
 *     for additions, `{name}` for removals). Plain `string[]` items are also
 *     tolerated defensively below.
 *   - `pi-agent-core/dist/agent-loop.js:224-259`: empty tool fields are
 *     omitted from system messages; a tool-change message has `content: ""`.
 */

import type { OrchestratorRole } from "../core/types.ts";

// ---------------------------------------------------------------------------
// Public contracts
// ---------------------------------------------------------------------------

/** Minimal `pi.getAllTools()` entry: name + ownership path. */
export interface ToolInfoLike {
  readonly name: string;
  readonly sourceInfo?: { readonly path?: string | unknown } | null;
}

export interface ComputeHiddenToolNamesParams {
  /** Tool names registered by this extension instance (closure state). */
  readonly ownedTools: ReadonlySet<string> | readonly string[];
  /** `pi.getAllTools()` result, carrying `sourceInfo.path`. */
  readonly allTools: readonly ToolInfoLike[];
  /** This extension's own `SourceInfo.path`, or `null` when unknown. */
  readonly extensionSourcePath: string | null;
  /** Orchestration role; `null` means inactive. */
  readonly role: OrchestratorRole | null;
}

export interface ProjectContextOptions {
  /** Names stripped from every system message's tool declaration arrays. */
  readonly hiddenToolNames: ReadonlySet<string> | readonly string[];
  /**
   * Role prompt to inject into the leading system message. Pass `""` while
   * inactive (`renderRoleSystemSection()` already returns `""` then).
   */
  readonly rolePrompt: string;
}

/** Any Pi message (structurally compatible with `pi-ai` `AgentMessage`). */
export interface RoleBearingMessage {
  readonly role: string;
}

const ROLE_SECTION_KEY = "orchestrator_role";
const HAND_OFF_TOOL = "orchestrator_handoff";
const TOOL_FIELDS = ["toolsAdded", "toolsRemoved"] as const;

// ---------------------------------------------------------------------------
// Low-level, total readers (hostile / partial message shapes never throw)
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function read(record: Record<string, unknown>, key: string): unknown {
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

/** Real Pi declarations are objects with `.name`; accept plain strings too. */
function toolNameOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  const record = asRecord(value);
  if (record === null) return null;
  const name = read(record, "name");
  return typeof name === "string" ? name : null;
}

function toNameSet(names: ReadonlySet<string> | readonly string[]): Set<string> {
  return names instanceof Set ? new Set<string>(names) : new Set<string>(names);
}

function isSystemMessage(message: unknown): boolean {
  const record = asRecord(message);
  return record !== null && read(record, "role") === "system";
}

function isEmptyContent(value: unknown): boolean {
  if (typeof value === "string") return value.length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return value === undefined || value === null;
}

function hasNonEmptySections(value: unknown): boolean {
  const sections = asRecord(value);
  // P2-3: `{ foo: null }` is a deliberate section deletion, not an empty
  // shell. Any declared key means the message still carries information.
  return sections !== null && Object.keys(sections).length > 0;
}

function hasToolField(record: Record<string, unknown>, key: string): boolean {
  const value = read(record, key);
  if (value === undefined || value === null) return false;
  return !Array.isArray(value) || value.length > 0;
}

function appendToContent(content: unknown, prompt: string): unknown {
  if (typeof content === "string") {
    return content === "" ? prompt : `${content}\n\n${prompt}`;
  }
  if (Array.isArray(content)) {
    return [...content, { type: "text", text: prompt }];
  }
  return prompt;
}

// ---------------------------------------------------------------------------
// Hidden-name computation
// ---------------------------------------------------------------------------

/**
 * Resolve the tool names that must be invisible in outbound requests.
 *
 * A same-named tool whose `sourceInfo.path` exists and differs from this
 * extension's path was registered later by another extension: it is never
 * hidden (P1-5 / ADR-0004). Planner sees everything; Executor only loses
 * `orchestrator_handoff`; inactive loses every still-owned tool.
 */
export function computeHiddenToolNames(params: ComputeHiddenToolNamesParams): Set<string> {
  if (params.role === "planner") return new Set<string>();

  const pathByName = new Map<string, string | null>();
  for (const tool of params.allTools) {
    if (typeof tool?.name !== "string") continue;
    const path = tool.sourceInfo?.path;
    pathByName.set(tool.name, typeof path === "string" ? path : null);
  }

  const hidden = new Set<string>();
  for (const name of toNameSet(params.ownedTools)) {
    if (params.role === "executor" && name !== HAND_OFF_TOOL) continue;
    const registeredPath = pathByName.get(name);
    // P1-5: only a DIFFERENT, known extension path proves this name no longer
    // belongs to us. An unknown (`null`) source path must never fail open and
    // leak our own tools into an inactive session.
    if (
      params.extensionSourcePath !== null &&
      registeredPath !== undefined &&
      registeredPath !== null &&
      registeredPath !== params.extensionSourcePath
    ) {
      continue;
    }
    hidden.add(name);
  }
  return hidden;
}

/**
 * P1-4: whether `toolName` is still owned by this extension instance. Used by
 * `tool_call` to avoid blocking a foreign tool that merely shares a name.
 * Unknown ownership paths stay attributed to us (fail closed, never leak).
 */
export function isStillOwnedTool(
  toolName: string,
  allTools: readonly ToolInfoLike[],
  ownedTools: ReadonlySet<string>,
  extensionSourcePath: string | null,
): boolean {
  if (!ownedTools.has(toolName)) return false;
  const match = allTools.find((tool) => tool?.name === toolName);
  if (match === undefined) return true;
  const path = match.sourceInfo?.path;
  if (typeof path !== "string" || extensionSourcePath === null) return true;
  return path === extensionSourcePath;
}

/**
 * Filter one system message's tool declaration arrays, returning the fields
 * that should be written onto the projected copy. Empty arrays are dropped
 * so no `toolsAdded: []` / `toolsRemoved: []` shell survives.
 */
function filterToolFields(
  record: Record<string, unknown>,
  hidden: ReadonlySet<string>,
): { readonly fields: Record<string, unknown>; readonly changed: boolean } {
  const fields: Record<string, unknown> = {};
  let changed = false;
  for (const key of TOOL_FIELDS) {
    const value = read(record, key);
    if (!Array.isArray(value)) continue;
    changed = true;
    const kept: unknown[] = [];
    for (const item of value) {
      const name = toolNameOf(item);
      if (name !== null && hidden.has(name)) continue;
      kept.push(item);
    }
    if (kept.length > 0) fields[key] = kept;
  }
  return { fields, changed };
}

// ---------------------------------------------------------------------------
// Request projection
// ---------------------------------------------------------------------------

/**
 * Project `context_with_system.messages` for one outbound LLM request.
 *
 * - always keeps `messages[0]` (the `runner.js:1052` invariant);
 * - filters hidden names from `toolsAdded` / `toolsRemoved` on ALL system
 *   messages and drops emptied arrays;
 * - injects `sections["orchestrator_role"]` (or appends to `content`, or
 *   prepends a fresh system message) only when `rolePrompt !== ""`;
 * - prunes `index > 0` system messages that became empty shells after the
 *   tool filter (never prunes `messages[0]`).
 *
 * Pure: the input array and every input message are left untouched.
 */
export function projectContextWithSystem<TMessage extends RoleBearingMessage>(
  messages: readonly TMessage[],
  options: ProjectContextOptions,
): TMessage[] {
  const hidden = toNameSet(options.hiddenToolNames);
  const rolePrompt = options.rolePrompt;
  const injected = rolePrompt !== "" && messages.length > 0 && !isSystemMessage(messages[0]);
  const result: TMessage[] = injected
    ? [{ role: "system", content: rolePrompt, timestamp: 0 } as unknown as TMessage]
    : [];

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isSystemMessage(message)) {
      result.push(message);
      continue;
    }

    const record = asRecord(message);
    if (record === null) {
      result.push(message);
      continue;
    }

    const projected: Record<string, unknown> = { ...record };
    const filtered = filterToolFields(record, hidden);
    for (const key of TOOL_FIELDS) delete projected[key];
    if (filtered.changed) Object.assign(projected, filtered.fields);

    if (index === 0 && rolePrompt !== "") {
      const sections = asRecord(read(projected, "sections"));
      if (sections !== null) {
        projected.sections = { ...sections, [ROLE_SECTION_KEY]: rolePrompt };
      } else {
        projected.content = appendToContent(read(projected, "content"), rolePrompt);
      }
    }

    // P2-3: only prune a shell our OWN tool filter just emptied. A message
    // that arrived empty (or carries a section-deletion marker) is authoritative.
    if (index > 0 && filtered.changed) {
      const emptyShell =
        isEmptyContent(read(projected, "content")) &&
        !hasNonEmptySections(read(projected, "sections")) &&
        !hasToolField(projected, "toolsAdded") &&
        !hasToolField(projected, "toolsRemoved");
      if (emptyShell) continue;
    }

    result.push(projected as unknown as TMessage);
  }

  return result;
}
