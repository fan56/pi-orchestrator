# 0003 — Compact Completion Banner reusing the native reply

Status: accepted

When the Planner's review passes and the final answer is emitted, we keep pi's natively rendered assistant reply body as-is and place a compact Completion Banner directly after it, carrying result status, round/step/tool/time statistics, and the Inspector entry. The completion card does not re-render the full Markdown summary: repeating an answer that is already visible costs reading time and screen space.

## Considered Options

- Mirror `dsh-tui-pi` by rendering the full Markdown summary inside the completion card — rejected: with the final reply body not muted, the same text would appear twice on screen.

## Consequences

- No duplicate reading, and pi's native `/copy`, code highlighting, and text selection remain available.
- The visual difference from `dsh-tui-pi` is intentional, not an omission.
