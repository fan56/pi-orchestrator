# `@aiwayds/pi-orchestrator`

A Planner → Executor orchestration extension for [`pi`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) that runs a whole task inside one session.

Inspired by Google Antigravity's Orchestrator: a Planner/Executor dual-phase workflow for `pi`, where a read-only Planner plans and reviews and an Executor carries out the work.

## What it does

- **Plan, then execute.** The Planner explores with read-only tools, writes a short Markdown plan and hands off; the Executor works through the plan with the full toolset.
- **Optional review.** The Planner reviews the result and can send it back with notes, up to a configurable round limit. Questions that need no change are answered directly, without a plan or a handoff.
- **Named combinations.** Define extra planner/executor route pairs as `combos` and activate one with `/orchestrator on <name>` or the `orchestrator/<name>` virtual model — the default pair stays on `orchestrator/orchestrator`.
- **Quota chip.** With `quotaEnabled`, the Dock shows the current route's remaining provider quota (per-route cache, refreshed at most every 30s; a failed fetch silences only its own route).
- **Decision layer.** Optional, off by default: a lightweight decision model classifies incoming turns, drafts review hints and checks goal drift. Every call is logged to `<agentDir>/orchestrator/decisions.jsonl` with configurable retention.
- **One session, no noise.** Tool calls fold to zero lines inside phase cards, which render the final reply as Markdown once sealed; a compact one-line Dock above the editor shows the current role and progress.
- **Two overlays.** `/orchestrator view` (or `Alt+O`) opens the Inspector; `/orchestrator config` edits model routes and limits. Both stay inside the session.
- **Public APIs only.** Built solely on the public extension APIs of `pi-coding-agent` and `pi-tui`: no fork and no patching of installed pi files.

## Requirements

