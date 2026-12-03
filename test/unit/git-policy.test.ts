import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildEnvArgs,
  buildGitExecArgs,
  DIFF_SAFETY_FLAGS,
  DIFF_SUBCOMMANDS,
  ENV_UNSET_VARIABLES,
  GIT_ENV_ASSIGNMENTS,
  GIT_HARDENING_FLAGS,
  GIT_INSPECT_MAX_ARGS,
  GIT_INSPECT_MAX_BUFFER,
  MAX_STDERR_CHARS,
  MAX_STDOUT_CHARS,
  OUTPUT_TRUNCATION_NOTICE,
  READ_ONLY_SUBCOMMANDS,
  truncateGitOutput,
  validateGitArgs,
} from "../../src/core/git-policy.ts";

describe("validateGitArgs - subcommand whitelist", () => {
  test("every read-only subcommand is accepted on its own", () => {
    const expected = [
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
    ];
    for (const sub of expected) {
      assert.equal(READ_ONLY_SUBCOMMANDS.has(sub), true, `${sub} must be whitelisted`);
      const sample = sub === "cat-file" ? ["cat-file", "-p", "HEAD"] : [sub];
      assert.equal(validateGitArgs(sample), undefined, `git ${sample.join(" ")} must be allowed`);
    }
    assert.equal(READ_ONLY_SUBCOMMANDS.size, expected.length);
  });

  test("write commands and grep/blame are rejected", () => {
    for (const sub of [
      "commit",
      "push",
      "pull",
      "checkout",
      "switch",
      "restore",
      "reset",
      "revert",
      "stash",
      "apply",
      "config",
      "gc",
      "clean",
      "grep",
      "blame",
      "evil",
    ]) {
      assert.match(String(validateGitArgs([sub])), /not read-only/, `git ${sub} must be denied`);
    }
  });

  test("empty argv and over-long argv are rejected", () => {
    assert.match(String(validateGitArgs([])), /must start with a git subcommand/);
    const atLimit = Array.from({ length: GIT_INSPECT_MAX_ARGS }, (_, i) => (i === 0 ? "status" : "HEAD"));
    assert.equal(validateGitArgs(atLimit), undefined);
    assert.match(
      String(validateGitArgs([...atLimit, "HEAD"])),
      /limited to 32 elements/,
    );
  });

  test("leading global git flags cannot replace the subcommand", () => {
    for (const args of [
      ["-c", "core.pager=sh", "status"],
      ["-C", "/tmp", "status"],
      ["--git-dir=/tmp", "status"],
      ["--work-tree=/tmp", "status"],
      ["--exec-path=/tmp", "status"],
      ["-c", "core.hooksPath=/tmp/hooks", "diff"],
    ]) {
      assert.match(String(validateGitArgs(args)), /global flags such as -c\/-C/, args.join(" "));
    }
  });
});

describe("validateGitArgs - git branch strict listing whitelist", () => {
  test("read-only listing flags are allowed", () => {
    for (const args of [
      ["branch"],
      ["branch", "-a"],
      ["branch", "--all"],
      ["branch", "-r"],
      ["branch", "--remotes"],
      ["branch", "-v"],
      ["branch", "-vv"],
      ["branch", "--verbose"],
      ["branch", "--show-current"],
      ["branch", "--list"],
      ["branch", "--list", "feat/*"],
      ["branch", "--contains=HEAD", "--no-color"],
      ["branch", "--no-contains=HEAD"],
      ["branch", "--merged=main"],
      ["branch", "--no-merged=main"],
      ["branch", "--points-at=HEAD"],
      ["branch", "--sort=-committerdate", "--format=%(refname)"],
      ["branch", "--abbrev=7", "--no-color"],
      ["branch", "--list", "feat/*", "--sort=refname"],
    ]) {
      assert.equal(validateGitArgs(args), undefined, args.join(" "));
    }
  });

  test("positional branch name without --list is blocked", () => {
    assert.match(String(validateGitArgs(["branch", "evil-name"])), /would create or rename a branch/);
    assert.match(String(validateGitArgs(["branch", "feat/*"])), /would create or rename a branch/);
  });

  test("bare value-taking branch flags consume their ref argument (P2-2)", () => {
    for (const args of [
      ["branch", "--contains", "HEAD"],
      ["branch", "--no-contains", "HEAD"],
      ["branch", "--merged", "main"],
      ["branch", "--no-merged", "main"],
      ["branch", "--points-at", "HEAD"],
      ["branch", "--sort", "committerdate"],
      ["branch", "--format", "%(refname)"],
      ["branch", "--abbrev", "7"],
      ["branch", "--list", "--contains", "HEAD"],
    ]) {
      assert.equal(validateGitArgs(args), undefined, args.join(" "));
    }
    assert.match(String(validateGitArgs(["branch", "--contains", "HEAD", "evil-name"])), /would create or rename a branch/);
  });

  test("all branch mutation flags are blocked", () => {
    for (const flag of [
      "-d",
      "-D",
      "-m",
      "-M",
      "-c",
      "-C",
      "-f",
      "--delete",
      "--move",
      "--copy",
      "--edit-description",
      "--set-upstream-to=origin/main",
      "--unset-upstream",
      "--force",
      "--list-evil",
    ]) {
      assert.match(String(validateGitArgs(["branch", flag, "victim"])), /not a read-only listing flag/, flag);
    }
  });
});

