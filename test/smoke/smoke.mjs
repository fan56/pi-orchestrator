#!/usr/bin/env node
/**
 * WP-16 — local, zero-cost self-verification of `@aiwayds/pi-orchestrator`
 * against the REAL machine installation of `@earendil-works/pi-coding-agent@1.5.2`.
 *
 * Run: node test/smoke/smoke.mjs
 *
 * With `PI_SMOKE_HOST_BIN=<host CLI entry|package dir>` set, Proof A runs the
 * durable variant against that host (e.g. pi-durable-tui) instead of the
 * upstream CLI; `--no-session` is upstream-only and the durable host is
 * isolated through a temporary `PI_CODING_AGENT_DIR`.
 *
 * Three independent proofs:
 *   A. Real `pi --mode rpc`: extension load, model/command catalog, sibling
 *      coexistence, `/orchestrator status`, `/orchestrator off` no-op.
 *   B. Real `createAgentSession()` end-to-end orchestration loop driven by a
 *      deterministic in-process `streamSimple` stub (no network, no API cost):
 *      ISO timestamps, review round, ask backfill, guardrail classification,
 *      config degradation and non-TUI timer absence.
 *   C. Real interactive PTY smoke in both `fullscreen` and `regular` modes,
 *      driven by a locally registered stub provider: dock 0 -> 1 rows,
 *      deferred activation, real tool renderer updates, Alt+O, resize and
 *      clean exit without uncaught exceptions.
 *
 * HARD ISOLATION: every temporary config, session, git repo and PTY agent dir
 * lives under one `os.tmpdir()` directory created here and removed on exit.
 * Nothing under the user's real `~/.pi/agent`, the host installation, `src/`,
 * `index.ts` or `test/integration/` is ever written to.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import {
  resolveDurableCliEntry,
  resolveHostDepDir,
  resolveHostPkgDir,
  resolvePiCliEntry,
  smokeRpcArgs,
} from "../../scripts/host-resolver.mjs";

const REPO = resolve(import.meta.dirname, "../..");
// Extension root, overridable when smoke-testing an installed copy.
const EXT_DIR = process.env.PI_SMOKE_EXT_DIR || REPO;
const PI = process.execPath;

// ---------------------------------------------------------------------------
// WP-13a tail-state role detection
// ---------------------------------------------------------------------------
// The system-prompt section is a byte-invariant static text
// (`staticOrchestratorPrompt()` in src/core/prompts.ts) that merely quotes
// `<orchestrator-state role="executor">` as sample text; the live role rides
// the tail `<orchestrator-state role="...">` notice appended to the anchor
// user message. Detection therefore scans NON-system messages only and takes
// the LAST notice (the latest notice wins).

const ROLE_TAG_RE = /<orchestrator-state role="(planner|executor)"/g;

function messageText(message) {
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("");
  }
  return "";
}

/** Role of the latest tail `<orchestrator-state>` notice in a message list ("planner" / "executor" / null). */
function tailStateRole(messages) {
  let role = null;
  for (const message of messages ?? []) {
    if (message?.role === "system") continue;
    for (const match of messageText(message).matchAll(ROLE_TAG_RE)) role = match[1];
  }
  return role;
}

/** Text of the latest complete tail `<orchestrator-state>` notice in a message list, or "". */
function tailStateNotice(messages) {
  let notice = "";
  for (const message of messages ?? []) {
    if (message?.role === "system") continue;
    for (const match of messageText(message).matchAll(/<orchestrator-state[\s\S]*?<\/orchestrator-state>/g)) {
      notice = match[0];
    }
  }
  return notice;
}
let HOST_PKG;
let PI_ENTRY;
try {
  HOST_PKG = resolveHostPkgDir();
  PI_ENTRY = resolvePiCliEntry(HOST_PKG);
} catch (error) {
  process.stdout.write(`SKIP: real pi installation not found (${error?.message ?? error})\n`);
  process.exit(2);
}
// Optional sibling coexistence fixtures; A5-A7 are skipped when unset.
const SIBLINGS = (process.env.PI_SMOKE_SIBLINGS ?? "")
  .split(/[,:]/)
  .map((entry) => entry.trim())
  .filter(Boolean);

// Optional non-upstream host (C-04): PI_SMOKE_HOST_BIN points at the host CLI
// entry script (still executed with node) or at a host package directory
// (resolved through resolveDurableCliEntry). When set, Proof A runs the
// durable variant against that host; Proof C is skipped because its stub
// provider registers classes imported from the upstream pi-ai dist.
function resolveSmokeHostBin(value) {
  let stat;
  try {
    stat = statSync(value);
  } catch {
    // Treated as neither file nor directory below.
  }
  if (stat?.isFile()) return resolve(value);
  if (stat?.isDirectory()) return resolveDurableCliEntry(resolve(value));
  throw new Error(
    `[smoke] PI_SMOKE_HOST_BIN is set to ${value}, but it is neither an existing file nor a directory.`,
  );
}
let DURABLE_ENTRY;
if (process.env.PI_SMOKE_HOST_BIN !== undefined && process.env.PI_SMOKE_HOST_BIN !== "") {
  DURABLE_ENTRY = resolveSmokeHostBin(process.env.PI_SMOKE_HOST_BIN);
}
const DURABLE_HOST = DURABLE_ENTRY !== undefined;

const ROOT = mkdtempSync(join(tmpdir(), "pi-orchestrator-smoke-"));
process.on("exit", () => {
  try {
    rmSync(ROOT, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of our own temp tree only.
  }
});

// The in-process SDK resolves config from PI_CODING_AGENT_DIR. Point it at our
// private temp tree BEFORE any dynamic import of the extension modules.
process.env.PI_CODING_AGENT_DIR = join(ROOT, "inprocess-agent");

// Reuse the repository's public test loader: map Pi host bare specifiers to
// the real global installation without installing host packages locally.
const HOST_ENTRIES = new Map([
  ["@earendil-works/pi-coding-agent", join(HOST_PKG, "dist/index.js")],
  ["@earendil-works/pi-tui", join(resolveHostDepDir(HOST_PKG, "@earendil-works/pi-tui"), "dist/index.js")],
  ["@earendil-works/pi-ai", join(resolveHostDepDir(HOST_PKG, "@earendil-works/pi-ai"), "dist/index.js")],
  ["@earendil-works/pi-agent-core", join(resolveHostDepDir(HOST_PKG, "@earendil-works/pi-agent-core"), "dist/index.js")],
  ["typebox", join(resolveHostDepDir(HOST_PKG, "typebox"), "build/index.mjs")],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const file = HOST_ENTRIES.get(specifier);
    if (file === undefined) return nextResolve(specifier, context);
    if (!existsSync(file)) {
      throw new Error(`[smoke] host module missing: ${specifier} -> ${file}`);
    }
    return { url: pathToFileURL(file).href, shortCircuit: true };
  },
});

// ---------------------------------------------------------------------------
// Result reporting
// ---------------------------------------------------------------------------
export const checks = [];
export function expect(label, ok, detail = "") {
  const passed = Boolean(ok);
  checks.push({ label, ok: passed, detail });
  process.stdout.write(`${passed ? "PASS" : "FAIL"}  ${label}${detail ? `  [${detail}]` : ""}\n`);
  return passed;
}
export function section(title) {
  process.stdout.write(`\n=== ${title} ===\n`);
}

// Physical model ids move across host releases (openai/gpt-4 was removed in
// 1.7.0). Proof B therefore resolves its routes from the live model catalog
// instead of pinning them. These preferences are tried in order; if none match,
// the first physical model exposed by the provider is used.
const SMOKE_PREFERRED_MODELS = {
  openai: ["gpt-4o", "gpt-5", "gpt-4.1", "gpt-4"],
  anthropic: ["claude-sonnet-4-5", "claude-opus-4-6", "claude-fable-5"],
};

/** Pick a real (non-virtual) chat model for `provider` from the host catalog. */
function pickSmokeModel(modelRuntime, provider, preferredIds) {
  const physical = (modelRuntime.getModels(provider) ?? [])
    .filter((model) => model.api !== "pi-virtual");
  if (physical.length === 0) {
    throw new Error(`[smoke] no physical "${provider}" models found in the host model catalog`);
  }
  for (const id of preferredIds) {
    const match = physical.find((model) => model.id === id);
    if (match !== undefined) return match;
  }
  return physical[0];
}

/** Build a valid orchestrator config from two concrete physical models. */
export function makeOrchestratorConfig(plannerModel, executorModel) {
  return {
    version: 1,
    enabled: true,
    workspaceScoped: true,
    planner: { provider: plannerModel.provider, model: plannerModel.id, effort: "" },
    executor: { provider: executorModel.provider, model: executorModel.id, effort: "" },
    executorStepCap: 30,
    toolFailThreshold: 2,
    maxReviewRounds: 10,
    workspaces: {},
  };
}

const SMOKE_PLAN = "# WP16 smoke task\n\n## Goal\nCreate one file in the temp repository.\n\n## Steps\n1. Write the output file.\n\n## Verification\n1. Confirm the file exists.";

export function makeAgentDir(prefix, config) {
  const dir = mkdtempSync(join(ROOT, `${prefix}-`));
  if (config !== undefined) {
    writeFileSync(join(dir, "pi-orchestrator.json"), `${JSON.stringify(config, null, 2)}\n`);
  }
  return dir;
}

