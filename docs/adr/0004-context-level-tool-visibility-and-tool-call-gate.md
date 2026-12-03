# 0004 — Context-level tool visibility and tool-call gate

Status: accepted

To expose orchestration tools (`orchestrator_handoff`, `git_inspect`, and self-registered `todo_write` / `ask_user_question`) only while orchestration is active—and to hide `orchestrator_handoff` during the Executor phase—we combine three public extension mechanisms: registering those tools with `exposure: "model-only"` (without `promptSnippet`/`promptGuidelines`), projecting tool declarations out of outbound requests in `context_with_system`, and enforcing a hard `tool_call` gate keyed on the turn-locked `stepRole`.

In `context_with_system`, we verify tool ownership via `sourceInfo.path` before hiding any self-registered tool so a same-named tool overridden by a later extension is never hidden; we strip hidden tool names from `toolsAdded`/`toolsRemoved` on all `system` messages while always preserving `messages[0]`; and we prune any mid-conversation `system` message (`index > 0`) that becomes an empty shell (`content` empty, no `sections`, no `toolsAdded`, no `toolsRemoved`) after filtering. In `tool_call` (plus an invariant check in `execute()`), we block inactive calls to owned tools, block Executor calls to `orchestrator_handoff`, and enforce the Planner allowlist using `stepRole` across both direct and nested (`parentToolCallId`) tool calls.

## Considered Options

1. Repeatedly call `pi.setActiveTools()` on activation, handoff, and deactivation — rejected: mutating active tools appends `toolsAdded`/`toolsRemoved` system entries into the persisted transcript, busts the prompt cache, and corrupts tool restoration during `/resume` (`_restoreToolsFromTranscript()`).
2. Rely solely on `ToolDefinition.prepareLoadout` (`hiddenDeclarations`) — rejected: `_applyToolLoadout()` is only refreshed in `_setActiveTools`, `_prepareRun`, and `prepareNextTurnWithContext`. When `agent_before_settle` returns `continue: true` to resume the Planner for review, pi calls `agent.continue()`, where `lastCompletedTurn === undefined` on the first turn so `prepareNextTurn` does not run and `hiddenDeclarations` stays stale (leaving `orchestrator_handoff` hidden on the first review turn).
3. `exposure: "model-only"` + `context_with_system` declaration projection + `tool_call` `stepRole` gate — chosen: runs on every outbound LLM request (including the first turn of `agent.continue()`), operates on a `structuredClone` copy with zero transcript writes, prevents nested/codemode bypass via `_getCallableTools()`, and guarantees runtime enforcement even if the model hallucinates a hidden tool call.

## Consequences

- `pi.setActiveTools()` is never called; prompt cache stability and `/resume` tool restoration are preserved, and resumed non-orchestrated sessions do not send empty mid-conversation `system` shells.
- Self-registered tools remain present in `pi.getActiveTools()` and raw persisted `toolsAdded` metadata (matching pi's own `hiddenDeclarations` semantics), while remaining invisible in every outbound LLM request when hidden.
- **Known platform boundary (`forceSystemPrompt` ordering)**: pi's `_installAgentForcedPromptProjection` wraps `runner.emitContext` and executes *after* `context_with_system`. If a third-party extension returns `{ systemPrompt }` from `before_agent_start` to force-override the global system prompt, that projection collapses system messages into the forced prompt text and overwrites the orchestration role prompt section injected in `context_with_system` (while preserving the filtered `toolsAdded`). We deliberately do not return `systemPrompt` from `before_agent_start` to compete with it, as doing so would break intra-run role transitions.
