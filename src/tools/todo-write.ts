/**
 * `todo_write` built-in tool (WP-10).
 *
 * Pure session-state tool: it never touches the disk. The normalized list is
 * handed to the session runtime so the Dock (`Tasks X/Y`) and the open
 * Executor Phase Card stay in sync without any module-level mutable state.
 *
 * All model-facing / TUI-facing copy is English (Batch 1 rule).
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { OrchestratorState } from "../core/types.ts";

/** Narrow runtime view: the role invariant check and the single write-back hook. */
export interface TodoWriteRuntime {
  readonly getState: () => Pick<OrchestratorState, "role">;
  readonly recordTodoWrite: (todos: unknown) => void;
}

export type TodoStatus = "pending" | "in_progress" | "completed";

/** Canonical todo item. `id` is always a non-empty string after normalization. */
export interface NormalizedTodo {
  readonly id: string;
  readonly content: string;
  readonly status: TodoStatus;
}

/** Structured tool result carried in `details` for the fold and the renderer. */
export interface TodoWriteDetails {
  readonly todos: readonly NormalizedTodo[];
}

const MAX_TODOS = 100;
const MAX_CONTENT_CHARS = 500;
const LEGAL_STATUSES: readonly TodoStatus[] = ["pending", "in_progress", "completed"];

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Trim, bound and give every item a stable id (index-based when omitted). */
function normalizeTodos(raw: readonly unknown[]): NormalizedTodo[] {
  return raw.slice(0, MAX_TODOS).map((entry, index) => {
    const record = asRecord(entry) ?? {};
    const contentRaw = typeof record["content"] === "string" ? record["content"] : "";
    const content = contentRaw.trim().slice(0, MAX_CONTENT_CHARS);
    const statusRaw = record["status"];
    const status: TodoStatus = LEGAL_STATUSES.includes(statusRaw as TodoStatus)
      ? (statusRaw as TodoStatus)
      : "pending";
    const idRaw = typeof record["id"] === "string" ? record["id"].trim() : "";
    return { id: idRaw !== "" ? idRaw : String(index + 1), content, status };
  });
}

/** Concise English statistics line, with optional guardrail hints. */
function statsText(
  todos: readonly NormalizedTodo[],
  truncated: boolean,
  clipped: boolean,
): string {
  const counts: Record<TodoStatus, number> = {
    pending: 0,
    in_progress: 0,
    completed: 0,
  };
  for (const todo of todos) counts[todo.status] += 1;

  const parts: string[] = [];
  if (counts.in_progress > 0) parts.push(`${counts.in_progress} in progress`);
  if (counts.completed > 0) parts.push(`${counts.completed} completed`);
  if (counts.pending > 0) parts.push(`${counts.pending} pending`);
  const breakdown = parts.length > 0 ? ` (${parts.join(", ")})` : "";

  const active = todos.find((todo) => todo.status === "in_progress");
  const activeText = active !== undefined ? ` Active: ${active.content}.` : "";
  const multipleHint =
    counts.in_progress > 1 ? " Keep at most one item in progress." : "";
  const capHint = truncated ? ` Capped at ${MAX_TODOS} items.` : "";
  const clipHint = clipped ? ` Content limited to ${MAX_CONTENT_CHARS} chars.` : "";

  return `Todo list updated: ${todos.length} item${todos.length === 1 ? "" : "s"}${breakdown}.${activeText}${multipleHint}${capHint}${clipHint}`;
}

/**
 * Build the `todo_write` tool definition.
 *
 * The TypeBox schema is created inside the factory so the module keeps zero
 * mutable module-level state (jiti may reuse the module cache across sessions).
 */
export function createTodoWriteTool(runtime: TodoWriteRuntime) {
  const parameters = Type.Object({
    todos: Type.Array(
      Type.Object({
        id: Type.Optional(Type.String()),
        content: Type.String(),
        status: Type.Union([
          Type.Literal("pending"),
          Type.Literal("in_progress"),
          Type.Literal("completed"),
        ]),
      }),
    ),
  });

  return defineTool<typeof parameters, TodoWriteDetails>({
    name: "todo_write",
    label: "Todo Write",
    description:
      "Replace the orchestration todo list for the current phase. Keep at most one item in progress.",
    exposure: "model-only",
    executionMode: "sequential",
    parameters,
    async execute(_toolCallId, params) {
      if (runtime.getState().role === null) {
        return {
          content: [{
            type: "text" as const,
            text: "todo_write is only available while Orchestration is active.",
          }],
          details: { todos: [] },
          isError: true,
        };
      }

      const raw = Array.isArray(params.todos) ? params.todos : [];
      const truncated = raw.length > MAX_TODOS;
      const clipped = raw.some(
        (entry) => typeof asRecord(entry)?.["content"] === "string" &&
          (asRecord(entry)?.["content"] as string).trim().length > MAX_CONTENT_CHARS,
      );
      const todos = normalizeTodos(raw);
      runtime.recordTodoWrite(todos);
      return {
        content: [{ type: "text" as const, text: statsText(todos, truncated, clipped) }],
        details: { todos },
      };
    },
  });
}
