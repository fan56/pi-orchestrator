# 0002 — Single-session tool folding over subsession and text muting

Status: accepted

We adopt a single-session virtual model architecture and switch between Planner and Executor inside the main session, so shared context, review evidence, and native interruption and steering stay intact. During orchestration, every tool call is folded strictly to zero lines by toolCallId into the Phase Card that refreshes in place; hidden-thinking placeholder tags are cleared while active, and prompts constrain the Executor's tool steps to emit no chatter. The first batch deliberately does not use `registerMarkdownTransformer` to force the live assistant body to empty.

## Considered Options

1. Single session plus `registerMarkdownTransformer` to mute all intermediate text — rejected: the live `AssistantMessageComponent` has no `messageId`/`timestamp`, so resize or theme changes trigger a global redraw that crosses state, and `Spacer(1)` leaves a fixed one-line blank.
2. Wrap the Executor as a custom tool block in an independent `createAgentSession()` subsession — rejected: same-process jiti shared-cache stomping on sibling extensions versus disabling extensions and losing MCP/`pi-topic-memory` tools; `ModelRuntime` is private, so a dynamic Provider cannot inherit it; steering typed into the main input queues in the parent session and never reaches the subsession; `pi-powerline-footer`/`pi-think-panel` go blind.

## Consequences

- Shared context, review evidence, native interruption and steering, `/tree`/`/fork`/compaction, and the installed extension ecosystem are all preserved.
- Tool steps can be folded to strictly zero lines.
- Physical model switching in one session may still surface uninterceptable notices if pi's `showCacheMissNotices` is enabled.
- A later batch can re-evaluate an opt-in switch for muting the assistant body if visual needs require it.
