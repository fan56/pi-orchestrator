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

## Configuration

All settings live in `~/.pi/agent/pi-orchestrator.json`, or in `<PI_CODING_AGENT_DIR>/pi-orchestrator.json` when that variable is set. No project files are written. You can also edit the file with `/orchestrator config`.

| Key | Default | Notes |
|---|---|---|
| `enabled` | `true` | Global on/off switch |
| `workspaceScoped` | `true` | Allow `workspaces[cwd]` overrides |
| `planner`, `executor` | empty | `{ provider, model, effort }`; both must be set, must not be the virtual model, and must differ |
| `combos` | `{}` | Named planner/executor pairs (global-only); the name `orchestrator` is reserved and a combo exposes the virtual model `orchestrator/<name>` |
| `executorStepCap` | `30` | Step guardrail, `5`–`500` |
| `toolFailThreshold` | `2` | Consecutive failures before review, `1`–`20` |
| `maxReviewRounds` | `10` | Maximum send-back rounds, `1`–`20` |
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
| `workspaces` | `{}` | Per-directory overrides of the workspace-scoped keys above (routes, caps, `maxReviewRounds`; quota & decision keys are global-only) |

`effort` is `""` (inherit) or one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Changes are picked up at the next lifecycle point; no reload is needed.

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

## More docs & Development

- [Architecture](docs/architecture.md) and [Architecture Decision Records](docs/adr/).
- From a checkout: `npm run typecheck && npm test`.