function initTempRepo(prefix) {
  const cwd = mkdtempSync(join(ROOT, `${prefix}-git-`));
  for (const args of [
    ["init", "-q"],
    ["config", "user.email", "wp16-smoke@example.invalid"],
    ["config", "user.name", "WP16 Smoke"],
  ]) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  writeFileSync(join(cwd, "seed.txt"), "seed file for git status\n");
  return cwd;
}

// ---------------------------------------------------------------------------
// Timer sentinel: detect timers whose call stack originates in this extension.
// ---------------------------------------------------------------------------
function startTimerTracking() {
  const g = globalThis;
  const original = {
    setInterval: g.setInterval,
    setTimeout: g.setTimeout,
    clearInterval: g.clearInterval,
    clearTimeout: g.clearTimeout,
  };
  const records = [];
  const belongsToExtension = () => {
    const stack = new Error().stack ?? "";
    return stack.includes(REPO) && !stack.includes("smoke.mjs");
  };
  const markCleared = (handle) => {
    for (const record of records) if (record.handle === handle) record.cleared = true;
  };
  g.setInterval = function (...args) {
    const handle = original.setInterval.apply(this, args);
    if (belongsToExtension()) records.push({ handle, kind: "Interval", cleared: false });
    return handle;
  };
  g.setTimeout = function (...args) {
    const handle = original.setTimeout.apply(this, args);
    if (belongsToExtension()) records.push({ handle, kind: "Timeout", cleared: false });
    return handle;
  };
  g.clearInterval = function (handle) {
    markCleared(handle);
    return original.clearInterval.call(this, handle);
  };
  g.clearTimeout = function (handle) {
    markCleared(handle);
    return original.clearTimeout.call(this, handle);
  };
  return {
    records,
    timeoutCount() {
      try {
        return (process.getActiveResourcesInfo?.() ?? []).filter((type) => type === "Timeout").length;
      } catch {
        return 0;
      }
    },
    activeHandles() {
      if (typeof process.getActiveResources === "function") {
        return new Set(process.getActiveResources());
      }
      return null;
    },
    restore() {
      g.setInterval = original.setInterval;
      g.setTimeout = original.setTimeout;
      g.clearInterval = original.clearInterval;
      g.clearTimeout = original.clearTimeout;
    },
  };
}

