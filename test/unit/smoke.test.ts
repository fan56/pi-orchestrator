import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fixtureValue } from "./fixture.ts";
// @ts-ignore pure ESM helper, no declaration file needed at runtime
import { resolveDurableCliEntry, smokeRpcArgs } from "../../scripts/host-resolver.mjs";

// Compile-time check that the host type resolves; type-only import is erased at runtime.
function acceptsExtensionApi(_api: ExtensionAPI): void {}

test("import type and relative .ts imports run directly under node --test", () => {
  assert.equal(typeof acceptsExtensionApi, "function");
  assert.equal(fixtureValue(), 42);
});

/** Fresh temp package dir with the given package.json body; caller removes it. */
function makeTempPkg(packageJson: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-orchestrator-host-resolver-"));
  writeFileSync(join(dir, "package.json"), packageJson);
  return dir;
}

test("resolveDurableCliEntry prefers the package bin entry over bundle/cli.js", () => {
  const dir = makeTempPkg(JSON.stringify({ name: "@aiwayds/pi-durable-tui", bin: { "pi-durable-tui": "./pi-durable-tui" } }));
  writeFileSync(join(dir, "pi-durable-tui"), "#!/usr/bin/env node\n");
  mkdirSync(join(dir, "bundle"));
  writeFileSync(join(dir, "bundle", "cli.js"), "export {};\n");
  try {
    assert.equal(resolveDurableCliEntry(dir), join(dir, "pi-durable-tui"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveDurableCliEntry supports the string bin form", () => {
  const dir = makeTempPkg(JSON.stringify({ name: "@aiwayds/pi-durable-tui", bin: "./pi-durable-tui" }));
  writeFileSync(join(dir, "pi-durable-tui"), "#!/usr/bin/env node\n");
  try {
    assert.equal(resolveDurableCliEntry(dir), join(dir, "pi-durable-tui"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveDurableCliEntry falls back to bundle/cli.js without a resolvable bin", () => {
  // Declared bin entry that does not exist on disk must fall through.
  const withMissingBin = makeTempPkg(JSON.stringify({ name: "@aiwayds/pi-durable-tui", bin: { "pi-durable-tui": "./missing.js" } }));
  mkdirSync(join(withMissingBin, "bundle"));
  writeFileSync(join(withMissingBin, "bundle", "cli.js"), "export {};\n");
  const withoutBin = mkdtempSync(join(tmpdir(), "pi-orchestrator-host-resolver-"));
  mkdirSync(join(withoutBin, "bundle"));
  writeFileSync(join(withoutBin, "bundle", "cli.js"), "export {};\n");
  try {
    assert.equal(resolveDurableCliEntry(withMissingBin), join(withMissingBin, "bundle", "cli.js"));
    assert.equal(resolveDurableCliEntry(withoutBin), join(withoutBin, "bundle", "cli.js"));
  } finally {
    rmSync(withMissingBin, { recursive: true, force: true });
    rmSync(withoutBin, { recursive: true, force: true });
  }
});

test("resolveDurableCliEntry throws when neither bin nor bundle/cli.js exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-orchestrator-host-resolver-"));
  try {
    assert.throws(() => resolveDurableCliEntry(dir), /pi-durable-tui/);
    assert.throws(() => resolveDurableCliEntry(""), /requires a package directory/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("smokeRpcArgs appends --no-session only for the upstream host", () => {
  const upstream = smokeRpcArgs("/ext", [], { durable: false });
  assert.ok(upstream.includes("--no-session"), `upstream args: ${JSON.stringify(upstream)}`);
  const durable = smokeRpcArgs("/ext", [], { durable: true });
  assert.ok(!durable.includes("--no-session"), `durable args: ${JSON.stringify(durable)}`);
  for (const args of [upstream, durable]) {
    assert.deepEqual(args.slice(-2), ["--mode", "rpc"]);
    assert.deepEqual(args.slice(0, 2), ["-e", "/ext"]);
  }
  assert.deepEqual(
    smokeRpcArgs("/ext", ["/sibling-a", "/sibling-b"], { durable: true }).slice(2, 6),
    ["-e", "/sibling-a", "-e", "/sibling-b"],
  );
});