describe("validateGitArgs - cat-file modes", () => {
  test("only -p, -t, -s and --batch-check are allowed", () => {
    for (const args of [
      ["cat-file", "-p", "HEAD:index.ts"],
      ["cat-file", "-t", "HEAD"],
      ["cat-file", "-s", "HEAD"],
      ["cat-file", "--batch-check"],
      ["cat-file", "--batch-check=%(objectname)", "HEAD"],
    ]) {
      assert.equal(validateGitArgs(args), undefined, args.join(" "));
    }
  });

  test("--filters, --textconv and other modes are rejected", () => {
    for (const args of [
      ["cat-file", "--filters", "HEAD:index.ts"],
      ["cat-file", "--textconv", "HEAD:index.ts"],
      ["cat-file", "--filters=auto", "HEAD:index.ts"],
      ["cat-file", "-e", "HEAD"],
      ["cat-file"],
    ]) {
      assert.notEqual(validateGitArgs(args), undefined, args.join(" "));
    }
    assert.match(String(validateGitArgs(["cat-file", "--filters", "HEAD:index.ts"])), /writes files, changes config, or loads a helper program/);
  });
});

describe("validateGitArgs - path and argument hardening", () => {
  test("relative paths containing slashes and legal refs are allowed", () => {
    for (const args of [
      ["diff", "HEAD", "--", "src/core/fold.ts"],
      ["show", "origin/main:index.ts"],
      ["log", "--", "src/core/git-policy.ts"],
      ["diff", "HEAD~1"],
      ["ls-files", "src/core/*.ts"],
      ["status", "--short", "--", "test/unit/git-policy.test.ts"],
    ]) {
      assert.equal(validateGitArgs(args), undefined, args.join(" "));
    }
  });

  test("absolute paths, ~ prefixes and .. segments are rejected", () => {
    for (const args of [
      ["show", "/etc/passwd"],
      ["diff", "--", "/etc/passwd"],
      ["show", "~/foo"],
      ["diff", "../secret"],
      ["show", "src/../../secret"],
      ["ls-files", "src/.."],
      ["status", "--", "..\\secret"],
      ["diff", "\\windows\\secret"],
    ]) {
      assert.match(
        String(validateGitArgs(args)),
        /points outside the repository/,
        args.join(" "),
      );
    }
  });

  test("helper-loading and file-writing flags are rejected", () => {
    for (const flag of [
      "-O",
      "-Osh",
      "--open-files-in-pager=sh",
      "--output=/tmp/out",
      "--ext-diff",
      "--textconv",
      "--filters",
      "--contents=/etc/passwd",
      "--no-index",
      "--config-env=evil",
      "--exec-path=/tmp",
      "--exclude-from=/tmp/list",
      "--exclude-per-directory=.ignore",
      "--git-dir=/tmp/repo",
      "--work-tree=/tmp/repo",
    ]) {
      assert.match(String(validateGitArgs(["diff", flag])), /writes files, changes config, or loads a helper program/, flag);
    }
  });

  test("the --no-ext-diff/--no-textconv safety flags stay valid", () => {
    assert.equal(validateGitArgs(["diff", "--no-ext-diff", "--no-textconv"]), undefined);
  });

  test("new file-reading flags and file:// URLs are rejected (P0-4)", () => {
    for (const arg of [
      "--pathspec-from-file=/etc/passwd",
      "--pathspec-from-file",
      "--pathspec-file-nul",
      "--exclude-per-directory",
      "--mailmap=.mailmap",
      "--mailmap",
      "--use-mailmap",
      "-X/etc/passwd",
      "file:///etc/passwd",
    ]) {
      assert.notEqual(validateGitArgs(["status", arg]), undefined, arg);
      assert.notEqual(validateGitArgs(["ls-files", arg]), undefined, arg);
    }
    assert.match(
      String(validateGitArgs(["status", "--pathspec-from-file=/etc/passwd"])),
      /writes files, changes config, or loads a helper program/,
    );
    assert.match(String(validateGitArgs(["ls-files", "-X/etc/passwd"])), /loads a helper program/);
  });

  test("colon-prefixed and pathspec-magic escapes are rejected (P0-4)", () => {
    for (const arg of [
      "HEAD:../secret",
      ":../secret",
      ":(literal)../secret",
      ":/etc/passwd",
      ":(glob)/etc/passwd",
      ":(glob)~/secret",
    ]) {
      assert.match(String(validateGitArgs(["show", arg])), /points outside the repository/, arg);
    }
    // Values attached with `=` are checked too, even when the flag starts with `-`.
    assert.match(
      String(validateGitArgs(["branch", "--format=/etc/passwd"])),
      /points outside the repository/,
    );
    for (const args of [
      ["diff", "HEAD", "--", "src/core/fold.ts"],
      ["show", "origin/main:index.ts"],
      ["diff", "HEAD~1"],
    ]) {
      assert.equal(validateGitArgs(args), undefined, args.join(" "));
    }
  });
});