// ---------------------------------------------------------------------------
// Proof A — real `pi --mode rpc`
// ---------------------------------------------------------------------------
function rpcRun(agentDir, extraExtensions) {
  // PI_CODING_AGENT_DIR always points at a temp dir built by this script; for
  // the durable host this is mandatory because it persists a session on every
  // start (and PI_OFFLINE keeps its startup update check off the network).
  const args = smokeRpcArgs(EXT_DIR, extraExtensions, { durable: DURABLE_HOST });
  const entry = DURABLE_HOST ? DURABLE_ENTRY : PI_ENTRY;
  const child = spawn(PI, [entry, ...args], {
    cwd: agentDir,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      ...(DURABLE_HOST ? { PI_OFFLINE: "1" } : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  const commands = [
    { id: "models", type: "get_available_models" },
    { id: "commands", type: "get_commands" },
    { id: "status", type: "prompt", message: "/orchestrator status" },
    { id: "off", type: "prompt", message: "/orchestrator off" },
  ];
  for (const command of commands) child.stdin.write(`${JSON.stringify(command)}\n`);

  let killed = false;
  const hardStop = setTimeout(() => {
    killed = true;
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
  }, 20_000);
  const endTimer = setTimeout(() => {
    try { child.stdin.end(); } catch { /* already gone */ }
  }, 2_000);
  const code = new Promise((done) => child.on("close", (value) => done(value)));
  return code.then((exitCode) => {
    clearTimeout(hardStop);
    clearTimeout(endTimer);
    const events = [];
    const nonJson = [];
    for (const line of stdout.split("\n")) {
      const cleaned = line.trim().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      if (cleaned === "") continue;
      try {
        events.push(JSON.parse(cleaned));
      } catch {
        nonJson.push(cleaned.slice(0, 160));
      }
    }
    const byId = new Map(events.filter((event) => typeof event.id === "string").map((event) => [event.id, event]));
    return { exitCode, killed, stderr, events, nonJson, byId };
  });
}

// Real (~/.pi) durable session directory, used to verify that the durable
// host never escapes the temporary PI_CODING_AGENT_DIR built by this script.
function realDurableSessionsDir() {
  return join(homedir(), ".pi", "agent", "experimental", "durable-tui-sessions");
}
export function listRealDurableSessions() {
  try {
    return readdirSync(realDurableSessionsDir()).sort();
  } catch {
    return [];
  }
}

// Proof A durable variant (C-04): same RPC surface against the
// pi-durable-tui host, which always persists a session on start. Assertions
// mirror the upstream Proof A load/catalog/command checks plus the isolation
// guard on the real ~/.pi durable session directory.
async function proofADurable() {
  section("Proof A (durable host) — real durable CLI (--mode rpc) load, catalog, orchestrator commands");
  const rpcConfig = makeOrchestratorConfig(
    { provider: "smoke", id: "planner-smoke" },
    { provider: "smoke", id: "executor-smoke" },
  );
  const sessionsBefore = listRealDurableSessions();
  const run = await rpcRun(makeAgentDir("rpc-durable", rpcConfig), []);
  const sessionsAfter = listRealDurableSessions();
  const newSessions = sessionsAfter.filter((name) => !sessionsBefore.includes(name));

  expect("A1 durable rpc exits 0 and stderr has zero error/warning/peerDeps", run.exitCode === 0 && !/(error|warning|failed|peerDependencies)/i.test(run.stderr), `exit=${run.exitCode} stderr=${JSON.stringify(run.stderr.slice(0, 300))}`);
  expect("A2 durable rpc reports zero extension_error/error events", !run.events.some((event) => event.type === "extension_error" || event.type === "error"), `events=${run.events.length} nonJson=${run.nonJson.length}`);
  const singleModels = run.byId.get("models")?.data?.models ?? [];
  expect("A3 orchestrator/orchestrator present in the durable model catalog", singleModels.some((model) => model.provider === "orchestrator" && model.id === "orchestrator"), `models=${singleModels.length}`);
  const singleCommands = run.byId.get("commands")?.data?.commands ?? [];
  expect("A4 /orchestrator present in the durable command list", singleCommands.some((command) => command.name === "orchestrator"), `commands=${singleCommands.length}`);
  const statusNotice = run.events.find((event) => event.type === "extension_ui_request" && event.method === "notify" && typeof event.message === "string" && event.message.includes("Orchestrator:"));
  expect("A5 /orchestrator status responds normally over durable RPC", Boolean(statusNotice), statusNotice?.message?.split("\n")[0] ?? "no notify event");
  const offNotice = run.events.find((event) =>
    event.type === "extension_ui_request" && event.method === "notify" &&
    typeof event.message === "string" && event.message.includes("already inactive"));
  expect("A6 inactive /orchestrator off returns already inactive", Boolean(offNotice), offNotice?.message?.split("\n")[0] ?? "no notify event");
  expect("A7 no new session directory under the real ~/.pi durable-tui-sessions", newSessions.length === 0, `added=${JSON.stringify(newSessions)} before=${sessionsBefore.length} after=${sessionsAfter.length}`);
}

async function proofA() {
  if (DURABLE_HOST) {
    await proofADurable();
    return;
  }
  section("Proof A — real pi CLI (--mode rpc) load, catalog, sibling coexistence");
  // Self-contained config: Proof A checks load/catalog/commands only and never
  // resolves routes against the host model catalog.
  const rpcConfig = makeOrchestratorConfig(
    { provider: "smoke", id: "planner-smoke" },
    { provider: "smoke", id: "executor-smoke" },
  );
  const single = await rpcRun(makeAgentDir("rpc-single", rpcConfig), []);

  const clean = (result) =>
    !/(error|warning|failed|peerDependencies)/i.test(result.stderr) &&
    !result.events.some((event) => event.type === "extension_error" || event.type === "error");

  expect("A1 single-extension rpc exits 0 and stderr has zero error/warning/peerDeps", single.exitCode === 0 && clean(single), `exit=${single.exitCode} stderr=${JSON.stringify(single.stderr.slice(0, 300))}`);
  const singleModels = single.byId.get("models")?.data?.models ?? [];
  expect("A2 orchestrator/orchestrator present in real model catalog", singleModels.some((model) => model.provider === "orchestrator" && model.id === "orchestrator"), `models=${singleModels.length}`);
  const singleCommands = single.byId.get("commands")?.data?.commands ?? [];
  expect("A3 /orchestrator present in real command list", singleCommands.some((command) => command.name === "orchestrator"), `commands=${singleCommands.length}`);
  const statusNotice = single.events.find((event) => event.type === "extension_ui_request" && event.method === "notify" && typeof event.message === "string" && event.message.includes("Orchestrator:"));
  expect("A4 /orchestrator status responds normally over RPC", Boolean(statusNotice), statusNotice?.message?.split("\n")[0] ?? "no notify event");

  if (SIBLINGS.length > 0) {
    const multi = await rpcRun(makeAgentDir("rpc-multi", rpcConfig), SIBLINGS);
    expect("A5 four siblings + orchestrator load together with zero stderr errors/warnings", multi.exitCode === 0 && clean(multi), `exit=${multi.exitCode} stderr=${JSON.stringify(multi.stderr.slice(0, 300))}`);
    const multiModels = multi.byId.get("models")?.data?.models ?? [];
    const multiCommands = multi.byId.get("commands")?.data?.commands ?? [];
    expect("A6 virtual model survives sibling coexistence", multiModels.some((model) => model.provider === "orchestrator" && model.id === "orchestrator"), `models=${multiModels.length}`);
    expect("A7 /orchestrator survives sibling coexistence and sibling commands are registered", multiCommands.some((command) => command.name === "orchestrator") && multiCommands.length > singleCommands.length, `single=${singleCommands.length} multi=${multiCommands.length}`);
  } else {
    process.stdout.write("SKIP  A5-A7 sibling coexistence (PI_SMOKE_SIBLINGS not set)\n");
  }

  // A8: the virtual model advertises all seven thinking levels. The RPC
  // catalog normalises `thinkingLevels` into `thinkingLevelMap`.
  const virtual = singleModels.find((model) => model.provider === "orchestrator" && model.id === "orchestrator");
  const levels = virtual?.thinkingLevels ?? (virtual?.thinkingLevelMap ? Object.keys(virtual.thinkingLevelMap) : []);
  expect("A8 orchestrator/orchestrator advertises 7 thinking levels", levels.length === 7, `levels=${JSON.stringify(levels)}`);

  // A9: the catalog command is extension-sourced and lists every subcommand.
  const orchCommand = singleCommands.find((command) => command.name === "orchestrator");
  expect("A9 get_commands exposes an extension-sourced orchestrator command", Boolean(orchCommand) && orchCommand.source === "extension" && /on[\s|]+off[\s|]+status[\s|]+view[\s|]+config/i.test(orchCommand.description ?? ""), JSON.stringify(orchCommand?.description ?? "missing"));

  // A10: an idempotent `/orchestrator off` in a fresh isolated agent dir.
  const offNotice = single.events.find((event) =>
    event.type === "extension_ui_request" && event.method === "notify" &&
    typeof event.message === "string" && event.message.includes("already inactive"));
  const offEntries = single.events.filter((event) =>
    event.type === "entry_appended" && event.entry?.customType === "orchestrator:role" &&
    event.entry?.data?.reason === "off");
  const offNotices = single.events
    .filter((event) => event.type === "extension_ui_request" && event.method === "notify" && typeof event.message === "string" && /orchestrator/i.test(event.message))
    .map((event) => event.message.split("\n")[0]);
  expect("A10 inactive /orchestrator off returns already inactive and writes no entry", Boolean(offNotice) && offEntries.length === 0, `notice=${JSON.stringify(offNotice?.message ?? "missing")} offEntries=${offEntries.length} notices=${JSON.stringify(offNotices)}`);
}

// ---------------------------------------------------------------------------
// Proof B — real createAgentSession() full loop, deterministic zero-cost stub
// ---------------------------------------------------------------------------
function makeStream(piAi, model, script) {
  const stream = piAi.createAssistantMessageEventStream();
  const content = [];
  if (script.text) content.push({ type: "text", text: script.text });
  const toolCalls = (script.toolCalls ?? []).map((call) => ({
    type: "toolCall",
    id: call.id,
    name: call.name,
    arguments: call.arguments,
  }));
  content.push(...toolCalls);
  const message = {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: toolCalls.length > 0 ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
  stream.push({ type: "start", partial: { ...message, content: [] } });
  stream.push({
    type: "done",
    reason: toolCalls.length > 0 ? "toolUse" : "stop",
    message,
  });
  stream.end(message);
  return stream;
}

function makeUiContext(uiLog) {
  return {
    select: async (title, options) => { uiLog.push(`select:${title}`); return options?.[0]; },
    confirm: async () => true,
    input: async () => "",
    notify: (message, type) => { uiLog.push(`notify[${type}]:${message}`); },
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: async () => undefined,
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    theme: {},
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  };
}

function foldFingerprint(fold) {
  return JSON.stringify({
    state: fold.state,
    cards: [...fold.cardsByEntryId.entries()],
    muted: [...fold.mutedToolCallIds].sort(),
  });
}

/** Shared setup for the additional B scenarios (same engine, different script). */
async function createScopedSession(prefix, options = {}) {
  // Create the directory first; the config is written below, after the model
  // runtime exists and physical routes have been resolved, but before any
  // extension is loaded so DefaultResourceLoader.reload() sees it on disk.
  const agentDir = makeAgentDir(prefix);
  const cwd = initTempRepo(`${prefix}-repo`);
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const sdk = await import("@earendil-works/pi-coding-agent");
  const piAi = await import("@earendil-works/pi-ai");
  const { foldOrchestratorBranch } = await import(pathToFileURL(join(REPO, "src/core/fold.ts")).href);

  const modelRuntime = await sdk.ModelRuntime.create({
    agentDir,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  await modelRuntime.setRuntimeApiKey("openai", "smoke-only-no-network");
  await modelRuntime.setRuntimeApiKey("anthropic", "smoke-only-no-network");

  const plannerModel = pickSmokeModel(modelRuntime, "openai", SMOKE_PREFERRED_MODELS.openai);
  const executorModel = pickSmokeModel(modelRuntime, "anthropic", SMOKE_PREFERRED_MODELS.anthropic);
  if (`${plannerModel.provider}/${plannerModel.id}` === `${executorModel.provider}/${executorModel.id}`) {
    throw new Error("[smoke] planner and executor resolved to the same physical model");
  }
  writeFileSync(join(agentDir, "pi-orchestrator.json"), `${JSON.stringify(makeOrchestratorConfig(plannerModel, executorModel), null, 2)}\n`);

  const outbound = [];
  const generatedCalls = [];
  const extensionErrors = [];
  const driverState = options.driverState ?? {};
  let callCounter = 0;
  let step = 0;
  modelRuntime.streamSimple = (model, context) => {
    const systemMessages = (context.messages ?? []).filter((message) => message.role === "system");
    const declared = new Set();
    for (const message of systemMessages) {
      for (const tool of message.toolsAdded ?? []) {
        const name = typeof tool === "string" ? tool : tool?.name;
        if (typeof name === "string") declared.add(name);
      }
      for (const tool of message.toolsRemoved ?? []) {
        const name = typeof tool === "string" ? tool : tool?.name;
        if (typeof name === "string") declared.delete(name);
      }
    }
    const roleSection = systemMessages
      .map((message) => message.sections?.orchestrator_role)
      .find((value) => typeof value === "string" && value.length > 0) ?? "";
    const stateNotice = tailStateNotice(context.messages);
    const role = tailStateRole(context.messages);
    outbound.push({
      index: step,
      model: `${model.provider}/${model.id}`,
      tools: [...declared].sort(),
      roleSection,
      role,
      stateNotice,
    });
    const isExecutor = role === "executor";
    const script = options.scriptFactory({
      step,
      isExecutor,
      role,
      stateNotice,
      roleSection,
      model,
      state: driverState,
      cwd,
      context,
    });
    const callsWithIds = (script.toolCalls ?? []).map((call) => ({
      id: `smoke-call-${++callCounter}`,
      name: call.name,
      arguments: call.arguments,
    }));
    for (const call of callsWithIds) {
      generatedCalls.push({ id: call.id, name: call.name, role: isExecutor ? "executor" : "planner", arguments: call.arguments });
    }
    step += 1;
    return makeStream(piAi, model, { ...script, toolCalls: callsWithIds });
  };

  const settings = sdk.SettingsManager.create(cwd, agentDir);
  const loader = new sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: settings,
    additionalExtensionPaths: [join(REPO, "index.ts")],
  });
  await loader.reload();
  const loadResult = loader.getExtensions();
  const sessionManager = sdk.SessionManager.create(cwd);
  const { session } = await sdk.createAgentSession({
    cwd,
    agentDir,
    model: plannerModel,
    thinkingLevel: "low",
    modelRuntime,
    resourceLoader: loader,
    sessionManager,
    settingsManager: settings,
  });
  const uiLog = [];
  await session.bindExtensions({
    ...(options.noUi ? {} : { uiContext: options.uiContext ?? makeUiContext(uiLog) }),
    mode: "rpc",
    commandContextActions: {
      waitForIdle: () => session.waitForIdle(),
      newSession: async () => ({ cancelled: false }),
      fork: async () => ({ cancelled: false }),
      navigateTree: async () => ({ cancelled: false }),
      switchSession: async () => ({ cancelled: false }),
      reload: async () => {},
    },
    onError: (error) => { extensionErrors.push(error?.error ?? String(error)); },
  });
  const waitForIdle = async () => {
    for (let i = 0; i < 200; i += 1) {
      if (!session.isStreaming) return;
      await new Promise((done) => setTimeout(done, 50));
    }
  };
  const activate = async () => session.setModel(modelRuntime.getModel("orchestrator", "orchestrator"));
  return {
    agentDir, cwd, sdk, piAi, foldOrchestratorBranch, modelRuntime, session, sessionManager,
    loader, loadResult, outbound, generatedCalls, extensionErrors, uiLog, waitForIdle, activate,
    getBranch: () => sessionManager.getBranch(),
    stepCount: () => step,
    shutdown: async () => { try { await session.shutdown?.(); } catch { /* best effort */ } },
  };
}

async function proofB() {
  section("Proof B — real createAgentSession() orchestration loop (zero API cost)");
  const timerSentinel = startTimerTracking();
  const baselineTimeoutCount = timerSentinel.timeoutCount();
  const agentDir = makeAgentDir("sdk-agent");
  const cwd = initTempRepo("sdk");
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const sdk = await import("@earendil-works/pi-coding-agent");
  const piAi = await import("@earendil-works/pi-ai");
  const { foldOrchestratorBranch } = await import(pathToFileURL(join(REPO, "src/core/fold.ts")).href);

  const modelRuntime = await sdk.ModelRuntime.create({
    agentDir,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  await modelRuntime.setRuntimeApiKey("openai", "smoke-only-no-network");
  await modelRuntime.setRuntimeApiKey("anthropic", "smoke-only-no-network");

  // Resolve physical routes before the loader reloads extensions so the config
  // on disk is authoritative and the assertions below use the same real models.
  const plannerModel = pickSmokeModel(modelRuntime, "openai", SMOKE_PREFERRED_MODELS.openai);
  const executorModel = pickSmokeModel(modelRuntime, "anthropic", SMOKE_PREFERRED_MODELS.anthropic);
  const plannerLabel = `${plannerModel.provider}/${plannerModel.id}`;
  const executorLabel = `${executorModel.provider}/${executorModel.id}`;
  if (plannerLabel === executorLabel) {
    throw new Error("[smoke] planner and executor resolved to the same physical model");
  }
  writeFileSync(join(agentDir, "pi-orchestrator.json"), `${JSON.stringify(makeOrchestratorConfig(plannerModel, executorModel), null, 2)}\n`);

  // Deterministic driver: only the network call is stubbed; every other piece
  // (AgentSession, DefaultResourceLoader, extension hooks, tools, git exec,
  // SessionManager persistence) stays real.
  const outbound = [];
  const generatedCalls = [];
  const extensionErrors = [];
  let callCounter = 0;
  let step = 0;
  let sentGitInspect = false;
  let sentPlannerWrite = false;
  let sentHandoff = false;
  let sentExecutorTools = false;
  let sentExecutorFinal = false;
  const callIdFactory = () => `smoke-call-${++callCounter}`;

  modelRuntime.streamSimple = (model, context) => {
    const systemMessages = (context.messages ?? []).filter((message) => message.role === "system");
    const declared = new Set();
    for (const message of systemMessages) {
      for (const tool of message.toolsAdded ?? []) {
        const name = typeof tool === "string" ? tool : tool?.name;
        if (typeof name === "string") declared.add(name);
      }
      for (const tool of message.toolsRemoved ?? []) {
        const name = typeof tool === "string" ? tool : tool?.name;
        if (typeof name === "string") declared.delete(name);
      }
    }
    const roleSection = systemMessages
      .map((message) => message.sections?.orchestrator_role)
      .find((value) => typeof value === "string" && value.length > 0) ?? "";
    const stateNotice = tailStateNotice(context.messages);
    const role = tailStateRole(context.messages);
    outbound.push({
      index: step,
      model: `${model.provider}/${model.id}`,
      tools: [...declared].sort(),
      roleSection,
      role,
      stateNotice,
    });

    const isExecutor = role === "executor";
    let script;
    if (step === 0) {
      script = { text: "Plain reply before activation." };
    } else if (!isExecutor && !sentGitInspect) {
      sentGitInspect = true;
      script = {
        text: "Inspecting the repository.",
        toolCalls: [{ name: "git_inspect", arguments: { args: ["status", "--short"] } }],
      };
    } else if (!isExecutor && !sentPlannerWrite) {
      sentPlannerWrite = true;
      script = {
        text: "Attempting an illegal write as Planner.",
        toolCalls: [{ name: "write", arguments: { path: join(cwd, "planner-illegal.txt"), content: "must be blocked\n" } }],
      };
    } else if (!isExecutor && !sentHandoff) {
      sentHandoff = true;
      script = {
        text: "Handing the plan to the Executor.",
        toolCalls: [
          {
            name: "orchestrator_handoff",
            arguments: { plan: SMOKE_PLAN },
          },
          { name: "write", arguments: { path: join(cwd, "planner-illegal-2.txt"), content: "must also be blocked\n" } },
        ],
      };
    } else if (isExecutor && !sentExecutorTools) {
      sentExecutorTools = true;
      script = {
        text: "Executing.",
        toolCalls: [
          { name: "todo_write", arguments: { todos: [{ id: "1", content: "Create the output file", status: "in_progress" }] } },
          { name: "write", arguments: { path: join(cwd, "executor-output.txt"), content: "written by the real write tool\n" } },
        ],
      };
    } else if (isExecutor) {
      if (!sentExecutorFinal) sentExecutorFinal = true;
      script = { text: "Executor delivered the work." };
    } else {
      script = { text: "Planner review accepted the result." };
    }
    const callsWithIds = (script.toolCalls ?? []).map((call) => ({
      id: callIdFactory(),
      name: call.name,
      arguments: call.arguments,
    }));
    for (const call of callsWithIds) {
      generatedCalls.push({ id: call.id, name: call.name, role: isExecutor ? "executor" : "planner", arguments: call.arguments });
    }
    step += 1;
    return makeStream(piAi, model, { ...script, toolCalls: callsWithIds });
  };

  const settings = sdk.SettingsManager.create(cwd, agentDir);
  const loader = new sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: settings,
    additionalExtensionPaths: [join(REPO, "index.ts")],
  });
  await loader.reload();
  const loadResult = loader.getExtensions();
  expect("B0 real DefaultResourceLoader loads index.ts with zero errors", loadResult.errors.length === 0 && loadResult.extensions.some((ext) => ext.path === join(REPO, "index.ts")), `errors=${JSON.stringify(loadResult.errors.slice(0, 2))}`);

  const sessionManager = sdk.SessionManager.create(cwd);
  const { session } = await sdk.createAgentSession({
    cwd,
    agentDir,
    model: plannerModel,
    thinkingLevel: "low",
    modelRuntime,
    resourceLoader: loader,
    sessionManager,
    settingsManager: settings,
  });
  const uiLog = [];
  await session.bindExtensions({
    uiContext: makeUiContext(uiLog),
    mode: "rpc",
    commandContextActions: {
      waitForIdle: () => session.waitForIdle(),
      newSession: async () => ({ cancelled: false }),
      fork: async () => ({ cancelled: false }),
      navigateTree: async () => ({ cancelled: false }),
      switchSession: async () => ({ cancelled: false }),
      reload: async () => {},
    },
    onError: (error) => { extensionErrors.push(error?.error ?? String(error)); },
  });

  const waitForIdle = async () => {
    for (let i = 0; i < 200; i += 1) {
      if (!session.isStreaming) return;
      await new Promise((done) => setTimeout(done, 50));
    }
  };

  // (b1) Ordinary request before activation.
  await session.prompt("Plain question before orchestration.");
  await waitForIdle();
  const before = outbound[0] ?? {};
  const ORCH_TOOLS = ["orchestrator_handoff", "git_inspect", "todo_write", "ask_user_question"];
  expect("b1 inactive outbound tools expose none of the four orchestrator tools", before.model === plannerLabel && !before.roleSection && ORCH_TOOLS.every((tool) => !(before.tools ?? []).includes(tool)), `model=${before.model} tools=${JSON.stringify(before.tools)}`);

  // Activate through the real model_select path.
  const virtualModel = modelRuntime.getModel("orchestrator", "orchestrator");
  await session.setModel(virtualModel);

  // (b2)-(b7) one real prompt drives the full loop with a stubbed transport.
  await session.prompt("Carry out the WP16 smoke task.");
  await waitForIdle();
  await session.waitForIdle?.();

  // WP-13a: the system section must be the byte-invariant static prompt and
  // the role must ride the tail notice, never the system section.
  const { staticOrchestratorPrompt } = await import(pathToFileURL(join(REPO, "src/core/prompts.ts")).href);
  const plannerFirst = outbound.find((entry) => entry.role === "planner" && entry.index > 0);
  expect("b2 Planner first step routes to Planner physical model with static prompt + tail planner notice and all 4 tools", Boolean(plannerFirst) && plannerFirst.model === plannerLabel && plannerFirst.roleSection === staticOrchestratorPrompt() && plannerFirst.stateNotice.includes('<orchestrator-state role="planner"') && ORCH_TOOLS.every((tool) => plannerFirst.tools.includes(tool)), JSON.stringify({ ...plannerFirst, roleSection: `<${plannerFirst?.roleSection?.length} chars>` } ?? {}));

  if (process.env.SMOKE_DEBUG === "1") {
    process.stdout.write("DEBUG outbound steps:\n");
    for (const entry of outbound) {
      process.stdout.write(`  #${entry.index} ${entry.model} tools=${entry.tools.join(",")} role=${entry.role ?? "none"}\n`);
    }
    process.stdout.write("DEBUG branch entries:\n");
    for (const entry of sessionManager.getBranch()) {
      process.stdout.write(`  ${entry.type} ${entry.customType ?? ""} ${entry.message?.role ?? ""} ${JSON.stringify(entry.message?.content ?? entry.data ?? "").slice(0, 220)}\n`);
    }
  }

  const branch = sessionManager.getBranch();
  const messages = branch.filter((entry) => entry.type === "message").map((entry) => entry.message);
  const toolCalls = messages
    .filter((message) => message?.role === "assistant")
    .flatMap((message) => (message.content ?? []).filter((block) => block.type === "toolCall").map((block) => ({ id: block.id, name: block.name })));
  const toolResults = messages.filter((message) => message?.role === "toolResult");
  const textOf = (result) => JSON.stringify(result?.content ?? "");
  const resultFor = (callId) => toolResults.find((result) => result.toolCallId === callId);

  const gitCall = generatedCalls.find((call) => call.name === "git_inspect" && call.role === "planner");
  const gitResult = gitCall ? resultFor(gitCall.id) : undefined;
  expect("b3 Planner git_inspect(status --short) executes against the real git binary", Boolean(gitCall && gitResult && gitResult.isError !== true && textOf(gitResult).includes("seed.txt")), `result=${textOf(gitResult).slice(0, 160)}`);

  const plannerWrites = generatedCalls.filter((call) => call.name === "write" && call.role === "planner");
  expect("b4 Planner write(...) is blocked by the real tool_call gate", plannerWrites.length >= 2 && plannerWrites.every((call) => {
    const result = resultFor(call.id);
    return result !== undefined && result.isError === true && /blocked|Planner|not (?:available|allowed)/i.test(textOf(result));
  }), `count=${plannerWrites.length} first=${textOf(resultFor(plannerWrites[0]?.id)).slice(0, 160)}`);

  const handoffCall = generatedCalls.find((call) => call.name === "orchestrator_handoff");
  const handoffResult = handoffCall ? resultFor(handoffCall.id) : undefined;
  const sameReplyWrite = plannerWrites[1];
  expect("b5 concurrent [handoff, write] in one reply: handoff succeeds, same-batch write stays blocked", Boolean(handoffResult && handoffResult.isError !== true && /Handoff accepted/i.test(textOf(handoffResult)) && sameReplyWrite && resultFor(sameReplyWrite.id)?.isError === true), `handoff=${textOf(handoffResult).slice(0, 120)}`);

  const executorStep = outbound.find((entry) => entry.role === "executor");
  expect("b6a next step auto-routes to Executor physical model via the tail executor notice and hides orchestrator_handoff", Boolean(executorStep) && executorStep.model === executorLabel && executorStep.stateNotice.includes('<orchestrator-state role="executor">') && !executorStep.tools.includes("orchestrator_handoff"), JSON.stringify({ ...executorStep, roleSection: `<${executorStep?.roleSection?.length} chars>` } ?? {}));
  expect("b6b Executor todo_write + write succeed on the real filesystem", existsSync(join(cwd, "executor-output.txt")) && readFileSync(join(cwd, "executor-output.txt"), "utf8").includes("written by the real write tool") && generatedCalls.some((call) => call.name === "todo_write" && call.role === "executor") && generatedCalls.some((call) => call.name === "write" && call.role === "executor" && resultFor(call.id)?.isError !== true) && existsSync(join(cwd, "planner-illegal.txt")) === false && existsSync(join(cwd, "planner-illegal-2.txt")) === false);
  const roleReasons = branch
    .filter((entry) => entry.type === "custom" && entry.customType === "orchestrator:role")
    .map((entry) => entry.data?.reason);
  expect("b6c Executor settle automatically returns to Planner review (continue:true)", roleReasons.includes("review"), `reasons=${JSON.stringify(roleReasons)}`);

  const reviewStep = outbound.filter((entry) => entry.index > 0 && entry.role === "planner").at(-1);
  expect("b7 Planner review exposes orchestrator_handoff again and final branch entry is done", Boolean(reviewStep) && reviewStep.tools.includes("orchestrator_handoff") && roleReasons.at(-1) === "done", `last=${roleReasons.at(-1)}`);

  expect("B7b real engine reports zero extension errors", extensionErrors.length === 0, JSON.stringify(extensionErrors.slice(0, 3)));

  // B-iso: the real SessionManager writes ISO-string timestamps and the fold
  // turns them into finite card times / banner durations.
  const roleEntries = branch.filter((entry) => entry.type === "custom" && entry.customType === "orchestrator:role");
  const isoOk = roleEntries.length > 0 && roleEntries.every((entry) =>
    typeof entry.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp)));
  expect("B-iso-a real SessionManager persists ISO-string entry timestamps", isoOk, `entries=${roleEntries.length} sample=${JSON.stringify(roleEntries[0]?.timestamp ?? null)}`);
  const foldedNow = foldOrchestratorBranch(branch);
  const cardsNow = [...foldedNow.cardsByEntryId.values()];
  const bannerNow = cardsNow.find((card) => card.kind === "banner");
  expect("B-iso-b ISO timestamps fold to card.time > 0 and a sane Completion Banner duration", cardsNow.some((card) => card.time > 0) && Boolean(bannerNow) && bannerNow.time > 0 && typeof bannerNow.durationMs === "number" && bannerNow.durationMs >= 0 && bannerNow.durationMs < 60_000, `cards=${cardsNow.length} bannerTime=${bannerNow?.time} durationMs=${bannerNow?.durationMs}`);
  const doneEntry = roleEntries.at(-1);
  expect("B-iso-c one-pass run ends at reviewRound 0", doneEntry?.data?.reason === "done" && doneEntry?.data?.reviewRound === 0, `reason=${doneEntry?.data?.reason} reviewRound=${doneEntry?.data?.reviewRound}`);

  // (b8) Persist + reload through a second real SessionManager, then compare
  // the deterministic full-branch fold of both views.
  const reloaded = sdk.SessionManager.continueRecent(cwd);
  const reloadedBranch = reloaded.getBranch();
  const foldedReloaded = foldOrchestratorBranch(reloadedBranch);
  expect("b8 SessionManager persistence + reload folds to an identical result", branch.length === reloadedBranch.length && foldFingerprint(foldedNow) === foldFingerprint(foldedReloaded), `entries=${branch.length}/${reloadedBranch.length} role=${foldedReloaded.state.role}/${foldedReloaded.state.reason}`);

  // B-timer: no orchestrator-owned Timeout/Interval handle may exist in an
  // rpc session, and no active Timeout may remain after shutdown.
  const afterTimeoutCount = timerSentinel.timeoutCount();
  const active = timerSentinel.activeHandles();
  const lingering = timerSentinel.records.filter((record) =>
    !record.cleared && (active === null || active.has(record.handle)));
  expect("B-timer rpc session starts no orchestrator Timeout/Interval and exits clean", timerSentinel.records.length === 0 && lingering.length === 0 && afterTimeoutCount <= baselineTimeoutCount, `created=${JSON.stringify(timerSentinel.records.map((r) => r.kind))} lingering=${lingering.length} timeouts=${baselineTimeoutCount}->${afterTimeoutCount}`);

  // Release the in-process session's timers without touching any real config.
  try {
    await session.shutdown?.();
  } catch {
    // session_shutdown is best-effort; the exit cleanup removes the temp tree.
  }
  timerSentinel.restore();
}

// ---------------------------------------------------------------------------
// Proof B extensions — review round, ask backfill, guardrail, config
// ---------------------------------------------------------------------------
async function proofBReview() {
  section("Proof B extension — one send-back increments reviewRound exactly once");
  const state = {};
  const run = await createScopedSession("sdk-review", {
    driverState: state,
    scriptFactory: ({ step, isExecutor, stateNotice }) => {
      if (step === 0) return { text: "Plain reply before activation." };
      const inReview = stateNotice.includes('<orchestrator-state role="planner" mode="review">');
      if (!isExecutor && !inReview && !state.firstHandoff) {
        state.firstHandoff = true;
        return { text: "First handoff.", toolCalls: [{ name: "orchestrator_handoff", arguments: { plan: SMOKE_PLAN } }] };
      }
      if (isExecutor && !state.execFirst) {
        state.execFirst = true;
        return { text: "Executor attempt one.", toolCalls: [{ name: "write", arguments: { path: join(run?.cwd ?? "", "review-1.txt"), content: "first attempt\n" } }] };
      }
      if (isExecutor && !state.finalFirst) {
        state.finalFirst = true;
        return { text: "Executor delivered attempt one." };
      }
      if (inReview && !state.sentBack) {
        state.sentBack = true;
        return { text: "Sending the work back.", toolCalls: [{ name: "orchestrator_handoff", arguments: { plan: SMOKE_PLAN, notes: "Improve the output file." } }] };
      }
      if (isExecutor && !state.execSecond) {
        state.execSecond = true;
        return { text: "Executor attempt two.", toolCalls: [{ name: "write", arguments: { path: join(run?.cwd ?? "", "review-2.txt"), content: "second attempt\n" } }] };
      }
      if (isExecutor) return { text: "Executor delivered attempt two." };
      return { text: "Planner accepts the revised result." };
    },
  });
  // The driver factory above closes over `run` lazily; it is assigned before
  // any prompt is sent, so `run.cwd` resolves correctly at call time.
  expect("B-review loader still reports zero errors", run.loadResult.errors.length === 0, `errors=${JSON.stringify(run.loadResult.errors.slice(0, 2))}`);
  await run.session.prompt("Plain question before orchestration.");
  await run.waitForIdle();
  await run.activate();
  await run.session.prompt("Carry out the send-back smoke task.");
  await run.waitForIdle();
  await run.session.waitForIdle?.();

  const branch = run.getBranch();
  if (process.env.SMOKE_DEBUG === "1") {
    process.stdout.write(`DEBUG B-review steps=${run.stepCount()} outbound=${run.outbound.length}\n`);
    for (const entry of run.outbound) process.stdout.write(`  #${entry.index} ${entry.model} role=${entry.role ?? "none"} review=${entry.stateNotice.includes('mode="review"')}\n`);
  }
  const roleEntries = branch.filter((entry) => entry.type === "custom" && entry.customType === "orchestrator:role");
  const done = roleEntries.at(-1);
  expect("B-review-a one send-back ends with reviewRound 1 (not 3)", done?.data?.reason === "done" && done?.data?.reviewRound === 1, `reason=${done?.data?.reason} reviewRound=${done?.data?.reviewRound}`);
  const reviewNotices = run.outbound.map((entry) => entry.stateNotice).filter((noticeText) => noticeText.includes('<orchestrator-state role="planner" mode="review">'));
  expect("B-review-b planner tail notice shows Review round 1/10 and never 11/10", reviewNotices.some((noticeText) => noticeText.includes("Review round 1/10")) && !reviewNotices.some((noticeText) => noticeText.includes("Review round 11/10")), `notices=${JSON.stringify(reviewNotices.map((s) => s.match(/Review round \d+\/\d+/)?.[0] ?? "missing"))}`);
  const folded = run.foldOrchestratorBranch(branch);
  const banner = [...folded.cardsByEntryId.values()].find((card) => card.kind === "banner");
  expect("B-review-c banner reports 2 rounds for one send-back", banner?.reviewRound === 1, `reviewRound=${banner?.reviewRound}`);
  expect("B-review-d send-back run reports zero extension errors", run.extensionErrors.length === 0, JSON.stringify(run.extensionErrors.slice(0, 3)));
  await run.shutdown();
}

async function proofBAsk() {
  section("Proof B extension — ask_user_question degradation, id fallback and answer backfill");
  const state = {};
  const run = await createScopedSession("sdk-ask", {
    noUi: true,
    driverState: state,
    scriptFactory: ({ step }) => {
      if (step === 0) return { text: "Plain reply before activation." };
      if (!state.asked) {
        state.asked = true;
        return {
          text: "Asking the user.",
          toolCalls: [{
            name: "ask_user_question",
            // Deliberately no `id`: the runtime must fall back to 1-based ids.
            arguments: { questions: [{ question: "Which option should be used?", options: [{ label: "Option A" }, { label: "Option B" }] }] },
          }],
        };
      }
      return { text: "Planner final answer." };
    },
  });
  await run.session.prompt("Plain question before orchestration.");
  await run.waitForIdle();
  await run.activate();
  await run.session.prompt("Ask before continuing.");
  await run.waitForIdle();
  await run.session.waitForIdle?.();

  const branch = run.getBranch();
  if (process.env.SMOKE_DEBUG === "1") {
    process.stdout.write(`DEBUG B-ask steps=${run.stepCount()} outbound=${run.outbound.length} calls=${JSON.stringify(run.generatedCalls)}\n`);
    for (const entry of run.outbound) process.stdout.write(`  #${entry.index} ${entry.model} tools=${entry.tools.join(",")}\n`);
  }
  const askCall = run.generatedCalls.find((call) => call.name === "ask_user_question");
  const toolResults = branch.filter((entry) => entry.type === "message" && entry.message?.role === "toolResult");
  const askResult = askCall ? toolResults.find((entry) => entry.message.toolCallId === askCall.id)?.message : undefined;
  const askText = JSON.stringify(askResult?.content ?? "");
  expect("B-ask-a no-UI ask_user_question degrades to cancelled without undefined: title", Boolean(askCall && askResult) && askResult?.details?.cancelled === true && askResult?.details?.reason === "non-interactive" && askText.includes("No interactive UI") && !askText.includes("undefined:"), `text=${askText.slice(0, 160)}`);

  const folded = run.foldOrchestratorBranch(branch);
  const askCard = [...folded.cardsByEntryId.values()].find((card) => card.kind === "phase" && card.card.asks.length > 0);
  const batch = askCard?.card.asks[0];
  expect("B-ask-b fold gives the id-less question its 1-based id and cancelled status", batch?.items?.[0]?.id === "1" && batch?.items?.[0]?.status === "cancelled" && batch?.items?.[0]?.question === "Which option should be used?", JSON.stringify(batch ?? null));
  expect("B-ask-c a cancelled ask is not counted as a tool failure", folded.state.consecutiveFailures === 0 && folded.state.activity.toolFailures === 0, `consecutive=${folded.state.consecutiveFailures} toolFailures=${folded.state.activity.toolFailures}`);

  // Inject a toolResult carrying details.answers and compare the full fold with
  // the real-time recordAskBatch replacement path.
  const askAssistantIndex = branch.findIndex((entry) =>
    entry.type === "message" && entry.message?.role === "assistant" &&
    (entry.message.content ?? []).some((block) => block.type === "toolCall" && block.name === "ask_user_question"));
  const duringAsk = askAssistantIndex >= 0 ? branch.slice(0, askAssistantIndex + 1) : branch.slice();
  const answerDetails = { answers: [{ id: "1", selected: ["Option A"], custom: "" }] };
  const answerEntry = {
    type: "message",
    id: "smoke-ask-answer",
    timestamp: new Date().toISOString(),
    message: {
      role: "toolResult",
      toolCallId: askCall?.id ?? "smoke-ask-call",
      toolName: "ask_user_question",
      content: [{ type: "text", text: "Answers recorded" }],
      details: answerDetails,
      isError: false,
      timestamp: Date.now(),
    },
  };
  const foldedWithAnswer = run.foldOrchestratorBranch([...duringAsk, answerEntry]);
  const answerCard = [...foldedWithAnswer.cardsByEntryId.values()].find((card) => card.kind === "phase" && card.card.asks.length > 0);
  expect("B-ask-d details.answers backfills the full-fold card.asks", answerCard?.card.asks[0]?.items?.[0]?.status === "answered" && answerCard?.card.asks[0]?.items?.[0]?.answer === "Option A", JSON.stringify(answerCard?.card.asks[0] ?? null));

  const { createSessionRuntime } = await import(pathToFileURL(join(REPO, "src/runtime/session-runtime.ts")).href);
  const runtime = createSessionRuntime();
  runtime.rehydrateFromBranch(duringAsk);
  runtime.recordAskBatch({
    callId: askCall?.id ?? "smoke-ask-call",
    items: [{ id: "1", question: "Which option should be used?", answer: "Option A", status: "answered" }],
  });
  const liveCard = runtime.getCardsInOrder().find((card) => card.kind === "phase" && card.card.asks.length > 0);
  expect("B-ask-e real-time recordAskBatch matches the full-fold card.asks", Boolean(liveCard) && JSON.stringify(liveCard.card.asks) === JSON.stringify(answerCard?.card.asks ?? null), `live=${JSON.stringify(liveCard?.card.asks ?? null)}`);
  expect("B-ask-f ask run reports zero extension errors", run.extensionErrors.length === 0, JSON.stringify(run.extensionErrors.slice(0, 3)));
  await run.shutdown();
}

async function proofBGuard() {
  section("Proof B extension — Executor bash failure classification");
  const state = {};
  const run = await createScopedSession("sdk-guard", {
    driverState: state,
    scriptFactory: ({ step, isExecutor }) => {
      if (step === 0) return { text: "Plain reply before activation." };
      if (!isExecutor && !state.handedOff) {
        state.handedOff = true;
        return { text: "Handing off.", toolCalls: [{ name: "orchestrator_handoff", arguments: { plan: SMOKE_PLAN } }] };
      }
      if (isExecutor && !state.failed) {
        state.failed = true;
        return {
          text: "Running a failing verification.",
          toolCalls: [{ name: "bash", arguments: { command: "echo 'abort.test.ts: assertion failed' >&2; exit 1" } }],
        };
      }
      if (isExecutor) return { text: "Reporting the blocked step." };
      return { text: "Planner final answer." };
    },
  });
  await run.session.prompt("Plain question before orchestration.");
  await run.waitForIdle();
  await run.activate();
  await run.session.prompt("Run the guardrail smoke task.");
  await run.waitForIdle();
  await run.session.waitForIdle?.();

  const branch = run.getBranch();
  if (process.env.SMOKE_DEBUG === "1") {
    process.stdout.write(`DEBUG B-guard steps=${run.stepCount()} outbound=${run.outbound.length} calls=${JSON.stringify(run.generatedCalls)}\n`);
    for (const entry of run.outbound) process.stdout.write(`  #${entry.index} ${entry.model} role=${entry.role ?? "none"}\n`);
  }
  const folded = run.foldOrchestratorBranch(branch);
  const bashCall = run.generatedCalls.find((call) => call.name === "bash" && call.role === "executor");
  const toolResults = branch.filter((entry) => entry.type === "message" && entry.message?.role === "toolResult");
  const bashResult = bashCall ? toolResults.find((entry) => entry.message.toolCallId === bashCall.id)?.message : undefined;
  expect("B-guard-a real bash failure containing abort.test.ts increments consecutiveFailures", Boolean(bashResult) && bashResult.isError === true && JSON.stringify(bashResult.content).includes("abort.test.ts") && folded.state.consecutiveFailures === 1, `consecutive=${folded.state.consecutiveFailures} result=${JSON.stringify(bashResult?.content ?? "").slice(0, 140)}`);

  const { isExecutorFailure } = await import(pathToFileURL(join(REPO, "src/core/fold.ts")).href);
  const makeResult = (text, extra = {}) => ({ content: [{ type: "text", text }], isError: true, ...extra });
  expect("B-guard-b only the anchored interruption text is exempt", isExecutorFailure("bash", makeResult("abort.test.ts failed")) === true && isExecutorFailure("bash", makeResult("Command aborted")) === false && isExecutorFailure("bash", makeResult("real failure", { details: { cancelled: true } })) === false, `abort=${isExecutorFailure("bash", makeResult("abort.test.ts failed"))} anchored=${isExecutorFailure("bash", makeResult("Command aborted"))}`);

  const anchorIndex = branch.findIndex((entry) => entry.type === "message" && entry.message?.role === "toolResult" && entry.message?.toolCallId === bashCall?.id);
  const anchored = { type: "message", id: "smoke-anchored-abort", timestamp: new Date().toISOString(), message: { role: "toolResult", toolCallId: "smoke-anchored-abort-call", toolName: "bash", content: [{ type: "text", text: "Command aborted" }], isError: true, timestamp: Date.now() } };
  const withAnchor = anchorIndex >= 0 ? [...branch.slice(0, anchorIndex + 1), anchored] : [...branch, anchored];
  const foldedAnchor = run.foldOrchestratorBranch(withAnchor);
  expect("B-guard-c injected anchored Command aborted does not increment failures", foldedAnchor.state.consecutiveFailures === 0 && foldedAnchor.state.activity.toolFailures === 1, `consecutive=${foldedAnchor.state.consecutiveFailures} toolFailures=${foldedAnchor.state.activity.toolFailures}`);
  expect("B-guard-d guard run reports zero extension errors", run.extensionErrors.length === 0, JSON.stringify(run.extensionErrors.slice(0, 3)));
  await run.shutdown();
}

async function proofBConfig() {
  section("Proof B extension — per-field config degradation and corrupt backup");
  const { ConfigStore } = await import(pathToFileURL(join(REPO, "src/infra/config-store.ts")).href);
  const { createSessionRuntime } = await import(pathToFileURL(join(REPO, "src/runtime/session-runtime.ts")).href);

  // Self-contained: this proof only exercises ConfigStore disk I/O and
  // per-field degradation, so it must not depend on the host model catalog.
  const config = makeOrchestratorConfig(
    { provider: "openai", id: "local-planner" },
    { provider: "anthropic", id: "local-executor" },
  );
  const agentDir = makeAgentDir("sdk-config", config);
  const configPath = join(agentDir, "pi-orchestrator.json");
  const withBadField = { ...config, executorStepCap: 999 };
  writeFileSync(configPath, `${JSON.stringify(withBadField, null, 2)}\n`);

  const store = new ConfigStore(configPath);
  const loaded = store.load();
  const backupsForField = (await import("node:fs")).readdirSync(agentDir).filter((name) => name.includes(".corrupt-"));
  expect("B-config-a out-of-range single field keeps routes and creates no backup", loaded.config.planner.provider === "openai" && loaded.config.planner.model === "local-planner" && loaded.config.executor.provider === "anthropic" && loaded.config.executor.model === "local-executor" && loaded.config.executorStepCap === 0 && backupsForField.length === 0, `planner=${JSON.stringify(loaded.config.planner)} executor=${JSON.stringify(loaded.config.executor)} cap=${loaded.config.executorStepCap} backups=${backupsForField.length}`);
  expect("B-config-b out-of-range single field emits exactly one warning", typeof loaded.warning === "string" && loaded.warning.includes("executorStepCap"), `warning=${JSON.stringify(loaded.warning ?? null)}`);

  const runtime = createSessionRuntime({ configStore: store });
  const firstWarning = runtime.consumeConfigWarning();
  const secondWarning = runtime.consumeConfigWarning();
  expect("B-config-c warning is surfaced once per file revision", typeof firstWarning === "string" && firstWarning.length > 0 && secondWarning === null, `first=${JSON.stringify(firstWarning ?? null)} second=${JSON.stringify(secondWarning ?? null)}`);

  writeFileSync(configPath, "{ this is not valid json\n");
  const brokenStore = new ConfigStore(configPath);
  const broken = brokenStore.load();
  const backups = (await import("node:fs")).readdirSync(agentDir).filter((name) => name.includes(".corrupt-"));
  expect("B-config-d syntactically corrupt JSON is backed up and degrades to defaults", backups.length === 1 && typeof broken.warning === "string" && broken.config.planner.provider === "" && broken.config.executor.model === "" && broken.config.maxReviewRounds === 10, `backups=${backups.length} warning=${JSON.stringify(broken.warning ?? null)} planner=${JSON.stringify(broken.config.planner)}`);
}

// ---------------------------------------------------------------------------
// Proof C — real interactive PTY in both TUI modes (locally stubbed provider)
// ---------------------------------------------------------------------------
const STUB_PROVIDER_PI_AI = join(
  resolveHostDepDir(HOST_PKG, "@earendil-works/pi-ai"),
  "dist/index.js",
);
const STUB_PROVIDER_SOURCE = String.raw`import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream from "PLACEHOLDER";
export default function (pi) {
  let index = 0;
  const makeStream = (model, context) => {
    const dir = process.env.PI_CODING_AGENT_DIR || "";
    let script = { steps: [] };
    try { script = JSON.parse(readFileSync(join(dir, "stub-script.json"), "utf8")); } catch {}
    const step = script.steps[index] || { text: "stub step " + index };
    index += 1;
    const stream = createAssistantMessageEventStream();
    const delayMs = Number(step.delayMs || 0);
    const finish = () => {
      const calls = (step.toolCalls || []).map((call, i) => ({
        type: "toolCall", id: "smoke-pty-call-" + index + "-" + i, name: call.name, arguments: call.arguments,
      }));
      const content = [];
      if (step.text) content.push({ type: "text", text: step.text });
      content.push(...calls);
      const message = {
        role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: calls.length > 0 ? "toolUse" : "stop", timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "done", reason: calls.length > 0 ? "toolUse" : "stop", message });
      stream.end(message);
    };
    if (delayMs > 0) setTimeout(finish, delayMs); else finish();
    return stream;
  };
  pi.registerProvider("smoke", {
    name: "Smoke Stub", baseUrl: "http://127.0.0.1:1", apiKey: "smoke-no-network", api: "openai-completions",
    streamSimple: makeStream,
    models: [
      { id: "planner-smoke", name: "Planner Smoke", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 8192 },
      { id: "executor-smoke", name: "Executor Smoke", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 8192 },
    ],
  });
}
`.replace("import { createAssistantMessageEventStream from \"PLACEHOLDER\";", `import { createAssistantMessageEventStream } from ${JSON.stringify(STUB_PROVIDER_PI_AI)};`);

function writeStubProvider() {
  const path = join(ROOT, "smoke-stub-provider.mjs");
  writeFileSync(path, STUB_PROVIDER_SOURCE);
  return path;
}

const PYTHON_PTY = String.raw`
import os, pty, subprocess, select, struct, fcntl, termios, time, json, signal, sys, re
agent_dir, mode, stub_ext, node_bin, pi_cli, ext_dir, allow_no_session = sys.argv[1:8]
with open(os.path.join(agent_dir, "settings.json"), "w") as handle:
    json.dump({"tuiMode": mode, "quietStartup": True}, handle)
steps = {"steps": [
    {"text": "pre activation reply", "delayMs": 1200},
    {"text": "planner reads file", "toolCalls": [{"name": "read", "arguments": {"path": os.path.join(agent_dir, "seed.txt")}}]},
    {"text": "planner accepted result"},
    {"text": "idle reply"},
    {"text": "idle reply"},
]}
json.dump(steps, open(os.path.join(agent_dir, "stub-script.json"), "w"))
open(os.path.join(agent_dir, "seed.txt"), "w").write("seed for read tool\n")
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 36, 120, 0, 0))
env = os.environ.copy()
env["PI_CODING_AGENT_DIR"] = agent_dir
env["TERM"] = "xterm-256color"
agent_cmd = [node_bin, pi_cli, "-e", stub_ext, "-e", ext_dir]
if allow_no_session == "1": agent_cmd.append("--no-session")
process = subprocess.Popen(
    agent_cmd,
    stdin=slave, stdout=slave, stderr=slave, cwd=agent_dir, env=env, close_fds=True)
os.close(slave)
output = bytearray()
def drain(seconds):
    deadline = time.time() + seconds
    while time.time() < deadline:
        ready, _, _ = select.select([master], [], [], 0.2)
        if not ready: continue
        try: chunk = os.read(master, 65536)
        except OSError: break
        if not chunk: break
        output.extend(chunk)
def plain_of(chunk):
    text = chunk.decode("utf-8", "replace")
    text = re.sub(r"\x1b\][^\x07]*(?:\x07|\x1b\\)", "", text)
    text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", text)
    return "".join(ch for ch in text if ch >= " " or ch in "\n\r\t")
def dock_segments(plain):
    out = []
    pattern = r"(?:Planner|Executor|Plan|Exec)\s+(?:●|✓|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏)"
    for match in re.finditer(pattern, plain):
        tail = plain[match.start():]
        end = tail.find("⚡ default")
        segment = tail[:end + len("⚡ default")] if end >= 0 else tail.split("\n", 1)[0]
        if "Tools" in segment:
            out.append(segment)
    return out
def snap(label, seconds):
    start = len(output)
    drain(seconds)
    plain = plain_of(output[start:])
    docks = dock_segments(plain)
    return {
        "label": label,
        "bytes": len(output) - start,
        "dock": len(docks) > 0,
        "dockWidths": [len(segment) for segment in docks],
        "inspector": "Orchestrator Inspector" in plain,
        "plain": plain[-12000:],
    }

drain(4.0)
result = {}
result["inactive"] = snap("inactive", 0.4)
os.write(master, b"First question\r")
drain(0.35)
os.write(master, b"/orchestrator on\r")
result["onDuringRun"] = snap("on-during-run", 2.2)
os.write(master, b"Second question\r")
result["afterActivation"] = snap("after-activation", 3.5)
os.write(master, b"/orchestrator status\r")
result["status"] = snap("status", 1.0)
os.write(master, b"\x1b")
drain(0.4)
os.write(master, b"\x1bo")
result["altO"] = snap("alt-o", 1.0)
os.write(master, b"\x1b")
drain(0.4)
whole = plain_of(output)
result["statusActive"] = "orchestrator: active (planner" in whole.lower()
result["cardReadDone"] = bool(re.search(r"›\s*read\s+", whole)) and bool(re.search(r"1\s+tools", whole))
result["readSnippet"] = [line[:600] for line in result["afterActivation"]["plain"].split("\n") if "read" in line.lower()][:4]
result["orchestratorRendered"] = "orchestrator" in whole.lower()
result["configRendered"] = "Config" in whole or "config" in whole
result["inspectorRendered"] = "Inspector" in whole
result["plannerRendered"] = "Planner" in whole or "plan" in whole.lower()
result["inactiveRendered"] = "inactive" in whole.lower()
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
process.send_signal(signal.SIGWINCH)
result["resize80"] = snap("resize-80x24", 1.5)
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 36, 120, 0, 0))
process.send_signal(signal.SIGWINCH)
result["resize120"] = snap("resize-120x36", 1.5)
os.write(master, b"/quit\r")
drain(1.0)
try:
    code = process.wait(timeout=5)
except subprocess.TimeoutExpired:
    process.send_signal(signal.SIGTERM)
    code = process.wait(timeout=5)
os.close(master)
text = output.decode("utf-8", "replace")
result["exit"] = code
result["cleanExit"] = code == 0
result["errors"] = {token: token.lower() in text.lower() for token in [
    "TypeError", "Uncaught", "Extension error", "setText is not a function", "clear is not a function", "Traceback"]}
print("SMOKE_RESULT:" + json.dumps(result))
`;

function ptyRun(mode, agentDir, stubPath) {
  const result = spawnSync("python3", ["-c", PYTHON_PTY, agentDir, mode, stubPath, PI, DURABLE_HOST ? DURABLE_ENTRY : PI_ENTRY, EXT_DIR, DURABLE_HOST ? "0" : "1"], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    maxBuffer: 8 * 1024 * 1024,
  });
  const line = (result.stdout ?? "").split("\n").find((entry) => entry.startsWith("SMOKE_RESULT:"));
  if (line === undefined) {
    return {
      exit: result.status,
      cleanExit: false,
      tokens: {},
      errors: {},
      parseError: result.stderr?.slice(-800) ?? "no SMOKE_RESULT line",
    };
  }
  return JSON.parse(line.slice("SMOKE_RESULT:".length));
}

async function proofC() {
  section("Proof C — real interactive PTY (fullscreen + regular, stub provider)");
  const stubPath = writeStubProvider();
  for (const mode of ["fullscreen", "regular"]) {
    const config = makeOrchestratorConfig(
      { provider: "smoke", id: "planner-smoke" },
      { provider: "smoke", id: "executor-smoke" },
    );
    const agentDir = makeAgentDir(`pty-${mode}`, config);
    const result = ptyRun(mode, agentDir, stubPath);
    const rendered = ["Orchestrator", "Config", "Inspector"].filter((token) => result.tokens?.[token] ?? result[`${token.toLowerCase()}Rendered`]);
    const crashed = Object.entries(result.errors ?? {}).filter(([, found]) => found).map(([token]) => token);
    expect(`C-${mode} clean exit with Orchestrator UI rendered and no uncaught exception`, result.cleanExit === true && rendered.length === 3 && crashed.length === 0, `exit=${result.exit} rendered=${rendered.join(",")} errors=${crashed.join(",")} ${result.parseError ?? ""}`);

    expect(`C-${mode} Dock grows from 0 rows to 1 row on activation`, result.inactive?.dock === false && result.afterActivation?.dock === true, `inactive=${result.inactive?.dock} active=${result.afterActivation?.dock}`);
    expect(`C-${mode} /orchestrator on during a run defers activation and leaves the Dock active`, result.onDuringRun?.dock === false && result.statusActive === true && result.afterActivation?.dock === true, `duringRun=${result.onDuringRun?.dock} statusActive=${result.statusActive}`);
    expect(`C-${mode} real read tool renderer updates without native-component errors`, result.cardReadDone === true && !result.errors?.["setText is not a function"] && !result.errors?.["clear is not a function"] && !result.errors?.TypeError, `cardReadDone=${result.cardReadDone} snippet=${JSON.stringify(result.readSnippet ?? [])} errors=${JSON.stringify(result.errors ?? {})}`);
    expect(`C-${mode} Alt+O opens the Inspector overlay`, result.altO?.inspector === true, `inspector=${result.altO?.inspector}`);
    const smallOk = result.resize80?.dock === true && (result.resize80?.dockWidths ?? []).every((width) => width <= 80);
    const backOk = result.resize120?.dock === true && (result.resize120?.dockWidths ?? []).every((width) => width <= 120);
    expect(`C-${mode} terminal resize 120x36 -> 80x24 -> 120x36 stays aligned`, smallOk && backOk, `small=${JSON.stringify(result.resize80?.dockWidths ?? [])} back=${JSON.stringify(result.resize120?.dockWidths ?? [])}`);
    expect(`C-${mode} zero TypeError/Uncaught/Extension error/Traceback tokens`, Object.values(result.errors ?? {}).every((found) => found === false), JSON.stringify(result.errors ?? {}));
  }
}

// ---------------------------------------------------------------------------
async function main() {
  if (!existsSync(PI_ENTRY) || !existsSync(join(HOST_PKG, "dist/index.js"))) {
    process.stdout.write(`SKIP: real pi installation not found at ${PI_ENTRY}\n`);
    process.exit(2);
  }
  for (const sibling of SIBLINGS) {
    if (!existsSync(sibling)) {
      process.stdout.write(`FAIL: expected sibling extension missing: ${sibling}\n`);
      process.exit(1);
    }
  }
  const only = process.env.SMOKE_ONLY?.split(",").map((name) => name.trim()).filter(Boolean);
  const should = (name) => only === undefined || only.includes(name);
  if (should("A")) await proofA();
  if (should("B")) await proofB();
  if (should("review")) await proofBReview();
  if (should("ask")) await proofBAsk();
  if (should("guard")) await proofBGuard();
  if (should("config")) await proofBConfig();
  if (should("C")) {
    // The Proof C stub provider imports stream classes from the upstream
    // pi-ai dist and registers them via registerProvider; that path is not
    // verified under the durable host (design C-04 / C-10), so it is skipped.
    if (DURABLE_HOST) {
      process.stdout.write("SKIP  Proof C interactive PTY (stub provider is not verified under the durable host)\n");
    } else {
      await proofC();
    }
  }

  section("Summary");
  const failed = checks.filter((check) => !check.ok);
  process.stdout.write(`${checks.length - failed.length}/${checks.length} checks passed\n`);
  for (const check of failed) process.stdout.write(`FAILED: ${check.label}  [${check.detail}]\n`);
  process.exit(failed.length === 0 ? 0 : 1);
}

// Run the proof suite only when executed directly (node test/smoke/smoke.mjs);
// imported as a module (durable-e2e.mjs reuses the helpers) nothing runs.
const DIRECT_RUN =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (DIRECT_RUN) {
  main().catch((error) => {
    process.stdout.write(`SMOKE HARNESS ERROR: ${error?.stack ?? String(error)}\n`);
    process.exit(1);
  });
}