- `@earendil-works/pi-coding-agent` `>= 1.8.0` (CI covers 1.8.0 and 1.10.0, each on Node 22 and 24)
- `@aiwayds/pi-durable-tui` `0.16.0` (optional second host; needs Node `>= 24`) — see [Using it on pi-durable-tui](#using-it-on-pi-durable-tui)
- Node.js `>= 22.19`
- macOS or Linux with `/usr/bin/env` and `git`

## Installation

```bash
pi install npm:@aiwayds/pi-orchestrator
```

To try it for one session without installing:

```bash
pi -e npm:@aiwayds/pi-orchestrator
```

## Usage

1. Run `/orchestrator config` and set two **different** physical model routes — typically a high-effort model as Planner and a cheaper one as Executor. Both providers need credentials configured in `pi`.
2. Start the loop with `/orchestrator on`, or select the virtual model with `/model` → `orchestrator/orchestrator`. Activation requires both routes to be valid and `orchestrator_handoff` to be available; a `--tools` / `--exclude-tools` / `--no-tools` filter that removes it blocks activation. With `combos` configured, `/orchestrator on <name>` activates that named pair instead (unknown names list the available ones).
3. Give it a task. The Planner investigates, writes a Plan and calls `orchestrator_handoff`; the Executor works through the Plan; the Planner reviews it and, once done, a compact Completion Banner appears below the native reply.

| Entry | Effect |
|---|---|
| `/orchestrator` | Show status (the default subcommand) |
| `/orchestrator on` | Activate the loop and switch to `orchestrator/orchestrator` |
| `/orchestrator on <name>` | Activate through the named combo's virtual model `orchestrator/<name>` |
| `/orchestrator off` | Deactivate and restore a physical model |
| `/orchestrator status` | Show role, routes, combos, review round, step counters, decision telemetry and config warnings |
| `/orchestrator view` | Open the three-tab Inspector overlay |
| `/orchestrator config` | Open the Global / Workspace configuration overlay (includes quota & Decision Layer pages) |
| `Alt+O` | Open the Inspector (same as `/orchestrator view`) |
| `/model` → `orchestrator/orchestrator` | Select the default virtual model; selecting another model leaves orchestration |

The Planner can ask clarifying questions through `ask_user_question` (interactive in the TUI, with a plain-text fallback elsewhere). During review, a send-back via `orchestrator_handoff` with notes restarts the Executor at the next round; once `maxReviewRounds` is reached, the Planner reports the outcome instead.

Two `/orchestrator status` lines report the decision-style and extra-tools state. `Decision style:` shows the session's recorded first-ask style when there is one (the joined category list, `none` when the panel was answered empty, or `not answered (no more asks this session)` when it got no answer — cancelled, timed out, or no UI); without a session style it shows the configured `askStyle` the same way, or `not set (asks once)` when nothing is configured — the next first handoff asks once. `Planner extra tools:` lists the effective extra Planner tools (names already on the built-in allowlist or owned by this extension are excluded), or `none`.

`/orchestrator off` deactivates immediately when idle: it writes the off entry, clears the session-scoped orchestration state and restores a physical model — the model selected before activation, else the Planner route, else the first available non-virtual model with configured credentials. That pre-activation model is remembered in memory for the session only and cleared on every session start (on both hosts), so after `/resume` an `off` falls back to the Planner route first. While a run is in progress the off is deferred to the end of the current step (`Orchestrator will turn off after the current step.`) — this takes precedence even when orchestration is already inactive but a run is still streaming — and orchestration-owned tools are refused until it lands. Otherwise, when orchestration is already inactive it reports `Orchestrator is already inactive.`. If no physical model can be restored it warns `Orchestrator could not restore a physical model. Select one manually with /model.`

## Configuration

All settings live in `~/.pi/agent/pi-orchestrator.json`, or in `<PI_CODING_AGENT_DIR>/pi-orchestrator.json` when that variable is set. No project files are written. You can also edit the file with `/orchestrator config`.

| Key | Default | Notes |
|---|---|---|
| `enabled` | `true` | Global on/off switch |
| `workspaceScoped` | `true` | Allow `workspaces[cwd]` overrides |
| `planner`, `executor` | empty | `{ provider, model, effort }`; both must be set, must not be the virtual model, and must differ |
| `combos` | `{}` | Named planner/executor pairs (global-only); the name `orchestrator` is reserved and a combo exposes the virtual model `orchestrator/<name>` |
| `executorStepCap` | `0` | Step guardrail, `0`–`500`; `0` disables the cap (no step limit) |
| `toolFailThreshold` | `2` | Consecutive failures before review, `1`–`20` |
| `maxReviewRounds` | `10` | Maximum send-back rounds, `1`–`20` |
| `askStyle` | `""` | Decision style for plan-level decisions: `""` (or whitespace) = not configured, so the first handoff asks once; `none` (case-insensitive) = every category is agent-decided; anything else is a separator-separated category list (`,` `、` `，` `;` `；` and newlines all split). A non-empty workspace value overrides the global one; a blank workspace value counts as unset and falls back to the global layer |
| `plannerExtraTools` | `[]` | Extra tool names the Planner may call beyond its built-in read-only allowlist. A workspace key replaces the global list (`[]` clears it). Names already on the built-in allowlist or registered by this extension are ignored, so an owned tool cannot be admitted as an "extra" |
| `muteIntermediateText` | `true` | Mute the native assistant body during orchestration (ADR-0005) |
| `quotaEnabled` | `false` | Show the provider quota chip in the Dock (global-only) |
| `decisionEnabled` | `false` | Decision layer master switch; the three site switches below still need to be on (global-only) |
| `decisionClassify` | `false` | Classify incoming user turns (planner-planning hint; global-only) |
| `decisionReview` | `false` | Draft review hints from the Executor report (global-only) |
| `decisionGoal` | `false` | Goal-drift check on incoming turns (global-only) |
| `decisionBackend` | `""` | Decision provider id (`""` = default, `typesafe`, `opencode-go`; global-only) |
| `decisionModel` | `""` | Decision model id (`""` = backend default, `jev-latest`, `jev-1.14`, `gemini-decision-1`; global-only) |
| `decisionTimeoutMs` | `3000` | Per-call timeout, `250`–`30000` (global-only) |
| `decisionReviewMode` | `hint` | `hint` (advisory) or `gate` (auto-accept above threshold; global-only) |
| `decisionReviewThreshold` | `0.7` | Accept threshold for `gate` mode, `0`–`1` (global-only) |
| `decisionLogRetentionDays` | `7` | Days to keep `<agentDir>/orchestrator/decisions.jsonl`, `1`–`30` (global-only) |
| `workspaces` | `{}` | Per-directory overrides of the workspace-scoped keys above (`enabled`, routes, `executorStepCap`, `toolFailThreshold`, `maxReviewRounds`, `askStyle`, `plannerExtraTools`; quota & decision keys are global-only) |

`effort` is `""` (inherit) or one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Changes are picked up at the next lifecycle point; no reload is needed.

## Decision style first ask and `/skill:` direct runs

### The decision-style first ask

Before the first handoff of a plan, if no decision style is recorded for this session and no `askStyle` is configured (in either layer), the loop asks you once — a multi-select panel (`Technical decisions` / `Security decisions` / `Scope changes`, plus anything typed as free text) — which categories of decisions need your sign-off. It asks at most once per session; a configured `askStyle` short-circuits the panel entirely. The recorded style lives only for the session: `/orchestrator off` clears it along with the rest of the session-scoped state, so after re-activation — with no `askStyle` configured — the first handoff of the next plan asks once again. Every outcome lets the handoff proceed, with two exceptions:

- **Answered** — the selection is recorded for this session and persisted best-effort to the global layer's `askStyle` in `pi-orchestrator.json`, so later sessions skip the ask — on every project on this host, unless a workspace-scoped `askStyle` overrides it there. An empty selection is saved as `none`. If the save fails you get a one-line notice; the style still applies to this session.
- **Esc or cancel** — the panel is skipped and the run continues: this handoff proceeds, you are not asked again this session, nothing is written to the config, and every decision category stays agent-decided.
- **No UI** (print mode, `pi -p`) — the panel never opens; the handoff continues directly.
- **No response for 5 minutes** — the panel closes and the run continues (unanswered).
- **Abort signal** — the run itself is being torn down: this handoff aborts.
- **A guard fails while the panel is waiting** — the panel can wait minutes, and the session can move underneath it: `/orchestrator off`, a role flip, an `/orchestrator config` rewrite, a `/logout`, or a review round consumed elsewhere. When the panel closes, the handoff re-reads the session state and configuration and re-runs every pre-ask check, in the same order with the same messages; the first check that now fails refuses this handoff — the tool call fails with a message naming the reason. Nothing is written — no plan entry, no task run, no review round is consumed — and the ask is not repeated; resolve the condition and hand off again.

If you drive pi with `--mode rpc`, and your client does not answer the selection box per the protocol, the first handoff stalls until that 5-minute timeout elapses and then continues. pi-durable-tui's built-in TUI is not affected (it uses the overlay path). The ask is deliberately bounded by the timeout, so an unresponsive client can only delay a run, never hang it.

### `/skill:<name>` direct runs

When the first word of your submitted text is `/skill:<name>` **and** the host has expanded that gesture into a same-named skill block inside the message, the run goes straight to the Executor: the plan merely names the skill (the skill body stays in your message) and the planning pass is skipped. Both conditions must hold. The direct path sends no hidden notice and does not fire the decision-style first ask — that ask is skipped for the direct run and for the review of the same plan; a later user turn that goes through `orchestrator_handoff` still asks (as long as no style is configured yet).

Anything else keeps the normal Planner flow: pasting the expanded skill text by hand without typing the `/skill:` gesture; a gesture whose name does not match the expanded block's name; and input submitted while a run is busy (on pi-durable-tui the host drops such input — see Known differences item 4) — the gesture marker is recorded only for idle submissions, so busy-time input keeps the normal Planner flow. One narrow window is known: a `/skill:x` submitted in the very turn that just activated orchestration does not take the direct path (the activation turn is excluded from it), and the gesture marker recorded for that submission is not consumed there.

## Using it on pi-durable-tui

[pi-durable-tui](https://www.npmjs.com/package/@aiwayds/pi-durable-tui) shares `~/.pi/agent` with regular pi, so a pi-orchestrator that is already installed there is loaded automatically — there is nothing extra to install or configure. To turn it off in that host, run `/extensions` in its UI and uncheck `pi-orchestrator` (takes effect after a restart), or start the host with `--no-extensions` to launch it without any extensions at all.

Supported hosts: `@earendil-works/pi-coding-agent` `>= 1.8.0` (CI covers 1.8.0 and 1.10.0, each on Node 22 and 24) and `@aiwayds/pi-durable-tui` `0.16.0` (Node `>= 24`).

On pi-durable-tui, `/orchestrator status` and the Inspector gain up to three extra lines:

- `Host: pi-durable-tui` — shown only on that host.
- `Tool folding: engaged | not engaged (host renders tool rows)` — reports whether this extension's zero-line tool folding actually took over, as observed, never guessed.
- `Continuations: <used>/<budget>` — shown when the review budget is finite (pi-durable-tui only).

### Known differences on pi-durable-tui

These are the differences you may actually notice on pi-durable-tui, compared with regular pi. Everything else behaves the same.

1. **Tool rows are not folded to zero lines.** The host renders each tool call in its built-in activity panel, so this extension's zero-line folding never engages there. Phase Cards are unaffected — they still appear and seal as usual. `/orchestrator status` reports this honestly as `Tool folding: not engaged (host renders tool rows)`.
2. **Runaway protection fires when the Executor's run ends, not mid-step.** The step cap and the consecutive-tool-failure check are evaluated when the Executor's current run finishes, so a stuck Executor is not interrupted at the exact step where the limit is crossed. On regular pi the Planner gets control back within the same step.
3. **A user task gets at most 5 review rounds, and the 5th is the final one.** The host rejects any further continuation, so on the final review round the Planner's handoff is refused with a notice and it reports the outcome instead. You will never see the host's own continuation-limit error. Regular pi keeps its configured `maxReviewRounds` and is unaffected.
4. **Messages sent while the agent is running may be dropped by the host.** pi-durable-tui acknowledges them but neither processes nor saves them. The orchestrator cannot recover them; when the run ends it shows one warning listing the original text of every message that was not processed, so you can resend them.
5. **Smaller differences.** `/fork` keeps the orchestration role entries; `/tree` starts a new session on this host instead of navigating in place; an automatic compact does not re-hydrate the orchestration state (role and plan carry over unaffected; step counters continue from memory).
6. **Pressing Stop during a review defers the completion banner.** When the user presses Stop during a review, the `done(aborted)` completion banner is deferred to the user's next message. If the session ends or is resumed with `/resume` before another user message arrives, that banner is lost, and until then the status card keeps rendering as running.

## More docs & Development

- [Architecture](docs/architecture.md) and [Architecture Decision Records](docs/adr/).
- From a checkout: `npm run typecheck && npm test`.

## License

Licensed under the [Apache 2.0-NC License](./LICENSE) (identifier: LicenseRef-Apache-2.0-NC; NC = No Claude, not Non-Commercial). Source-available, not OSI-approved open source. The license text comes from [try-works/apachenc](https://github.com/try-works/apachenc) with its optional automated-agent notice removed. Copyright 2026 fan56.