describe("hardened /usr/bin/env argv construction", () => {
  test("all 16 -u variables and the required assignments are present", () => {
    const envArgs = buildEnvArgs();
    assert.equal(ENV_UNSET_VARIABLES.length, 16);
    assert.equal(envArgs.length, ENV_UNSET_VARIABLES.length * 2 + GIT_ENV_ASSIGNMENTS.length);
    for (let i = 0; i < ENV_UNSET_VARIABLES.length; i += 1) {
      assert.equal(envArgs[i * 2], "-u");
      assert.equal(envArgs[i * 2 + 1], ENV_UNSET_VARIABLES[i]);
    }
    for (const name of [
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
    ]) {
      assert.ok(envArgs.includes(name), `missing -u ${name}`);
    }
    assert.ok(envArgs.includes("GIT_OPTIONAL_LOCKS=0"));
    assert.ok(envArgs.includes("GIT_TERMINAL_PROMPT=0"));
  });

  test("git hardening flags include the mandated -c entries and --no-pager", () => {
    const argv = buildGitExecArgs("/usr/bin/git", "status", ["--short"]);
    const joined = argv.join(" ");
    for (const token of [
      "core.hooksPath=/dev/null",
      "diff.external=",
      "core.sshCommand=false",
      "protocol.ext.allow=never",
      "--no-pager",
      "/usr/bin/git",
      "status",
      "--short",
    ]) {
      assert.ok(argv.includes(token), `missing ${token} in ${joined}`);
    }
    assert.deepEqual(GIT_HARDENING_FLAGS, [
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
    ]);
    assert.ok(argv.indexOf("/usr/bin/git") > argv.indexOf("GIT_DIFF_OPTS"));
    assert.ok(!argv.includes("--no-ext-diff"));
    assert.ok(!argv.includes("--no-textconv"));
  });

  test("DIFF_SUBCOMMANDS inject --no-ext-diff/--no-textconv only for diff machinery", () => {
    for (const sub of ["diff", "show", "log", "whatchanged"]) {
      assert.equal(DIFF_SUBCOMMANDS.has(sub), true);
      const argv = buildGitExecArgs("git", sub, ["HEAD"]);
      assert.ok(argv.includes("--no-ext-diff"), sub);
      assert.ok(argv.includes("--no-textconv"), sub);
    }
    assert.equal(DIFF_SUBCOMMANDS.size, 4);
    assert.deepEqual([...DIFF_SAFETY_FLAGS], ["--no-ext-diff", "--no-textconv"]);
    for (const sub of ["status", "rev-parse", "ls-files", "branch", "cat-file"]) {
      const argv = buildGitExecArgs("git", sub, ["HEAD"]);
      assert.ok(!argv.includes("--no-ext-diff"), sub);
      assert.ok(!argv.includes("--no-textconv"), sub);
    }
  });
});

describe("output truncation", () => {
  test("maxBuffer constant is 512 KiB", () => {
    assert.equal(GIT_INSPECT_MAX_BUFFER, 512 * 1024);
    assert.equal(MAX_STDOUT_CHARS, 64_000);
    assert.equal(MAX_STDERR_CHARS, 8_000);
    assert.equal(OUTPUT_TRUNCATION_NOTICE, "[Output truncated]");
  });

  test("short output is left untouched", () => {
    const result = truncateGitOutput("ok\n", "warning\n");
    assert.equal(result.stdout, "ok\n");
    assert.equal(result.stderr, "warning\n");
    assert.equal(result.truncated, false);
    assert.equal(result.notice, "");
  });

  test("stdout over 64,000 chars is trimmed and marked", () => {
    const result = truncateGitOutput("x".repeat(MAX_STDOUT_CHARS + 100), "");
    assert.equal(result.truncated, true);
    assert.equal(result.notice, "[Output truncated]");
    assert.ok(result.stdout.startsWith("x".repeat(MAX_STDOUT_CHARS)));
    assert.ok(result.stdout.includes("[Output truncated]"));
    assert.ok(result.stdout.length < MAX_STDOUT_CHARS + 100);
    assert.equal(result.stderr, "");
  });

  test("stderr over 8,000 chars is trimmed and marked", () => {
    const result = truncateGitOutput("ok", "e".repeat(MAX_STDERR_CHARS + 50));
    assert.equal(result.truncated, true);
    assert.equal(result.stderr.length, MAX_STDERR_CHARS);
    assert.ok(result.notice === "[Output truncated]");
    assert.ok(result.stdout.includes("[Output truncated]"));
  });

  test("both streams are trimmed independently", () => {
    const result = truncateGitOutput("o".repeat(MAX_STDOUT_CHARS + 1), "e".repeat(MAX_STDERR_CHARS + 1));
    assert.equal(result.truncated, true);
    assert.ok(result.stdout.includes("[Output truncated]"));
    assert.equal(result.stderr.length, MAX_STDERR_CHARS);
  });
});
