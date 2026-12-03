/**
 * Pure, zero-dependency policy for the `git_inspect` built-in tool.
 *
 * This module only decides what is allowed and how an argv is assembled; it
 * never touches the filesystem, spawns a process, or imports Pi/Node runtime
 * modules. `src/tools/git-inspect.ts` owns the actual `pi.exec()` call and the
 * workspace containment check (`realpath`).
 *
 * Threat model: the model supplies an argv array (never a shell string). The
 * dangerous seams are (a) a leading global git option such as `-c`/`-C`,
 * (b) flags that make git load an external program (`--ext-diff`, `--textconv`,
 * `--output`, `-O`, `--config-env`, ...), (c) path arguments that escape the
 * workspace via `/`, `\`, `~`, or a `..` segment, and (d) `git branch`
 * positional arguments that create/rename/copy/delete a branch.
 */

/** Read-only git subcommands. `whatchanged` shares the log machinery and is in DIFF_SUBCOMMANDS. */
export const READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "describe",
  "shortlog",
  "cat-file",
  "for-each-ref",
  "whatchanged",
  "branch",
]);

/** Subcommands whose diff machinery can be pointed at an external program. */
export const DIFF_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "diff",
  "show",
  "log",
  "whatchanged",
]);

/** Hard cap on the model-supplied argv length (see architecture §5.3). */
export const GIT_INSPECT_MAX_ARGS = 32;

/**
 * A `..` segment anywhere (start, or after a POSIX/Windows separator, a git
 * rev/pathspec `:`, or a pathspec magic closing `)`), while allowing ordinary
 * relative slashes such as `src/core/fold.ts` and refs such as
 * `origin/main:index.ts`. Blocks `HEAD:../secret`, `:../secret` and
 * `:(literal)../secret`.
 */
export const PATH_ESCAPE_PATTERN = /(?:^|[\\/:)])\.\.(?:[\\/]|$)/;

/** Pathspec magic (`:/`, `:(glob)/`, `:(literal)~`, ...) pointing to an absolute/home path. */
export const PATHSPEC_ABSOLUTE_PATTERN = /^:(?:\([^)]*\))?(?:[\\/]|~)/;

/** A `file://` URL must never be interpreted as a path. */
export const FILE_URL_PATTERN = /^file:\/\//i;

/** Flags that write files, change configuration resolution, or load a helper program. */
export const FORBIDDEN_ARG_PATTERNS: readonly RegExp[] = [
  /^--config-env(=|$)/,
  /^--exec-path(=|$)/,
  /^--output(=|$)/,
  /^-O/,
  /^--open/,
  /^--ext-diff$/,
  /^--textconv$/,
  /^--filters(=|$)/,
  /^--contents(=|$)/,
  /^--no-index$/,
  /^--exclude-from(=|$)/,
  /^--exclude-per-directory(=|$)/,
  /^--git-dir(=|$)/,
  /^--work-tree(=|$)/,
  /^--pathspec-from-file(=|$)/,
  /^--pathspec-file-nul$/,
  /^--mailmap(=|$)/,
  /^--use-mailmap$/,
  /^-X/,
  FILE_URL_PATTERN,
];

/** `git branch` read-only listing flags; anything else is a mutation. */
const BRANCH_LISTING_FLAGS: ReadonlySet<string> = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "--show-current",
  "--list",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format",
  "--abbrev",
  "--no-color",
]);

/**
 * P2-2: bare read-only flags that consume the NEXT argument as their value.
 * Without this, `git branch --contains HEAD` misreads `HEAD` as a branch name.
 */
const BRANCH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format",
  "--abbrev",
]);

/** `git branch` read-only flags that take an attached `=<value>`. */
const BRANCH_VALUE_PREFIXES: readonly string[] = [
  "--contains=",
  "--no-contains=",
  "--merged=",
  "--no-merged=",
  "--points-at=",
  "--sort=",
  "--format=",
  "--abbrev=",
  "--list=",
];

/** `git cat-file` read-only modes. `--filters`/`--textconv` are never accepted. */
const CAT_FILE_MODES: ReadonlySet<string> = new Set(["-p", "-t", "-s", "--batch-check"]);

function pointsOutsideRepo(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    value.startsWith("~") ||
    PATH_ESCAPE_PATTERN.test(value) ||
    PATHSPEC_ABSOLUTE_PATTERN.test(value) ||
    FILE_URL_PATTERN.test(value)
  );
}

function branchDenial(args: readonly string[]): string | undefined {
  const rest = args.slice(1);
  // Compute once so the pattern may precede or follow `--list`.
  const hasList = rest.some((arg) => arg === "--list" || arg.startsWith("--list="));
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] as string;
    if (arg.startsWith("-")) {
      const isListingFlag =
        BRANCH_LISTING_FLAGS.has(arg) || BRANCH_VALUE_PREFIXES.some((prefix) => arg.startsWith(prefix));
      if (!isListingFlag) {
        return `"git branch ${arg}" is not a read-only listing flag; mutations (-d/-D/-m/-M/-c/-C/-f, --delete/--move/--copy/--edit-description/--set-upstream-to/--unset-upstream) are not allowed`;
      }
      // Consume the ref/format that belongs to a bare value-taking flag.
      if (BRANCH_VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    if (!hasList) {
      return `"git branch ${arg}" would create or rename a branch; pass --list for a positional ref pattern`;
    }
  }
  return undefined;
}

/**
 * Validate a model-supplied git argv. Returns a short English denial reason,
 * or `undefined` when the argv is safe to execute.
 */
