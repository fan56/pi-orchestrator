# 0005 — Native assistant-body muting with exact-text exemptions

Status: accepted

While orchestration is active the host renders every finalized assistant text natively AND the Phase Card carries the same text as a `reply` — the same content appears twice on screen (reported as a bug on 2026-12-08). We adopt the opt-in `muteIntermediateText` switch (default **on**) that ADR-0002's final consequence clause reserved: a `registerMarkdownTransformer` registered once at extension load mutes the native assistant body (returns `""`) while `runtime.getState().role !== null`, leaving the Phase Card as the single text surface.

Two host facts re-verified on pi-coding-agent 1.8.0 by a live PTY repro (`dup-reply-repro/PROBE-CONCLUSION.md`, 2026-12-08) invalidate ADR-0002's original rejection and shape this decision:

- The live streaming `AssistantMessageComponent` (no `messageId`/`timestamp`) tolerates full muting across resizes: three resize cycles (120x40 → 80x30 → 120x40 → 100x36) kept every marker count stable with no ghost re-renders — the "cross-message state on global redraw" rejection reason does **not** reproduce.
- The muted native component still occupies roughly one blank row (`addVisibleChild` + `Spacer(1)`), so card-boundary gaps grow slightly (2–3 rows per 4 muted messages). Accepted as minor.

The transformer alone cannot see `stopReason`, so the fold dispatches an **exact-text exemption store** at `message_end` (live path) and inside the full `foldOrchestratorBranch` rebuild (session_start / resume / compact / tree) from one table in `src/core/text-muting.ts`:

| stopReason | role | plan | verdict | native body |
|---|---|---|---|---|
| error / aborted | any | any | exempt | visible — half text is interruption context |
| stop / length | planner | != null | exempt | done-path final reply; the sealed card drops its last reply, so the native body is the only surface |
| stop / length | planner | == null | mute | direct answer; the sealed card expands the reply (ADR-0003) |
| stop / length | executor | any | mute | report; the card expands it |
| toolUse / deferred | any | any | mute | intermediate step; the card carries it |

The exemption store keys on the exact concatenated text body, so the transformer can match `markdown` verbatim without any host-private message identity. `session_start` hydration is awaited by the host before replay frames render, so the store is correct on first paint for `/resume` too (verified: replay-phase markers stay muted).

## Considered Options

1. Keep both surfaces as-is ("designed behavior") — rejected: the user reported the duplication as a bug; reading the same content twice costs time and screen space.
2. Drop the card `reply` rendering instead — rejected: breaks the ADR-0003 product line where the card is the readable review surface; the Planner first-pass review and Inspector rely on card replies.
3. Mute in the transformer only when a heuristic says "intermediate" — rejected: the transformer has no `stopReason`, so error/aborted half texts and the done-path final reply would be swallowed; the fold-side dispatch table with exact-text exemptions is the only public-API way to recover them (ADR-0001).
4. `muteIntermediateText` (default on) + fold-maintained exact-text exemption store — chosen.

## Consequences

- During orchestration the native assistant body disappears; the Phase Card is the single text surface. Error/aborted half texts and the done-path final reply stay natively visible via exemptions; the seal path (direct answer, plan===null) deliberately stays muted because the sealed card `expandLast` carries it — exempting it would duplicate it again.
- Registration happens once at extension load because the host snapshots the transformer registry per component construction; the mute verdict reads live runtime state per call, so no re-registration is ever needed.
- `muteIntermediateText` is a global-only config leaf (`~/.pi/agent/pi-orchestrator.json`), settable via the Config Overlay patch; `false` restores the pre-0.2.1 behavior exactly.
- One blank row per muted message remains (host `Spacer(1)`); acceptable, not fixable via public API.
- A **true ESC abort** (`agent.abort()` → `handleRunFailure`) finalizes with an EMPTY body (`content: [{type:"text", text:""}]`, pi-agent-core agent.js:374), so no exemption is recorded for the already-streamed partial text; the exemption table covers aborted/error finals that CARRY a body (e.g. a provider error with partial text). The streamed partial was visible while streaming and its post-abort re-render is governed by host caching — recorded as a known limitation, not extended here (ADR-0001: message_update flow state is out of the minimal change surface).
- The exact-text store is bounded (2000 entries, insertion-order eviction) and a conflicting dispatch removes an entry, so re-folds stay authoritative. Risk: two different messages with byte-identical bodies share one verdict; accepted — bodies that size are practically unique within a branch.
- ADR-0002 stays accepted as written; its "later batch" clause is now exercised, not rewritten.
