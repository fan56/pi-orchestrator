/**
 * Typecheck driver: build a throwaway tsconfig whose `paths` point at the
 * locally installed Pi host declarations, then run the repository's tsc.
 * The base tsconfig intentionally contains no machine-specific paths.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HOST_DECLARATION_MAP, resolveHostPkgDir } from "./host-resolver.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkgDir = resolveHostPkgDir();
const paths = Object.fromEntries(
  Object.entries(HOST_DECLARATION_MAP(pkgDir)).map(([specifier, file]) => [specifier, [file]]),
);

const tmpDir = mkdtempSync(join(tmpdir(), "pi-orchestrator-tsc-"));
try {
  const tmpTsconfig = join(tmpDir, "tsconfig.json");
  writeFileSync(
    tmpTsconfig,
    `${JSON.stringify(
      {
        extends: join(REPO_ROOT, "tsconfig.json"),
        compilerOptions: {
          // Host declarations are resolved from the installed package above;
          // typeRoots is explicit so ambient @types are still found (TS2688).
          paths,
          typeRoots: [join(REPO_ROOT, "node_modules/@types")],
        },
        include: [
          join(REPO_ROOT, "index.ts"),
          join(REPO_ROOT, "src/**/*.ts"),
          join(REPO_ROOT, "test/**/*.ts"),
        ],
      },
      null,
      2,
    )}\n`,
  );

  const result = spawnSync(join(REPO_ROOT, "node_modules/.bin/tsc"), ["-p", tmpTsconfig, "--noEmit"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
