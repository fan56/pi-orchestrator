# 0006 — Run-level idempotent tracking, start compensation, and the settle-boundary guardrail

Status: accepted

## Context

The orchestrator now runs on two hosts: regular pi (`>= 1.8.0`) and pi-durable-tui `0.16.0`. On both, several kinds of run segments start without a `before_agent_start` event: settle continuations (executor→review), retry/overflow continuations, restart resumes, and queued-input segments. 0.2.1 tracked running state only through `before_agent_start`, so a segment without that event was invisible to it.

Two further host facts shape the design:

- On pi-durable-tui, the `turn_end` return value is not honored and the entries it stages are never persisted; only settle-boundary entries and entries written through `appendEntry` survive a restart. A guardrail that fired at `turn_end` there would skip the review step, end the task immediately, and lose its own entry on restart.
- Compensation (making a segment that started without a user turn consistent) was under consideration as a place to write a `user` entry for busy-time input. That premise fails: on stable pi, busy-time input is digested inside the current run and 0.2.1 never wrote a `user` entry for it — there is no stable behavior to align with.

## Decision

1. **Run identity is a chain-level flag, not a derived key.** The current run is identified by instance state (`runStarted`), never by a key computed from transcript entries or start-event counters. A one-time idempotent compensation (`ensureRunStarted`) runs at `agent_start`, at `turn_start` (before role lock), and at `context_with_system` (chain-only). It reconciles in-memory state only — notably `isRunning` — and never writes entries and never performs a user-turn transition. Busy-time input therefore keeps the current role on both hosts, matching stable 0.2.1.
2. **Guardrail dual path.** The step cap and consecutive-failure check share one pure predicate. On non-durable hosts, `turn_end` keeps the 0.2.1 behavior and returns `{ entries, continue: true }`: an over-limit Executor returns to the Planner within the same step. On pi-durable-tui, the same predicate is evaluated in `agent_before_settle`, whose entries persist through the settle boundary; this path is also stable's fallback and cannot double-fire because a `turn_end` guardrail has already switched the role to Planner.
3. **On pi-durable-tui, `turn_end` carries no state.** It writes nothing and returns `undefined` for both the guardrail and the streaming `/orchestrator off` entry; the off entry is direct-written via `appendEntry` so it survives a restart. Consequence: on durable the guardrail takes effect when the executor run ends, not mid-step; this is a documented known difference in the README.

Both hosts run the same code path; no event probing distinguishes them.

## Rejected Alternatives

- **Deduplicate runs by a key** (last branch entry id, or an `agent_start` sequence number) — the first is mutated by the handlers' own entry writes; the second is unavailable at `before_agent_start` time.
- **Keep the Guardrail at `turn_end` on both hosts and document the durable gap** — on durable the review step would be skipped (straight to done) and the guardrail entry would not survive a restart.
- **Move the Guardrail to the settle boundary on both hosts** (single path) — on regular pi the step cap would lose its runaway protection: while the Executor keeps calling tools the run never settles, so the cap would never fire.
- **Have compensation write a `user` entry for busy-time input** — it aligns with a stable behavior that does not exist (stable digests busy-time input inside the current run; 0.2.1 never writes a `user` entry for it), and would misfire on stable settle continuations that also lack `before_agent_start`.
- **Return `continue: true` with empty entries from durable `turn_end`** — the return value is discarded there, and staging entries anyway would make the settle boundary treat the task as done.

## Consequences

- One code path serves both hosts; stable output stays byte-identical and the existing stable tests are unchanged.
- State-bearing writes go only through boundaries both hosts persist: `appendEntry` or settle-boundary entries.
- On pi-durable-tui the guardrail is deferred to the end of the executor run; a run that never ends never triggers it (documented in the README).
- The compensation is idempotent per segment, so restart resumes, retry continuations, and queued-input segments are all covered without new entry kinds, schema changes, or migrations.
