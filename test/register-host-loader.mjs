/**
 * Test-only ESM loader: resolve Pi host bare specifiers to the locally
 * installed pi-coding-agent package, without ever installing any
 * `@earendil-works/*` or `typebox` package into this project's node_modules.
 *
 * Loaded via `node --import ./test/register-host-loader.mjs --test ...`.
 * Only exact bare specifiers are redirected: subpath imports inside the real
 * host files (e.g. `typebox/compile`, `@earendil-works/pi-ai/compat`) keep
 * using Node's normal resolution from their real on-disk location, where the
 * host's own nested node_modules provides them.
 *
 * The package root and its dependencies are discovered by
 * `../scripts/host-resolver.mjs` (env override, npm global root, or PATH),
 * supporting both nested and hoisted node_modules layouts.
 */

import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveHostDepDir, resolveHostPkgDir } from "../scripts/host-resolver.mjs";

const pkgDir = resolveHostPkgDir();

/** Bare specifier -> resolved host file (absolute path). */
const HOST_ENTRIES = new Map([
  ["@earendil-works/pi-coding-agent", join(pkgDir, "dist/index.js")],
  [
    "@earendil-works/pi-tui",
    join(resolveHostDepDir(pkgDir, "@earendil-works/pi-tui"), "dist/index.js"),
  ],
  [
    "@earendil-works/pi-ai",
    join(resolveHostDepDir(pkgDir, "@earendil-works/pi-ai"), "dist/index.js"),
  ],
  [
    "@earendil-works/pi-agent-core",
    join(resolveHostDepDir(pkgDir, "@earendil-works/pi-agent-core"), "dist/index.js"),
  ],
  ["typebox", join(resolveHostDepDir(pkgDir, "typebox"), "build/index.mjs")],
]);

function hostEntry(specifier) {
  const file = HOST_ENTRIES.get(specifier);
  if (file === undefined) return null;
  if (!existsSync(file)) {
    throw new Error(
      `[register-host-loader] ${specifier} resolves to missing file ${file}. ` +
        `Set PI_CODING_AGENT_PKG_DIR to a valid pi-coding-agent package directory.`,
    );
  }
  return file;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const entry = hostEntry(specifier);
    if (entry === null) return nextResolve(specifier, context);
    return { url: pathToFileURL(entry).href, shortCircuit: true };
  },
});
