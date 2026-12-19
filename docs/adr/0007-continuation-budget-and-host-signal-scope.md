# 0007 — Continuation budget, `turn_end` short-circuit, and the scope of the host signal

Status: accepted

## Context

pi-durable-tui caps a settle chain at five consecutive continuations and aborts with `continuation limit reached (5)` when the next boundary asks for one more; that boundary's entries are not written. Every executor→review round the orchestrator requests is such a continuation, so with the default `maxReviewRounds = 10` the sixth review would crash into the host cap and lose its boundary entries. Separately, durable hosts discard the `turn_end` return value (ADR-0006), so state-bearing returns must be gated per host.

The host is identified by the `PI_DURABLE_SESSION_ID` environment variable. It is written *after* `session_start`, which constrains when it may be read. Letting host detection influence behavior is a deliberate exception to the rule that host identification exists for logging and verification only — it is accepted in exactly two places.

## Decision

1. **Two behavior-affecting decisions use host identification, at four call sites.** (a) The continuation budget: on non-durable hosts the budget is infinite (behavior unchanged); on durable hosts it is `max(1, 5 − queued-input reservations)` — consulted at two call sites in the `agent_before_settle` handler. (b) The `turn_end` short-circuit: non-durable hosts keep the 0.2.1 guardrail and off drafts; durable `turn_end` returns `undefined`, but it still direct-writes the streaming off entry when one is staged (the only write durable `turn_end` performs), and its Guardrail entries are deferred to the settle boundary — consulted at two call sites in the `turn_end` handler. The budget decision lives in the pure module `continuation-budget.ts` (`reviewContinuationBudget` / `isFinalReview`); the `turn_end` short-circuit predicate (`guardrailAtTurnEnd`) lives in `runtime/hooks.ts`. Every other use of the host signal is observational: the `Host:` status line, a diagnostic log prefix, and the observed `Tool folding:` value. It never gates renderer or tool registration.
2. **Reading the signal correctly.** `isDurableHost()` reads the environment fresh on every call and never caches. It may only be consulted from events after `session_start`. It is forbidden at extension load time and inside `session_start` (the first session reads nothing; after a session switch it reads the previous session's id), and it must never be used as a session identifier — so no session-level on/off switches can be built on it.
3. **Budget mechanics.** At most five review rounds per user task on durable; decided before each `continue:true`. When the upcoming review is the last the budget allows it becomes the **final review**: handoff is refused by a hard `tool_call` gate, the Planner is told to verify and report, and the done entry is direct-written via `appendEntry` so a host rejection at that boundary cannot drop it. Each busy-time queued input conservatively reserves one continuation; the reservation is refunded when the input is confirmed to have entered a request context. Per the implementation, the `agent_before_settle` handler zeroes the remaining reservation at each settle boundary, before the final-review and budget decisions read it, unless `ctx.hasPendingMessages()` reports that the host still holds queued input — a busy-time input silently dropped by the host therefore stops counting against the budget at that boundary, because it never cost the host a continuation.
4. **Dropped input handling.** A busy-time message the host drops is never re-injected and never re-sent by the orchestrator. At chain end one warning lists the original text of every unprocessed input and asks the user to resend.

## Rejected Alternatives

- **Accept the host hard stop** (let `continuation limit reached (5)` abort the chain and document it) — rejected by product decision; the orchestrator closes out on its own terms instead. Kept available as a one-line switch (budget `0`).
- **A unified four-round cap on both hosts** (zero host detection) — conflicts with "regular pi is unchanged" and would silently lower the configured `maxReviewRounds` there. Kept as a one-line switch.
- **Start a fresh run via `sendMessage(..., { triggerTurn: true })` after the chain to bypass the count** — it adds a non-user-driven run, breaking the invariant that only a user turn starts a task and leaving the chain without an upper bound; on durable idle it would also deliver a custom message rather than a user message, so skills and templates would not expand and the model would answer a "user remark" in the old role.
- **Re-inject dropped inputs** — the orchestrator only holds the pre-expansion text, cannot know whether the host already processed a message, and risks sending it twice if the host is later fixed to deliver queued input; the notification with the original text keeps the user's cost to one resend.

## Consequences

- On pi-durable-tui a user task gets at most five reviews and the host's continuation-limit error never appears; the final review is announced once.
- On regular pi the budget is infinite, the final-review branch is unreachable, no new environment variable is read, and behavior is identical to 0.2.1 (locked by an integration test comparing a six-round chain against the baseline).
- Changing host policy means editing one decision table; both behavior-affecting sites flow through it.
- The environment variable must not be consulted at load time or during `session_start`, which rules out session-level switches keyed on it.