export function validateGitArgs(args: readonly string[]): string | undefined {
  if (args.length === 0) {
    return 'args must start with a git subcommand such as "status"';
  }
  if (args.length > GIT_INSPECT_MAX_ARGS) {
    return `args is limited to ${GIT_INSPECT_MAX_ARGS} elements`;
  }

  const sub = args[0] as string;
  if (sub.startsWith("-")) {
    return 'put the subcommand first (e.g. ["status", "--short"]); global flags such as -c/-C/--git-dir/--work-tree are not accepted';
  }

  if (sub === "branch") {
    const denial = branchDenial(args);
    if (denial !== undefined) {
      return denial;
    }
  } else if (!READ_ONLY_SUBCOMMANDS.has(sub)) {
    return `"git ${sub}" is not read-only. Read-only: ${[...READ_ONLY_SUBCOMMANDS].join(", ")}`;
  }

  for (const arg of args) {
    const forbidden = FORBIDDEN_ARG_PATTERNS.find((pattern) => pattern.test(arg));
    if (forbidden !== undefined) {
      return `"${arg}" writes files, changes config, or loads a helper program; not allowed`;
    }
  }

  for (const arg of args) {
    // `--opt=<value>` carries a path even though the token starts with `-`.
    const equals = arg.indexOf("=");
    const candidate = arg.startsWith("-") && equals !== -1 ? arg.slice(equals + 1) : arg;
    if (candidate !== "" && pointsOutsideRepo(candidate)) {
      return `"${arg}" points outside the repository; path arguments must be relative and stay inside it`;
    }
  }

  if (sub === "cat-file") {
    const mode = args.at(1);
    // `--batch-check=<format>` is accepted; bare `--filters`/`--textconv` are
    // already rejected above and also fail this whitelist.
    const ok = mode !== undefined && (CAT_FILE_MODES.has(mode) || mode.startsWith("--batch-check="));
    if (!ok) {
      return "git cat-file is limited to -p, -t, -s, and --batch-check (--filters/--textconv are not allowed)";
    }
  }

  return undefined;
}

/** 16 high-risk environment variables removed before git is started. */
export const ENV_UNSET_VARIABLES: readonly string[] = [
  "GIT_EXTERNAL_DIFF",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_EXEC_PATH",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_DIFF_OPTS",
];

/** Safe assignments injected after the `-u` flags. */
export const GIT_ENV_ASSIGNMENTS: readonly string[] = [
  "GIT_OPTIONAL_LOCKS=0",
  "GIT_TERMINAL_PROMPT=0",
  "GIT_PAGER=cat",
  "PAGER=cat",
  "NO_COLOR=1",
];

/** git-level hardening applied by the caller after the validated subcommand. */
export const GIT_HARDENING_FLAGS: readonly string[] = [
  "-c",
  "core.fsmonitor=",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.pager=cat",
  "-c",
  "color.ui=never",
  "-c",
  "credential.helper=",
  "-c",
  "diff.external=",
  "-c",
  "core.sshCommand=false",
  "-c",
  "protocol.ext.allow=never",
  "--no-pager",
];

/** Diff flags that must override any repository-configured external diff / textconv. */
export const DIFF_SAFETY_FLAGS: readonly string[] = ["--no-ext-diff", "--no-textconv"];

/** Arguments that follow `/usr/bin/env` and precede the git executable. */
export function buildEnvArgs(): string[] {
  const args: string[] = [];
  for (const name of ENV_UNSET_VARIABLES) {
    args.push("-u", name);
  }
  args.push(...GIT_ENV_ASSIGNMENTS);
  return args;
}

/**
 * Complete argv for `pi.exec("/usr/bin/env", buildGitExecArgs(gitBin, sub, rest), ...)`.
 * The caller must run `validateGitArgs([sub, ...rest])` first.
 */
export function buildGitExecArgs(gitBin: string, sub: string, rest: readonly string[]): string[] {
  return [
    ...buildEnvArgs(),
    gitBin,
    ...GIT_HARDENING_FLAGS,
    sub,
    ...(DIFF_SUBCOMMANDS.has(sub) ? DIFF_SAFETY_FLAGS : []),
    ...rest,
  ];
}

/** `maxBuffer` passed to `pi.exec()`; output beyond this is killed by the host. */
export const GIT_INSPECT_MAX_BUFFER = 512 * 1024;

export const MAX_STDOUT_CHARS = 64_000;
export const MAX_STDERR_CHARS = 8_000;
export const OUTPUT_TRUNCATION_NOTICE = "[Output truncated]";

export interface GitOutputTrimResult {
  /** Trimmed stdout; when truncated, `[Output truncated]` is appended. */
  readonly stdout: string;
  /** Trimmed stderr (no notice appended). */
  readonly stderr: string;
  readonly truncated: boolean;
  /** Exactly `[Output truncated]` when anything was trimmed, otherwise `""`. */
  readonly notice: string;
}

/** Trim captured output to the documented char budgets and mark truncation explicitly. */
export function truncateGitOutput(stdout: string, stderr: string): GitOutputTrimResult {
  const stdoutOver = stdout.length > MAX_STDOUT_CHARS;
  const stderrOver = stderr.length > MAX_STDERR_CHARS;
  const truncated = stdoutOver || stderrOver;
  const notice = truncated ? OUTPUT_TRUNCATION_NOTICE : "";
  const trimmedStdout = stdoutOver ? stdout.slice(0, MAX_STDOUT_CHARS) : stdout;
  const trimmedStderr = stderrOver ? stderr.slice(0, MAX_STDERR_CHARS) : stderr;
  return {
    stdout: truncated ? `${trimmedStdout}\n${notice}` : trimmedStdout,
    stderr: trimmedStderr,
    truncated,
    notice,
  };
}
