import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fixtureValue } from "./fixture.ts";

// Compile-time check that the host type resolves; type-only import is erased at runtime.
function acceptsExtensionApi(_api: ExtensionAPI): void {}

test("import type and relative .ts imports run directly under node --test", () => {
  assert.equal(typeof acceptsExtensionApi, "function");
  assert.equal(fixtureValue(), 42);
});
