/**
 * `git_inspect` — the Planner's read-only view of repository state (WP-09,
 * architecture §5.3 item 2).
 *
 * The model supplies an argv array, never a shell string. `validateGitArgs()`
 * is the first gate; the executable is resolved from fixed absolute paths (or
 * falls back to `"git"`), and every invocation is hardened through
 * `/usr/bin/env -u ...` and git's own `-c` settings. `pi.exec()` owns timeout,
 * abort and the 512 KiB output cap.
 *
 * P1-2: a `maxBuffer` kill is reported as a normal, successful but truncated
 * result. Only an untruncated `killed` / non-zero exit is an error.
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
  OUTPUT_TRUNCATION_NOTICE,
  truncateGitOutput,
  validateGitArgs,
} from "../core/git-policy.ts";
import type { SessionRuntime } from "../runtime/session-runtime.ts";

const GitInspectParameters = Type.Object({
  args: Type.Array(Type.String(), {
    description:
      'Git subcommand and arguments with no shell syntax, e.g. ["status", "--short"] or ["diff", "--stat", "HEAD~1"].',
  }),
});

type GitInspectParams = Static<typeof GitInspectParameters>;

/** Fixed search order: the model never chooses the executable. */
const GIT_BINARIES: readonly string[] = [
  "/opt/homebrew/bin/git",
  "/usr/local/bin/git",
  "/usr/bin/git",
];
const ENV_BINARY = "/usr/bin/env";
const DEFAULT_TIMEOUT_MS = 15_000;
const FALLBACK_GIT = "git";

export interface GitInspectResultDetails {
  readonly exitCode: number;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly killed: boolean;
  /** Present when argv validation or execution itself failed. */
  readonly error?: string;
}

function result(
  text: string,
  details: GitInspectResultDetails,
  isError = false,
): AgentToolResult<GitInspectResultDetails> {
  return {
    content: [{ type: "text", text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

function render(stdout: string, stderr: string, markers: readonly string[]): string {
  let text = stdout;
  if (stderr !== "") text += `${text === "" ? "" : "\n"}[stderr]\n${stderr}`;
  for (const marker of markers) text += text === "" ? marker : `\n${marker}`;
  return text;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function createGitInspectTool(pi: ExtensionAPI, runtime: SessionRuntime): ToolDefinition {
  return {
    name: "git_inspect",
    label: "Git Inspect",
    description:
      "Inspect the repository with read-only git subcommands (argv array, no shell): " +
      "status, log, diff, show, rev-parse, ls-files, ls-tree, describe, shortlog, cat-file, for-each-ref, whatchanged and branch listing. " +
      "Cannot build, test, stage or commit.",
    // No promptSnippet / promptGuidelines: only the active Planner/Executor
    // role section declares this tool's usage to the model.
    exposure: "model-only",
    annotations: { readOnlyHint: true },
    parameters: GitInspectParameters,
    execute: async (
      _toolCallId: string,
      params: GitInspectParams,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: ExtensionToolContext,
    ): Promise<AgentToolResult<GitInspectResultDetails>> => {
      if (runtime.getState().role === null) {
        const denial = "git_inspect is only available while Orchestration is active.";
        return result(denial, {
          exitCode: -1,
          truncated: false,
          timedOut: false,
          aborted: false,
          killed: false,
          error: denial,
        }, true);
      }

      const denial = validateGitArgs(params.args);
      if (denial !== undefined) {
        return result(`git_inspect: ${denial}`, {
          exitCode: -1,
          truncated: false,
          timedOut: false,
          aborted: false,
          killed: false,
          error: denial,
        }, true);
      }

      const [sub, ...rest] = params.args as [string, ...string[]];
      let gitBin = FALLBACK_GIT;
      for (const candidate of GIT_BINARIES) {
        if (await isExecutable(candidate)) {
          gitBin = candidate;
          break;
        }
      }

      const hardened = buildGitExecArgs(gitBin, sub, rest);
      const envAvailable = await isExecutable(ENV_BINARY);
      const command = envAvailable ? ENV_BINARY : gitBin;
      const args = envAvailable ? hardened : hardened.slice(buildEnvArgs().length + 1);
      if (!envAvailable) {
        // R4 fallback: git itself still disables the dangerous config seams.
        ctx.ui.notify("git_inspect: /usr/bin/env unavailable; using direct git execution.", "warning");
      }

      let execResult;
      try {
        execResult = await pi.exec(command, args, {
          cwd: ctx.cwd,
          timeout: DEFAULT_TIMEOUT_MS,
          maxBuffer: GIT_INSPECT_MAX_BUFFER,
          signal,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return result(`git_inspect: ${reason}`, {
          exitCode: -1,
          truncated: false,
          timedOut: false,
          aborted: signal?.aborted === true,
          killed: false,
          error: reason,
        }, true);
      }

      const trimmed = truncateGitOutput(execResult.stdout, execResult.stderr);
      // P1-12: a `maxBuffer` kill can truncate without crossing the char
      // budgets; carry both flags and never lose the visible notice.
      const truncationMarkers: string[] =
        execResult.truncated && !trimmed.truncated ? [OUTPUT_TRUNCATION_NOTICE] : [];
      const detailsBase = {
        exitCode: execResult.code,
        truncated: execResult.truncated || trimmed.truncated,
        aborted: signal?.aborted === true,
        killed: execResult.killed,
      };

      // P1-2: a maxBuffer kill sets `truncated`; it is NOT a timeout, an abort
      // or a command failure, and must never count as an Executor tool failure.
      if (execResult.truncated) {
        return result(render(trimmed.stdout, trimmed.stderr, truncationMarkers), {
          ...detailsBase,
          timedOut: false,
        });
      }

      if (execResult.killed || execResult.code !== 0) {
        const aborted = detailsBase.aborted;
        const timedOut = execResult.killed && !aborted;
        const markers: string[] = [...truncationMarkers];
        if (aborted) markers.push("[aborted]");
        else if (timedOut) markers.push("[timed out]");
        markers.push(`[exit code: ${execResult.code}]`);
        return result(render(trimmed.stdout, trimmed.stderr, markers), {
          ...detailsBase,
          timedOut,
          error: aborted ? "aborted" : timedOut ? "timed out" : "non-zero exit code",
        }, true);
      }

      return result(render(trimmed.stdout, trimmed.stderr, truncationMarkers), {
        ...detailsBase,
        timedOut: false,
      });
    },
  };
}
