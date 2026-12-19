/**
 * `orchestrator_task_update` — the Executor's per-task progress reporter
 * (WP-10, architecture §5.3).
 *
 * While the Executor works through the serial task graph it reports every
 * transition: `status: "running"` when a task starts, `completed` / `failed`
 * when it ends. The tool re-checks `role === "executor"` inside `execute`
 * (the hooks gate already denies Planner calls) and applies the transition
 * through the pure ledger (`applyTaskUpdate`); a rejected migration comes
 * back as `isError` with the ledger's reason.
 *
 * filesChanged (M11): on `running` the tool records a baseline — HEAD sha and
 * `status --porcelain` snapshot — on the task record. On completion it lists
 * `diff --name-only <sha>` unioned with the current porcelain, minus the
 * baseline, so files that were already dirty before the task started are not
 * attributed to it. Work committed between tasks is still captured through
 * the diff. Not a git repository, or a null sha → `[]`. `filesChanged` is
 * non-authoritative side evidence only (design §4.1).
 *
 * Git execution follows `git_inspect`: fixed binary candidates, hardened via
 * `/usr/bin/env -u ...`, every argv passed through `validateGitArgs()`, and
 * `pi.exec()` owning timeout and the 512 KiB output cap. The factory takes
 * `pi` for exactly that reason (an `ExtensionToolContext` has no exec).
 */

import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { Type, type Static } from "typebox";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  buildEnvArgs,
  buildGitExecArgs,
  GIT_INSPECT_MAX_BUFFER,
  validateGitArgs,
} from "../core/git-policy.ts";
import { applyTaskUpdate } from "../core/task-ledger.ts";
import type { TaskRecord, TaskRunState, TaskUpdate } from "../core/task-types.ts";
import type { SessionRuntime } from "../runtime/session-runtime.ts";

const TaskUpdateParameters = Type.Object({
  id: Type.String({
    description: 'Task id from the plan\'s task graph, e.g. "install-deps".',
  }),
  status: Type.Union(
    [
      Type.Literal("running"),
      Type.Literal("completed"),
      Type.Literal("failed"),
    ],
    {
      description:
        'New status: "running" right after you start working on the task; "completed" or "failed" when it ends.',
    },
  ),
  summary: Type.Optional(
    Type.String({
      description: 'One-line result of the task. Used with "completed" and "failed".',
    }),
  ),
  error: Type.Optional(
    Type.String({
      description: 'What went wrong and what was already tried. Used with "failed".',
    }),
  ),
  verifyPassed: Type.Optional(
    Type.Boolean({
      description: 'Whether the task\'s verify command succeeded. Used with "completed".',
    }),
  ),
});

type TaskUpdateParams = Static<typeof TaskUpdateParameters>;

export interface TaskUpdateResultDetails {
  readonly status: string;
  /** File list computed on completion; empty while running or on a denial. */
  readonly filesChanged: readonly string[];
  /** Present on a denial or a rejected migration; omitted on success. */
  readonly error?: string;
}

