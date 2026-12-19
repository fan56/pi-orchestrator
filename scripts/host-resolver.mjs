/**
 * Cross-platform resolver for the locally installed Pi coding-agent host.
 *
 * Pure Node ESM, zero third-party dependencies. Shared by the typecheck
 * driver, the test-only module loader and the smoke harness, so every entry
 * point agrees on where the host package (and its dependencies) live.
 *
 * Search order for the host package:
 *   1. `PI_CODING_AGENT_PKG_DIR` (fail fast when it is invalid)
 *   2. `npm root -g`
 *   3. the `pi` executable found in `PATH`, followed via realpath upwards
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

const HOST_PKG_NAME = "@earendil-works/pi-coding-agent";
const HOST_INDEX = join("dist", "index.js");
const PI_CLI = join("dist", "bundle", "cli.js");

function isHostPkgDir(dir) {
  return typeof dir === "string" && dir !== "" && existsSync(join(dir, HOST_INDEX));
}

function packageNameAt(dir) {
  try {
    const raw = readFileSync(join(dir, "package.json"), "utf8");
    return JSON.parse(raw).name;
  } catch {
    return undefined;
  }
}

/** Resolve the installed `@earendil-works/pi-coding-agent` package directory. */
export function resolveHostPkgDir() {
  const explicit = process.env.PI_CODING_AGENT_PKG_DIR;
  if (explicit !== undefined && explicit !== "") {
    if (!isHostPkgDir(explicit)) {
      throw new Error(
        `[host-resolver] PI_CODING_AGENT_PKG_DIR is set to ${explicit}, but ` +
          `${join(explicit, HOST_INDEX)} does not exist. ` +
          "Set it to a valid @earendil-works/pi-coding-agent package directory.",
      );
    }
    return explicit;
  }

  try {
    const globalRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    if (globalRoot !== "") {
      const candidate = join(globalRoot, HOST_PKG_NAME);
      if (isHostPkgDir(candidate)) return candidate;
    }
  } catch {
    // npm is optional; fall through to PATH discovery.
  }

  const cliNames = process.platform === "win32"
    ? ["pi.cmd", "pi.exe", "pi"]
    : ["pi"];
  for (const pathEntry of (process.env.PATH ?? "").split(delimiter)) {
    const dir = pathEntry.replace(/^"|"$/g, "").trim();
    if (dir === "") continue;
    for (const cliName of cliNames) {
      const cli = join(dir, cliName);
      if (!existsSync(cli)) continue;
      let real;
      try {
        real = realpathSync(cli);
      } catch {
        continue;
      }
      let current = dirname(real);
      for (;;) {
        if (isHostPkgDir(current) && packageNameAt(current) === HOST_PKG_NAME) {
          return current;
        }
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
    }
  }

  throw new Error(
    `[host-resolver] Cannot locate ${HOST_PKG_NAME}. ` +
      `Install it (npm install -g ${HOST_PKG_NAME}) or set PI_CODING_AGENT_PKG_DIR ` +
      "to its package directory.",
  );
}

/**
 * Locate a dependency of the host package, supporting both the nested
 * (`<pkg>/node_modules/<dep>`) and hoisted (`<ancestor>/node_modules/<dep>`)
 * npm layouts. Deliberately does not use `createRequire().resolve()`: several
 * host dependencies do not export `./package.json`.
 */
export function resolveHostDepDir(pkgDir, depName) {
  if (typeof pkgDir !== "string" || pkgDir === "") {
    throw new Error("[host-resolver] resolveHostDepDir requires a host package directory.");
  }
  if (typeof depName !== "string" || depName === "") {
    throw new Error("[host-resolver] resolveHostDepDir requires a dependency name.");
  }

  const nested = join(pkgDir, "node_modules", depName);
  if (existsSync(nested)) return nested;

  let current = dirname(pkgDir);
  for (;;) {
    const candidate = join(current, "node_modules", depName);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  throw new Error(
    `[host-resolver] Cannot locate host dependency ${depName} from ${pkgDir}. ` +
      "Checked nested and hoisted node_modules layouts.",
  );
}

/** Resolve and verify the Pi CLI entry script inside the host package. */
export function resolvePiCliEntry(pkgDir) {
  const entry = join(pkgDir, PI_CLI);
  if (!existsSync(entry)) {
    throw new Error(`[host-resolver] Pi CLI entry does not exist: ${entry}.`);
  }
  return entry;
}

const DURABLE_PKG_NAME = "@aiwayds/pi-durable-tui";
const DURABLE_BUNDLE_CLI = join("bundle", "cli.js");

/**
 * Resolve the `pi-durable-tui` CLI entry script inside its package directory.
 * Prefers the package `bin` entry and falls back to the conventional
 * `bundle/cli.js` self-contained bundle. Deliberately does not touch
 * `isHostPkgDir` / `HOST_DECLARATION_MAP`: the durable host is only ever a
 * spawn target, never a module/type provider.
 */
export function resolveDurableCliEntry(pkgDir) {
  if (typeof pkgDir !== "string" || pkgDir === "") {
    throw new Error("[host-resolver] resolveDurableCliEntry requires a package directory.");
  }
  try {
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    const bin = typeof pkg?.bin === "string"
      ? pkg.bin
      : pkg?.bin?.[DURABLE_PKG_NAME] ?? Object.values(pkg?.bin ?? {})[0];
    if (typeof bin === "string" && bin !== "") {
      const entry = join(pkgDir, bin);
      if (existsSync(entry)) return entry;
    }
  } catch {
    // Missing or unreadable package.json: fall through to the bundle path.
  }
  const fallback = join(pkgDir, DURABLE_BUNDLE_CLI);
  if (!existsSync(fallback)) {
    throw new Error(
      `[host-resolver] Cannot resolve a ${DURABLE_PKG_NAME} CLI entry in ${pkgDir}. ` +
        `Expected a package "bin" entry or ${DURABLE_BUNDLE_CLI}.`,
    );
  }
  return fallback;
}

/**
 * CLI arguments for a smoke `--mode rpc` run against a host CLI entry.
 * `--no-session` is appended only for the upstream host: the durable host
 * always persists a session, so the smoke harness isolates it through a
 * temporary `PI_CODING_AGENT_DIR` instead of relying on that flag.
 */
export function smokeRpcArgs(extDir, extraExtensions, { durable = false } = {}) {
  return [
    "-e", extDir,
    ...extraExtensions.flatMap((path) => ["-e", path]),
    ...(durable ? [] : ["--no-session"]),
    "--mode", "rpc",
  ];
}

/**
 * The five host declaration files. The per-package tails (`dist/index.d.ts`,
 * `build/index.d.mts`) mirror the exact relative subpaths previously hard-coded
 * in tsconfig.json; only the package roots are resolved dynamically.
 */
export function HOST_DECLARATION_MAP(pkgDir) {
  return {
    "@earendil-works/pi-coding-agent": join(pkgDir, "dist/index.d.ts"),
    "@earendil-works/pi-tui": join(
      resolveHostDepDir(pkgDir, "@earendil-works/pi-tui"),
      "dist/index.d.ts",
    ),
    "@earendil-works/pi-ai": join(
      resolveHostDepDir(pkgDir, "@earendil-works/pi-ai"),
      "dist/index.d.ts",
    ),
    "@earendil-works/pi-agent-core": join(
      resolveHostDepDir(pkgDir, "@earendil-works/pi-agent-core"),
      "dist/index.d.ts",
    ),
    typebox: join(resolveHostDepDir(pkgDir, "typebox"), "build/index.d.mts"),
  };
}
