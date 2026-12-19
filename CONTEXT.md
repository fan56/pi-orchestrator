# CONTEXT.md — domain glossary

Definitions only. This file states what each term means, not how anything is built.

## Core orchestration concepts

- **Orchestration**: The coordinated conduct of a multi-step task in which one role plans, another carries out the work, and a review decides whether the result is ready. It is what keeps a run coherent from the user's intent to the final answer.
  _Avoid_: automation, workflow engine, dispatch loop, pipeline.

- **Virtual Model**: A logical role presented to the user that behaves like one assistant with a distinct purpose, even though several roles take turns behind it. It names who is speaking in domain terms, not any particular underlying engine.
  _Avoid_: model alias, profile, persona, agent preset, provider.

- **Planner**: The role that interprets the user's intent, decomposes it into a plan, and later judges whether the executed work satisfies that intent. It owns the decision of what should happen next and when the work is finished.
  _Avoid_: coordinator, router, supervisor, manager.

- **Executor**: The role that carries out the plan's steps, including the tool work needed to produce results and evidence. It acts within the boundaries set by the Planner and the guardrails.
  _Avoid_: worker, runner, subagent, tool agent.

- **Plan**: The ordered description of what the Executor is to do, including the intended steps and the criteria by which the outcome will be judged. It is the shared contract between planning and execution, not a record of what actually happened.
  _Avoid_: task list, script, recipe, instructions, transcript.

- **Handoff**: The transfer of control and context between the Planner and the Executor, either when a plan is given over for work or when the work is returned for review. A handoff preserves enough context that the receiving role continues without re-deriving what already happened.
  _Avoid_: switch, delegation, relay, pass, bounce.

- **Review Round**: One evaluation pass in which the Planner checks the Executor's result against the plan and either accepts it or sends it back for another attempt. The round count measures how many such evaluations took place.
  _Avoid_: iteration, retry, cycle, verification loop.

- **Guardrail**: A constraint that bounds the orchestration: which actions are permitted, which evidence counts, and when the run must stop or ask the human. Guardrails are rules of behavior, not a claim about any particular enforcement mechanism.
  _Avoid_: policy engine, validation rule, filter, limiter.

- **Phase**: A named stretch of the run with a clear purpose and boundary, such as planning, execution, or review. Phases give the user a stable way to talk about where the work is.
  _Avoid_: step, stage, state, segment, mode.

- **Task Graph**: The optional structured form a Plan may take at handoff: named tasks with dependencies, write scopes and per-task verification, ordered for serial execution. It is validated before the handoff commits; an invalid graph never reaches execution.
  _Avoid_: workflow, parallel plan, sprint board, dependency tree.

- **Task Ledger**: The authoritative per-round record of task execution: each task's status, outcome, changed files, verification result and recorded write-scope breaches. It is what the Planner reads back at review, ahead of the Executor's prose.
  _Avoid_: task list, progress log, changelog, status table.

## Run model concepts

- **Run Chain**: The whole sequence of run segments that belongs to one user task, from the first start of its work to the moment the host settles. A chain stays one task even though the host may start several of its segments internally, without a user turn. It is the unit the orchestrator counts reviews and budgets continuations against.
  _Avoid_: session, turn, loop, task chain, branch.

- **Undelivered Run Input**: A user message that arrived while a run was in progress and never reached the request context of any segment of its run chain. It exists only as a pending observation the orchestrator holds until the chain ends; the orchestrator can report it and ask the user to resend, but cannot deliver it.
  _Avoid_: dropped message, queued input, lost prompt, backlog.

- **Continuation Budget**: The number of executor-to-review continuations a run chain may still spend before it must wrap up. It exists where the host enforces its own cap on consecutive continuations; the orchestrator closes out on its own terms instead of hitting that cap.
  _Avoid_: retry limit, review quota, round counter, token budget.

- **Final Review**: The last review of a run chain under a finite continuation budget. Handoff is closed for it: the Planner verifies the work against the plan and reports the outcome to the user instead of sending it back.
  _Avoid_: last round, wrap-up phase, shutdown review, terminal pass.

- **Run-Start Compensation**: The idempotent catch-up that brings a run segment which started without a user turn to the same tracking state as one that had it. It reconciles in-memory state only; it never writes entries and never turns a busy-time input into a new user turn.
  _Avoid_: replay, recovery, backfill, migration, repair.

- **Tail State**: The current orchestration state — active role, plan, review round, thresholds — delivered as a notice appended to the end of the latest user message instead of the system prompt. It carries phase-level facts only and changes when the phase changes, never step by step.
  _Avoid_: system prompt, status line, progress feed, banner, header.

## Interface and observability concepts

- **Phase Card**: The compact visual surface that represents one phase as it unfolds, showing its current status and a summary of the work done inside it. It updates in place instead of adding a fresh entry for every internal action.
  _Avoid_: status widget, progress tile, panel, step card.

- **Completion Banner**: The compact strip shown after the final answer that reports the run's outcome and key statistics and offers access to detailed inspection. It sits beside the answer rather than repeating it.
  _Avoid_: summary card, result panel, success banner, final card.

- **Dock**: The persistent edge region that keeps the orchestration's status surfaces reachable without occupying the main conversation flow. It is a place to glance at state, not the primary reading area.
  _Avoid_: sidebar, toolbar, status bar, tray, drawer.

- **Inspector**: The on-demand detailed view that exposes the full record of a run — phases, handoffs, review rounds, tools used, and timing — for verification. It is opt-in detail rather than part of the default reading path.
  _Avoid_: debug panel, details view, trace viewer, log panel.

## Configuration concepts

- **Workspace Override**: A workspace-scoped setting that replaces a default for that workspace alone, letting a project shape orchestration behavior without changing the shared configuration. Its scope is the place of work, not a single run.
  _Avoid_: local config, project preset, environment variable, per-session setting, patch.

- **Decision Style**: A session's record of which decision categories need the user's sign-off before they are written into a plan. `none` means every category is decided by the agent; unconfigured means the loop asks once before the first handoff and saves the answer to the global configuration.
  _Avoid_: permission mode, approval policy, autonomy level, preference survey.