function result(
  text: string,
  details: TaskUpdateResultDetails,
  isError = false,
): AgentToolResult<TaskUpdateResultDetails> {
  return {
    content: [{ type: "text", text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Git plumbing (mirrors src/tools/git-inspect.ts; internal fixed argvs only)
// ---------------------------------------------------------------------------

/** Fixed search order: the tool never lets anyone choose the executable. */
const GIT_BINARIES: readonly string[] = [
  "/opt/homebrew/bin/git",
  "/usr/local/bin/git",
  "/usr/bin/git",
];
const ENV_BINARY = "/usr/bin/env";
const GIT_TIMEOUT_MS = 15_000;
const FALLBACK_GIT = "git";

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveGitBinary(): Promise<string> {
  for (const candidate of GIT_BINARIES) {
    if (await isExecutable(candidate)) return candidate;
  }
  return FALLBACK_GIT;
}

/**
 * One read-only git probe: returns stdout, or `null` when the argv is not on
 * the git_inspect whitelist, git fails, or the exec is aborted. Every failure
 * degrades to `null`; task bookkeeping must never crash on a git problem.
 */
async function runGitRead(
  pi: ExtensionAPI,
  cwd: string,
  args: readonly string[],
  signal: AbortSignal | undefined,
): Promise<string | null> {
  if (validateGitArgs(args) !== undefined) return null;
  const [sub, ...rest] = args as [string, ...string[]];
  const gitBin = await resolveGitBinary();
  const hardened = buildGitExecArgs(gitBin, sub, rest);
  const envAvailable = await isExecutable(ENV_BINARY);
  const command = envAvailable ? ENV_BINARY : gitBin;
  const execArgs = envAvailable ? hardened : hardened.slice(buildEnvArgs().length + 1);

  try {
    const execResult = await pi.exec(command, execArgs, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_INSPECT_MAX_BUFFER,
      signal,
    });
    if (execResult.killed || execResult.code !== 0) return null;
    return execResult.stdout;
  } catch {
    return null;
  }
}

/** File names from `git status --porcelain` output (rename target wins). */
function porcelainFiles(stdout: string): readonly string[] {
  const files: string[] = [];
  for (const line of stdout.split("\n")) {
    if (line.length < 4) continue;
    const entry = line.slice(3);
    const arrow = entry.indexOf(" -> ");
    files.push(arrow >= 0 ? entry.slice(arrow + 4) : entry);
  }
  return files;
}

/** Plain file names from `git diff --name-only` output (no status prefix). */
function diffNames(stdout: string): readonly string[] {
  return stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
}

/** Baseline captured while a task runs (HEAD sha + porcelain snapshot). */
interface TaskBaseline {
  readonly headSha: string | null;
  readonly porcelain: readonly string[];
}

async function captureBaseline(
  pi: ExtensionAPI,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<TaskBaseline> {
  const shaRaw = await runGitRead(pi, cwd, ["rev-parse", "HEAD"], signal);
  const sha = shaRaw === null ? "" : (shaRaw.trim().split("\n")[0] ?? "");
  const porcelainRaw = await runGitRead(pi, cwd, ["status", "--porcelain"], signal);
  return {
    headSha: sha === "" ? null : sha,
    porcelain:
      porcelainRaw === null
        ? []
        : porcelainRaw.split("\n").filter((line) => line.trim() !== ""),
  };
}

/**
 * filesChanged of a finishing task (M11): `diff --name-only <sha>` unioned
 * with the current porcelain, minus the baseline snapshot. No baseline, no
 * git repository, or a null sha yields `[]`.
 */
async function computeFilesChanged(
  pi: ExtensionAPI,
  cwd: string,
  baseline: TaskBaseline | undefined,
  signal: AbortSignal | undefined,
): Promise<readonly string[]> {
  if (baseline === undefined || baseline.headSha === null) return [];

  // Precheck (design §5 WP-10): `diff --name-only <sha>` must already pass
  // the git_inspect whitelist — and it does. If that ever changes, degrade to
  // the porcelain-only subset instead of widening the whitelist; committed
  // work would then be missed, which design §4.1 (M11) accepts: filesChanged
  // is non-authoritative side evidence, not an authoritative manifest.
  const diffAllowed = validateGitArgs(["diff", "--name-only", baseline.headSha]) === undefined;
  const committed = diffAllowed
    ? diffNames((await runGitRead(pi, cwd, ["diff", "--name-only", baseline.headSha], signal)) ?? "")
    : [];
  const current = porcelainFiles(
    (await runGitRead(pi, cwd, ["status", "--porcelain"], signal)) ?? "",
  );
  const baselineFiles = new Set(porcelainFiles(baseline.porcelain.join("\n")));
  return [...new Set([...committed, ...current])].filter((file) => !baselineFiles.has(file));
}

/** Attach the captured baseline to the record that just entered `running`. */
function withBaselineOn(
  run: TaskRunState,
  id: string,
  baseline: TaskBaseline,
): TaskRunState {
  return {
    ...run,
    tasks: run.tasks.map((task): TaskRecord =>
      task.id === id ? { ...task, baseline } : task,
    ),
  };
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export function createTaskUpdateTool(pi: ExtensionAPI, runtime: SessionRuntime): ToolDefinition {
  return {
    name: "orchestrator_task_update",
    label: "Orchestrator Task Update",
    description:
      "Report task progress while executing the plan's task graph: mark a task \"running\" " +
      "when you start it and \"completed\" or \"failed\" when it ends, then move on to the next task. " +
      "Executor only.",
    // No promptSnippet / promptGuidelines: only the active Executor role
    // section declares this tool's usage to the model.
    exposure: "model-only",
    executionMode: "sequential",
    parameters: TaskUpdateParameters,
    execute: async (
      _toolCallId: string,
      params: TaskUpdateParams,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: ExtensionToolContext,
    ): Promise<AgentToolResult<TaskUpdateResultDetails>> => {
      const deny = (reason: string): AgentToolResult<TaskUpdateResultDetails> =>
        result(
          `orchestrator_task_update: ${reason}`,
          { status: params.status, filesChanged: [], error: reason },
          true,
        );

      const state = runtime.getState();
      if (state.role !== "executor") {
        return deny(
          state.role === null
            ? "Orchestration is not active."
            : "Only the Executor reports task updates.",
        );
      }
      const run = runtime.taskRun;
      if (run === null) {
        return deny("no task run is active; work without task updates until the Planner hands off a plan with tasks.");
      }

      if (params.status === "running") {
        const outcome = applyTaskUpdate(run, { id: params.id, status: "running" });
        if (outcome.rejected !== undefined) return deny(outcome.rejected);
        const baseline = await captureBaseline(pi, ctx.cwd, signal);
        // The git probe above can take seconds; `off` / a session reset /
        // a role switch may have replaced or cleared the run meanwhile.
        // Only write the stale pre-await run back when it is still live.
        if (runtime.taskRun !== run || runtime.getState().role !== "executor") {
          return deny("this task run is no longer active; the running update was discarded");
        }
        runtime.taskRun = withBaselineOn(outcome.run, params.id, baseline);
        return result(`Task "${params.id}" is now running.`, {
          status: "running",
          filesChanged: [],
        });
      }

      const current = run.tasks.find((task) => task.id === params.id);
      const filesChanged = await computeFilesChanged(pi, ctx.cwd, current?.baseline, signal);
      // Same cross-await guard as the running branch: do not resurrect a run
      // that was replaced or cleared while the git probes were in flight.
      if (runtime.taskRun !== run || runtime.getState().role !== "executor") {
        return deny("this task run is no longer active; the update was discarded");
      }
      const update: TaskUpdate =
        params.status === "completed"
          ? {
              id: params.id,
              status: "completed",
              ...(params.summary !== undefined ? { summary: params.summary } : {}),
              ...(params.verifyPassed !== undefined ? { verifyPassed: params.verifyPassed } : {}),
              filesChanged,
            }
          : {
              id: params.id,
              status: "failed",
              error: params.error ?? "task failed",
              ...(params.summary !== undefined ? { summary: params.summary } : {}),
              filesChanged,
            };
      const outcome = applyTaskUpdate(run, update);
      if (outcome.rejected !== undefined) return deny(outcome.rejected);
      runtime.taskRun = outcome.run;

      const tail =
        filesChanged.length === 0
          ? "no files changed"
          : `files changed: ${filesChanged.join(", ")}`;
      return result(`Task "${params.id}" ${params.status} (${tail}).`, {
        status: params.status,
        filesChanged,
      });
    },
  };
}
