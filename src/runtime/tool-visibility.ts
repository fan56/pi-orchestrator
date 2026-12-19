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
  /**
   * Phase-stable tail state appended to the anchor message (design §4.3 H1):
   * the LAST `role: "user"` message whose content carries text, else the
   * first message after `messages[0]`. Block content gains a trailing
   * `{ type: "text", text: "\n\n" + tailState }` block; string content stays
   * a string and gains `"\n\n" + tailState` at its end (the host sends string
   * user content as one text block either way). Nothing is added to or
   * removed from the message list, so the provider prefix cache survives.
   * Pass `""` (or omit) while there is nothing to report.
   */
  readonly tailState?: string;
}

/** Any Pi message (structurally compatible with `pi-ai` `AgentMessage`). */
export interface RoleBearingMessage {
  readonly role: string;
}

const ROLE_SECTION_KEY = "orchestrator_role";
const HAND_OFF_TOOL = "orchestrator_handoff";
const TASK_UPDATE_TOOL = "orchestrator_task_update";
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
// Tail-state anchoring (design sync-dsh-1.8.1 §4.3)
// ---------------------------------------------------------------------------

/** Whether `content` carries any text (non-empty string, or a text block). */
function hasTextContent(content: unknown): boolean {
  if (typeof content === "string") return content.length > 0;
  if (Array.isArray(content)) {
    return content.some((block) => asRecord(block)?.type === "text");
  }
  return false;
}

/**
 * Index of the message that carries the tail state: the LAST
 * `role === "user"` message whose content contains text, else — when no such
 * user message exists — the first message after `messages[0]`. Returns -1
 * when nothing can carry the tail (empty input, or nothing after
 * `messages[0]`).
 *
 * Exported ONLY so tests can pin the anchor rule.
 */
export function findTailAnchor(messages: readonly unknown[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const record = asRecord(messages[index]);
    if (record === null || read(record, "role") !== "user") continue;
    if (hasTextContent(read(record, "content"))) return index;
  }
  return messages.length > 1 ? 1 : -1;
}

/**
 * Copy of `content` with the tail state at its end, mirroring the host's
 * user-content contract: block content gains a trailing
 * `{ type: "text", text: "\n\n" + tailState }` block (the caller's copy is
 * never mutated); string content stays a string and gains the same text, so
 * the original string and the appended tail render identically on the wire
 * in both shapes.
 */
function appendTailToContent(content: unknown, tail: string): unknown {
  const text = `\n\n${tail}`;
  if (typeof content === "string") {
    return content === "" ? tail : `${content}${text}`;
  }
  if (Array.isArray(content)) {
    return [...content, { type: "text", text }];
  }
  return tail;
}

/** Copy of a message record with the tail state appended to its content. */
function applyTailState(record: Record<string, unknown>, tail: string): Record<string, unknown> {
  return { ...record, content: appendTailToContent(read(record, "content"), tail) };
}

// ---------------------------------------------------------------------------
// Hidden-name computation
// ---------------------------------------------------------------------------

/**
 * Resolve the tool names that must be invisible in outbound requests.
 *
 * A same-named tool whose `sourceInfo.path` exists and differs from this
 * extension's path was registered later by another extension: it is never
 * hidden (P1-5 / ADR-0004). Planner loses only `orchestrator_task_update`
 * (the task ledger is executor-only on the wire, design §4.3); Executor only
 * loses `orchestrator_handoff`; inactive loses every still-owned tool.
 */
export function computeHiddenToolNames(params: ComputeHiddenToolNamesParams): Set<string> {
  const pathByName = new Map<string, string | null>();
  for (const tool of params.allTools) {
    if (typeof tool?.name !== "string") continue;
    const path = tool.sourceInfo?.path;
    pathByName.set(tool.name, typeof path === "string" ? path : null);
  }

  // Planner loses only `orchestrator_task_update` (the task ledger is
  // executor-only on the wire, design §4.3); Executor only loses
  // `orchestrator_handoff`; inactive loses every still-owned tool.
  const candidates: readonly string[] =
    params.role === "planner" ? [TASK_UPDATE_TOOL] : [...toNameSet(params.ownedTools)];

  const hidden = new Set<string>();
  for (const name of candidates) {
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
 * The ONLY writer of role-related fields on the projected `messages[0]`
 * (head system message): stores the active role section under
 * `sections["orchestrator_role"]` when the host carries sections, else
 * appends the prompt to the content. Every head write goes through here so
 * repeated calls with the same `rolePrompt` produce a byte-identical head.
 */
function writeSystemSection(record: Record<string, unknown>, rolePrompt: string): void {
  if (rolePrompt === "") return;
  const sections = asRecord(read(record, "sections"));
  if (sections !== null) {
    record.sections = { ...sections, [ROLE_SECTION_KEY]: rolePrompt };
  } else {
    record.content = appendToContent(read(record, "content"), rolePrompt);
  }
}

/** Fresh head system message carrying only the role section. */
function makeSystemHead(rolePrompt: string): Record<string, unknown> {
  const head: Record<string, unknown> = { role: "system" };
  writeSystemSection(head, rolePrompt);
  head.timestamp = 0;
  return head;
}

/**
 * Project `context_with_system.messages` for one outbound LLM request.
 *
 * - always keeps `messages[0]` (the `runner.js:1052` invariant);
 * - filters hidden names from `toolsAdded` / `toolsRemoved` on ALL system
 *   messages and drops emptied arrays;
 * - injects `sections["orchestrator_role"]` (or appends to `content`, or
 *   prepends a fresh system message) only when `rolePrompt !== ""`;
 * - appends a non-empty `tailState` to the message found by
 *   `findTailAnchor` (last text-bearing user message, else the first message
 *   after `messages[0]`), in place — no message is added or removed, so the
 *   provider prefix cache is preserved (design §4.3 H1 / M9);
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
  const tail =
    typeof options.tailState === "string" && options.tailState !== "" ? options.tailState : null;
  const tailIndex = tail === null ? -1 : findTailAnchor(messages);
  const injected = rolePrompt !== "" && messages.length > 0 && !isSystemMessage(messages[0]);
  const result: TMessage[] = injected ? [makeSystemHead(rolePrompt) as unknown as TMessage] : [];

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isSystemMessage(message)) {
      const record = asRecord(message);
      if (index === tailIndex && tail !== null && record !== null) {
        result.push(applyTailState(record, tail) as unknown as TMessage);
      } else {
        result.push(message);
      }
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

    if (index === 0) writeSystemSection(projected, rolePrompt);
    if (index === tailIndex && tail !== null) {
      projected.content = appendTailToContent(read(projected, "content"), tail);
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
