#!/usr/bin/env node
/**
 * C-10a — durable host end-to-end happy path over a local HTTP mock provider.
 *
 * Unlike smoke.mjs Proof C (in-process stub), this script runs the REAL
 * pi-durable-tui CLI (`--mode rpc`) with a temporary `PI_CODING_AGENT_DIR`
 * whose `models.json` declares an `openai-completions` provider whose
 * `baseUrl` points at a 127.0.0.1 SSE mock (see ./lib/mock-provider.mjs).
 * No real model endpoint is contacted; the mock drives a full orchestration
 * chain: planner handoff -> executor (denied handoff, read tool, report)
 * -> review -> done.
 *
 * Assertions (design §4.3 C-10a):
 *   1. request system text carries the role prompt; the system message count
 *      per request is recorded as the measured F9 value.
 *   2. planner requests declare `orchestrator_handoff`, executor requests do
 *      not; an executor handoff call is rejected by the tool_call hook.
 *   3. chain settles as execute -> review -> done; `/orchestrator status`
 *      reports `planner, done`; the anchor notice is injected exactly once.
 *
 * C-10b adds two more scenarios, each with its own durable process and mock:
 * queued-input timing (tags Q and N) and the six-round rejection (tag S), which
 * reverse-verifies the continuation budget (design §3.3, §4.3 assertion 4):
 * every review hands back to the executor, the 5th review becomes the final
 * one, its handoff is denied, and the chain still settles as done without the
 * host ever printing `continuation limit reached (5)`.
 *
 * HARD ISOLATION: the durable process only ever sees the temporary agent dir;
 * the real `~/.pi/agent/experimental/durable-tui-sessions` listing is compared
 * before/after and must not gain entries. The mock listens on 127.0.0.1 only.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveDurableCliEntry } from "../../scripts/host-resolver.mjs";
import {
  createMockProvider,
  isExecutorRequest,
  requestRole as orchestratorRequestRole,
  systemMessageCount,
  systemText,
  toolNames,
} from "./lib/mock-provider.mjs";
import {
  checks,
  expect,
  listRealDurableSessions,
  makeAgentDir,
  makeOrchestratorConfig,
  section,
} from "./smoke.mjs";

const REPO = resolve(import.meta.dirname, "../..");
// Extension root, overridable when smoke-testing an installed copy.
const EXT_DIR = process.env.PI_SMOKE_EXT_DIR || REPO;
const PI = process.execPath;

const HANDOFF_TOOL = "orchestrator_handoff";
const HANDOFF_BLOCK_TEXT = "only available to Planner";
const ANCHOR_TEXT = "Handoff accepted — you are the Executor now.";
const REVIEW_NOTICE_TEXT = "Executor stopped. Review its work against the Plan";
// C-10b six-round rejection needles, verbatim from src (NOTICES.finalReview in
// src/core/prompts.ts; FINAL_REVIEW_HANDOFF_BLOCK in src/runtime/hooks.ts).
const FINAL_REVIEW_NOTICE_TEXT =
  "Host continuation limit reached: this is the final review round. Do not call orchestrator_handoff — verify the work against the plan, then report the outcome to the user.";
const FINAL_REVIEW_HANDOFF_BLOCK_TEXT =
  "Review round limit reached (host continuation limit); report the outcome to the user.";

const PLAN =
  "# Durable e2e smoke plan\n\n## Goal\nRead the seed file and confirm its content.\n\n## Steps\n1. Read seed.txt.\n2. Report the file content.\n\n## Verification\n1. seed.txt was read successfully.";

const TASK = "Run the durable e2e smoke task: read seed.txt and report its content.";

// C-10b queued input timing scenario: a second user message is queued via RPC
// while the executor's first response is held by the mock; afterwards every
// post-settle request is logged to measure A-1 (compensation vs first request
// order) and A-2 (does the host start a follow-up run carrying the marker).
const MARKER_TEXT = "QUEUED-INPUT-MARKER";
const QUEUED_MESSAGE = `${MARKER_TEXT} follow-up: also report the byte size of seed.txt.`;
const FLUSH_PROBE_TEXT = "FLUSH-PROBE: report the current orchestrator session state.";
const PLAN_FOLLOWUP =
  "# Durable e2e queued follow-up plan\n\n## Goal\nReport the byte size of seed.txt.\n\n## Steps\n1. Report the size.\n\n## Verification\n1. The size was reported.";

/**
 * Resolve the pi-durable-tui CLI entry: PI_SMOKE_HOST_BIN (file or package
 * dir, same contract as smoke.mjs) first, then the global npm installation.
 */
function resolveDurableEntry() {
  const configured = process.env.PI_SMOKE_HOST_BIN;
  if (configured !== undefined && configured !== "") {
    let stat;
    try {
      stat = statSync(configured);
    } catch {
      // Neither file nor directory: reported by resolveDurableCliEntry below.
    }
    if (stat?.isFile()) return resolve(configured);
    return resolveDurableCliEntry(resolve(configured));
  }
  const globalRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  return resolveDurableCliEntry(join(globalRoot, "@aiwayds/pi-durable-tui"));
}

let DURABLE_ENTRY;
try {
  DURABLE_ENTRY = resolveDurableEntry();
} catch (error) {
  process.stdout.write(`SKIP: pi-durable-tui host not found (${error?.message ?? error})\n`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Minimal JSON-line RPC client for the durable host
// ---------------------------------------------------------------------------
function createRpcSession(child) {
  const events = [];
  const pending = new Map();
  let idSeq = 0;
  let buffer = "";
  const stripAnsi = (line) => line.trim().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const at = buffer.indexOf("\n");
      if (at < 0) break;
      const line = stripAnsi(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      if (line === "") continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      event.receivedAt = Date.now();
      events.push(event);
      // First-ask responder: the orchestration one-time decision-style ask
      // surfaces as a `select` dialog over RPC. Cancel it (the extension then
      // skips the ask and continues; no askStyle lands in the test config) so
      // the chain is not parked on the 5-minute ask timeout.
      if (
        event.type === "extension_ui_request" &&
        event.method === "select" &&
        typeof event.title === "string" &&
        event.title.startsWith("Decision style") &&
        typeof event.id === "string"
      ) {
        try {
          child.stdin.write(
            `${JSON.stringify({ type: "extension_ui_response", id: event.id, cancelled: true })}\n`,
          );
        } catch {
          // The child may already be gone; the scenario assertions handle that.
        }
      }
      if (typeof event.id === "string" && pending.has(event.id)) {
        const { resolve } = pending.get(event.id);
        pending.delete(event.id);
        resolve(event);
      }
    }
  });

  return {
    events,
    request(command, timeoutMs = 20_000) {
      const id = command.id ?? `rpc-${++idSeq}`;
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          const tail = events.slice(-6).map((event) => JSON.stringify(event).slice(0, 200));
          rejectPromise(new Error(`rpc ${id} timed out after ${timeoutMs}ms; recent events:\n${tail.join("\n")}`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (event) => {
            clearTimeout(timer);
            resolvePromise(event);
          },
        });
        child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
      });
    },
    waitFor(predicate, timeoutMs, label) {
      return new Promise((resolvePromise, rejectPromise) => {
        const started = Date.now();
        const timer = setInterval(() => {
          let matched = false;
          try {
            matched = predicate() === true;
          } catch {
            matched = false;
          }
          if (matched) {
            clearInterval(timer);
            resolvePromise();
          } else if (Date.now() - started > timeoutMs) {
            clearInterval(timer);
            const tail = events.slice(-8).map((event) => JSON.stringify(event).slice(0, 200));
            rejectPromise(new Error(`timeout waiting for ${label} (${timeoutMs}ms); recent events:\n${tail.join("\n")}`));
          }
        }, 50);
      });
    },
  };
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

// ---------------------------------------------------------------------------
// C-10b queued input timing scenario helpers
// ---------------------------------------------------------------------------
function requestRole(body) {
  // WP-13a: the role rides the tail `<orchestrator-state role="...">` notice
  // on the last non-system message; the static system section never decides
  // the role (it only quotes the tag as sample text).
  const tailRole = orchestratorRequestRole(body);
  if (tailRole !== null) return tailRole;
  if (systemText(body).includes("coding assistant running inside pi")) return "host-default";
  return "unknown";
}

function messageCensus(body) {
  const roles = {};
  for (const message of body?.messages ?? []) {
    const role = message?.role ?? "?";
    roles[role] = (roles[role] ?? 0) + 1;
  }
  return roles;
}

/** User-role messages carrying orchestrator bookkeeping (notice/marker/review). */
function userNoticeTexts(body) {
  return (body?.messages ?? [])
    .filter((message) => message?.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
    .filter((text) => text.includes("Orchestrator:") || text.includes(MARKER_TEXT) || text.includes(REVIEW_NOTICE_TEXT));
}

function describeRequest(record) {
  const body = record.body;
  const raw = JSON.stringify(body);
  const userMsgs = (body?.messages ?? [])
    .filter((message) => message?.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)).slice(0, 60).replace(/\s+/g, " "));
  return (
    `seq=${record.index} role=${requestRole(body)} marker=${raw.includes(MARKER_TEXT) ? "yes" : "no"} ` +
    `reviewNotice=${raw.includes(REVIEW_NOTICE_TEXT) ? "yes" : "no"} ` +
    `userNotices=${JSON.stringify(userNoticeTexts(body).map((text) => text.slice(0, 80)))} ` +
    `roles=${JSON.stringify(messageCensus(body))} userMsgs=${JSON.stringify(userMsgs.slice(0, 6))}`
  );
}

function compactRequest(record) {
  return `seq=${record.index} role=${requestRole(record.body)} marker=${JSON.stringify(record.body).includes(MARKER_TEXT) ? "yes" : "no"}`;
}

function lastSettleAt(events) {
  const settles = events.filter((event) => event.type === "agent_settled");
  return settles[settles.length - 1]?.receivedAt ?? 0;
}

/**
 * Ground truth after the child is gone: report every file the durable host
 * wrote under the temp agent dir's session root, the session metadata, and
 * whether the queued marker / probe texts were persisted anywhere.
 */
function dumpSessionTranscript(agentDir, tag = "Q") {
  const sessionsRoot = join(agentDir, "experimental", "durable-tui-sessions");
  let files = [];
  try {
    files = readdirSync(sessionsRoot, { recursive: true }).filter((name) => {
      const path = join(sessionsRoot, String(name));
      return statSync(path).isFile();
    });
  } catch {
    process.stdout.write(`MEASURED ${tag} session store: nothing found under ${sessionsRoot}\n`);
    return;
  }
  for (const file of files) {
    const path = join(sessionsRoot, String(file));
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch (error) {
      process.stdout.write(`MEASURED ${tag} session file ${file}: read failed ${String(error?.message ?? error).slice(0, 100)}\n`);
      continue;
    }
    const text = bytes.toString("latin1");
    const hits = [MARKER_TEXT, QUEUED_MESSAGE.slice(0, 40), FLUSH_PROBE_TEXT.slice(0, 30)]
      .map((needle) => `${needle.slice(0, 20)}=${text.includes(needle) ? "yes" : "no"}`)
      .join(" ");
    process.stdout.write(`MEASURED ${tag} session file ${file} bytes=${bytes.length} contains: ${hits}\n`);
    if (String(file).endsWith("session.json")) {
      try {
        const meta = JSON.parse(bytes.toString("utf8"));
        process.stdout.write(`MEASURED ${tag} session meta: id=${meta?.id} cwd=${meta?.cwd} updatedAt=${meta?.updatedAt}\n`);
      } catch {
        // Metadata is best-effort.
      }
    }
  }
}

/**
 * C-10b scenario: hold the executor's first response behind a gate, queue a
 * second user message through RPC while the run is in flight, release the
 * gate, then log every request the mock sees afterwards. Design-certain
 * behavior is hard-asserted (Q*); the A-1 / A-2 unknowns are only measured.
 * The attribution variant (withExtension: false) runs the identical timing
 * without the orchestrator extension (no -e, plus the host's --no-extensions)
 * and a plain-text stub, to attribute queued-input handling to host vs
 * extension.
 */
async function runQueuedInputTimingScenario({ label, withExtension }) {
  section(`Queued input timing (${label}) — user message queued while the executor response is held`);
  const tag = withExtension ? "Q" : "N";
  const mock = await createMockProvider({ defaultText: "mock reply" });
  const config = makeOrchestratorConfig(
    { provider: "smoke", id: "planner-smoke" },
    { provider: "smoke", id: "executor-smoke" },
  );
  const agentDir = makeAgentDir(
    withExtension ? "durable-e2e-queued" : "durable-e2e-queued-noext",
    withExtension ? config : undefined,
  );
  const modelsJson = {
    providers: {
      smoke: {
        name: "Smoke Mock",
        baseUrl: mock.baseUrl,
        apiKey: "smoke-local-mock-key",
        api: "openai-completions",
        models: [
          { id: "planner-smoke", name: "Planner Smoke", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 8192 },
          { id: "executor-smoke", name: "Executor Smoke", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 8192 },
        ],
      },
    },
  };
  writeFileSync(join(agentDir, "models.json"), `${JSON.stringify(modelsJson, null, 2)}\n`);
  writeFileSync(join(agentDir, "seed.txt"), "seed content for the queued input scenario\n");

  // Gate: the executor's first response resolves only when the queued input
  // has already been handed to the durable host.
  let openGate = () => {};
  const gatePromise = new Promise((resolve) => {
    openGate = resolve;
  });
  let firstRunResponseAt = 0;
  let executorResponses = 0;
  let plannerResponses = 0;
  let plainRequests = 0;
  let scriptCap = false;

  mock.setScript(async (record) => {
    if (mock.requests.length > 80) {
      scriptCap = true;
      return { text: "mock reply (script cap reached)" };
    }
    if (!withExtension) {
      // Attribution variant: no orchestrator roles exist; every response is
      // plain text and the very first request is held behind the gate.
      plainRequests += 1;
      if (plainRequests === 1) {
        await gatePromise;
        firstRunResponseAt = Date.now();
      }
      return { text: "Plain mock reply for the no-extension queued input scenario." };
    }
    const body = record.body;
    const raw = JSON.stringify(body);
    if (isExecutorRequest(body)) {
      executorResponses += 1;
      if (executorResponses === 1) {
        await gatePromise;
        return {
          text: "Reading the seed file for the queued input scenario.",
          toolCalls: [{ name: "read", arguments: { path: join(agentDir, "seed.txt") } }],
        };
      }
      return { text: "Executor: the request is acknowledged; the work is complete." };
    }
    plannerResponses += 1;
    if (raw.includes(REVIEW_NOTICE_TEXT)) {
      if (firstRunResponseAt === 0) firstRunResponseAt = Date.now();
      return { text: "Review complete: the executor read seed.txt and reported the result. The task is done." };
    }
    if (plannerResponses === 1) {
      return { text: "Planning the task.", toolCalls: [{ name: HANDOFF_TOOL, arguments: { plan: PLAN } }] };
    }
    // Any later planner request without the review notice is the first pass
    // of a fresh run (queued-input run or flush probe): hand off a plan so
    // every path stays a terminating orchestrator chain.
    return { text: "Planning the follow-up run.", toolCalls: [{ name: HANDOFF_TOOL, arguments: { plan: PLAN_FOLLOWUP } }] };
  });

  const spawnArgs = withExtension
    ? [DURABLE_ENTRY, "-e", EXT_DIR, "--mode", "rpc"]
    : // Without the orchestrator the host has no default-model selection, so
      // pin the route explicitly (same mock models as the orchestrator run).
      [DURABLE_ENTRY, "--no-extensions", "--mode", "rpc", "--provider", "smoke", "--model", "planner-smoke"];
  const child = spawn(PI, spawnArgs, {
    cwd: agentDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rpc = createRpcSession(child);
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((done) => child.on("close", (code) => done(code)));
  const hardStop = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }, 120_000);

  try {
    await rpc.request({ id: "q-models", type: "get_available_models" }, 30_000);
    if (withExtension) {
      await rpc.request({ id: "q-on", type: "prompt", message: "/orchestrator on" }, 30_000);
    }
    if (!withExtension) {
      // Guard the attribution premise: no orchestrator may be active.
      const orchestratorActive =
        rpc.events.some((event) => JSON.stringify(event).includes("orchestrator:")) ||
        rpc.events.some(
          (event) => event.type === "extension_ui_request" && String(event.message ?? "").includes("Orchestrator:"),
        );
      expect(`${tag}0 attribution premise: no orchestrator extension is loaded`, !orchestratorActive, `orchestratorEvents=${orchestratorActive}`);
    }
    await rpc.request({ id: "q-task", type: "prompt", message: TASK }, 30_000);

    // Wait until the gated first request reaches the mock (its response is
    // now held behind the gate), then queue the second user message. Without
    // the orchestrator there are no role prompts, so any request qualifies.
    await rpc.waitFor(
      () => (withExtension ? mock.requests.some((item) => isExecutorRequest(item.body)) : mock.requests.length >= 1),
      60_000,
      "gated first request",
    );
    await sleep(500);
    const queuedSentAt = Date.now();
    const queuedResultPromise = rpc
      .request({ id: "q-queued-input", type: "prompt", message: QUEUED_MESSAGE }, 90_000)
      .then(
        () => ({ accepted: true, detail: "rpc resolved" }),
        (error) => ({ accepted: false, detail: String(error?.message ?? error).slice(0, 200) }),
      );
    // Let the durable host receive and queue the input while still gated.
    await sleep(1_000);
    openGate();

    // Run 1 finishes: gated response -> (orchestrator chain) -> settle.
    await rpc.waitFor(
      () => firstRunResponseAt !== 0 && lastSettleAt(rpc.events) >= firstRunResponseAt,
      90_000,
      "run 1 final settle after the gated response",
    );
    const run1SettledAt = lastSettleAt(rpc.events);
    await sleep(300);

    // A-2 window: does the host start a follow-up run on its own (queued
    // input), and does the marker reach the model? windowRequests is
    // snapshotted BEFORE the flush probe so it only holds genuine
    // post-settle traffic.
    let followUpStarted = false;
    let windowRequests = [];
    try {
      await rpc.waitFor(() => mock.requests.some((item) => item.at > run1SettledAt), 15_000, "follow-up request after run 1 settle");
      followUpStarted = true;
    } catch {
      // No follow-up run within the window: recorded as the A-2 measurement.
    }
    if (followUpStarted) {
      try {
        await rpc.waitFor(() => {
          const latestRequestAt = mock.requests[mock.requests.length - 1]?.at ?? 0;
          return lastSettleAt(rpc.events) > run1SettledAt && Date.now() - latestRequestAt > 2_000;
        }, 90_000, "follow-up run quiesce (settle plus 2s request silence)");
        await sleep(300);
      } catch (error) {
        process.stdout.write(`MEASURED ${tag} follow-up run did not quiesce within 90s: ${String(error?.message ?? error).slice(0, 160)}\n`);
      }
    }
    // Snapshot now: the flush probe has not been sent yet, so everything
    // past run1SettledAt is genuine post-settle traffic.
    windowRequests = mock.requests.filter((item) => item.at > run1SettledAt);

    // Flush probe: a deliberate idle prompt. If the host still carries the
    // queued input (design's carriedRunInput), it must surface in the probe
    // run's first request; if the input was dropped, the probe stays clean.
    const probeSentAt = Date.now();
    let probeSettled = true;
    try {
      await rpc.request({ id: "q-probe", type: "prompt", message: FLUSH_PROBE_TEXT }, 60_000);
      await rpc.waitFor(() => lastSettleAt(rpc.events) >= probeSentAt, 60_000, "flush probe settle");
    } catch (error) {
      probeSettled = false;
      process.stdout.write(`MEASURED ${tag} flush probe did not settle within 60s: ${String(error?.message ?? error).slice(0, 160)}\n`);
    }
    await sleep(300);
    const probeRequests = mock.requests.filter((item) => item.at >= probeSentAt);
    process.stdout.write(`MEASURED ${tag} flush probe requests: ${probeRequests.length} settled=${probeSettled}\n`);
    probeRequests.slice(0, 6).forEach((item, i) => process.stdout.write(`MEASURED ${tag} probe ${i + 1}: ${describeRequest(item)}\n`));

    const queuedResult = await Promise.race([
      queuedResultPromise,
      sleep(5_000).then(() => ({ accepted: "unresolved", detail: "no rpc reply within 5s" })),
    ]);

    // Deliberate /orchestrator status probe; capture its full notice text.
    const statusCallAt = Date.now();
    let statusOutput = [];
    if (withExtension) {
      const eventsBeforeStatus = rpc.events.length;
      await rpc.request({ id: "q-status", type: "prompt", message: "/orchestrator status" }, 30_000);
      await sleep(300);
      statusOutput = rpc.events
        .slice(eventsBeforeStatus)
        .filter((event) => event.type === "extension_ui_request" && event.method === "notify" && typeof event.message === "string")
        .map((event) => event.message);
    }

    // ----------------------------------------------------------------
    // Measurements
    // ----------------------------------------------------------------
    const inFlightWindow = mock.requests.filter((item) => item.at >= queuedSentAt && item.at <= run1SettledAt);
    process.stdout.write(`MEASURED ${tag} in-flight window requests (queued input -> run 1 settle): ${inFlightWindow.length}\n`);
    inFlightWindow.slice(0, 12).forEach((item, i) => process.stdout.write(`MEASURED ${tag} in-flight ${i + 1}: ${compactRequest(item)}\n`));

    process.stdout.write(`MEASURED ${tag} post-settle window requests (no user action): ${windowRequests.length} followUpStarted=${followUpStarted}\n`);
    windowRequests.slice(0, 12).forEach((item, i) => process.stdout.write(`MEASURED ${tag} follow-up ${i + 1}: ${describeRequest(item)}\n`));

    if (followUpStarted && windowRequests.length > 0) {
      const first = windowRequests[0];
      const role = requestRole(first.body);
      process.stdout.write(
        `MEASURED A-1 first post-settle request: seq=${first.index} role=${role} ` +
          `(compensation ${role === "planner" ? "completed BEFORE the first request (planner role)" : "completed AFTER the first request (old role carried over)"})\n`,
      );
      const firstMarker = JSON.stringify(first.body).includes(MARKER_TEXT);
      process.stdout.write(
        `MEASURED A-2 host started a follow-up run after settle with no new user action: yes; ` +
          `marker in first follow-up request: ${firstMarker ? "yes" : "no"}; follow-up requests=${windowRequests.length}\n`,
      );
    } else {
      process.stdout.write("MEASURED A-1 no post-settle request observed within 15s: the queued-input run never issued a model request, so the compensation-vs-first-request order is not observable via traffic\n");
      const markerInProbe = probeRequests.some((item) => JSON.stringify(item.body).includes(MARKER_TEXT));
      process.stdout.write(
        `MEASURED A-2 host did NOT start a follow-up run after settle within 15s (no user action); ` +
          `marker never entered any model request; flush probe carried the marker: ${markerInProbe ? "yes" : "no"}\n`,
      );
    }

    const timeline = [];
    for (const event of rpc.events) {
      if ((event.receivedAt ?? 0) < queuedSentAt) continue;
      const eventLabel = `${event.type === "extension_ui_request" ? `ui:${event.method}` : String(event.type ?? "?")}@+${(event.receivedAt ?? 0) - queuedSentAt}ms`;
      if (timeline[timeline.length - 1]?.split("@")[0] !== eventLabel.split("@")[0]) timeline.push(eventLabel);
    }
    process.stdout.write(`MEASURED ${tag} event timeline after queued input (label@ms relative to the queued rpc): ${timeline.slice(0, 40).join(" -> ") || "(none)"}\n`);
    rpc.events
      .filter(
        (event) =>
          (event.receivedAt ?? 0) >= queuedSentAt &&
          ["agent_start", "agent_end", "agent_settled", "entry_appended"].includes(String(event.type)),
      )
      .slice(0, 24)
      .forEach((event) =>
        process.stdout.write(`MEASURED ${tag} event ${event.type}@+${(event.receivedAt ?? 0) - queuedSentAt}ms: ${JSON.stringify({ ...event, type: undefined, receivedAt: undefined }).slice(0, 700)}\n`),
      );
    process.stdout.write(`MEASURED ${tag} queued prompt rpc: accepted=${queuedResult.accepted} detail=${JSON.stringify(String(queuedResult.detail).slice(0, 160))}\n`);

    const spontaneous = rpc.events
      .filter(
        (event) =>
          event.type === "extension_ui_request" &&
          event.method === "notify" &&
          typeof event.message === "string" &&
          (event.receivedAt ?? 0) >= queuedSentAt &&
          (event.receivedAt ?? 0) < statusCallAt &&
          event.message.includes("Orchestrator:"),
      )
      .map((event) => event.message.split("\n")[0]);
    if (withExtension) {
      process.stdout.write(`MEASURED ${tag} spontaneous Orchestrator notices between queued input and status probe: ${spontaneous.length}${spontaneous.length > 0 ? ` ${JSON.stringify(spontaneous.slice(-4))}` : ""}\n`);
      process.stdout.write(`MEASURED ${tag} /orchestrator status probes during scenario: 1 (deliberate, post-quiesce); full output: ${JSON.stringify(statusOutput.join(" | "))}\n`);
    }
    process.stdout.write(
      `MEASURED ${tag} stderr patterns: continuationLimitReached=${/continuation limit reached/i.test(stderr)} ` +
        `extensionError=${/extension_error/i.test(stderr)} errorOrFailed=${/(error|failed)/i.test(stderr)}\n`,
    );

    // ----------------------------------------------------------------
    // Hard assertions over the design-certain parts
    // ----------------------------------------------------------------
    const extensionErrors = rpc.events.filter((event) => event.type === "extension_error" || event.type === "error");
    expect(`${tag}1 queued input scenario runs with zero extension errors`, extensionErrors.length === 0, `errors=${JSON.stringify(extensionErrors.slice(0, 2))}`);

    // Design-certain: the durable host accepts busy-time input at its boundary.
    expect(`${tag}2 the durable host accepted the busy-time queued prompt at its boundary (rpc resolved)`, queuedResult.accepted === true, `accepted=${queuedResult.accepted} detail=${JSON.stringify(String(queuedResult.detail).slice(0, 120))}`);

    // A-1/A-2 territory: whether the queued input ever reaches the model is
    // the measured unknown (design §4.3 assertion 5) — MEASURED, not asserted.
    const markerReached = mock.requests.some(
      (item) => item.at >= queuedSentAt && JSON.stringify(item.body).includes(MARKER_TEXT),
    );
    process.stdout.write(`MEASURED ${tag} marker reached a model request (in-flight / post-settle / probe): ${markerReached ? "yes" : "no"}\n`);

    expect(`${tag}3 scripted chain terminated by itself (script cap not hit)`, !scriptCap, `requests=${mock.requests.length} executor=${executorResponses} planner=${plannerResponses} plain=${plainRequests} scriptErrors=${mock.scriptErrors.length}`);
  } catch (error) {
    expect(`${tag}0 queued input scenario harness completed`, false, String(error?.message ?? error).slice(0, 300));
  } finally {
    clearTimeout(hardStop);
    try {
      child.stdin.end();
    } catch {
      // Already gone.
    }
    await Promise.race([
      exited,
      sleep(5_000).then(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        return -1;
      }),
    ]);
    // Ground truth after the child is gone: what the host/extension appended.
    dumpSessionTranscript(agentDir, tag);
    await mock.close();
  }
}

/**
 * C-10b scenario (design §3.3 / §4.3 assertion 4): the review-side planner
 * hands the task back to the executor after EVERY review round, so the chain
 * keeps spending executor→review continuations until the host cap of 5 is
 * reached. The orchestrator's continuation budget must make the 5th review
 * the final one: its request carries the finalReview notice, a handoff there
 * is hard-denied with the budget block reason, and the chain settles as done
 * — so the durable host never raises `continuation limit reached (5)` on
 * stderr and no extension_error is emitted.
 */
async function runSixRoundRejectionScenario() {
  section("Six-round rejection — every review hands back; the budget closes the 5th round");
  const tag = "S";
  const mock = await createMockProvider({ defaultText: "mock reply" });
  const config = makeOrchestratorConfig(
    { provider: "smoke", id: "planner-smoke" },
    { provider: "smoke", id: "executor-smoke" },
  );
  const agentDir = makeAgentDir("durable-e2e-six-round", config);
  const modelsJson = {
    providers: {
      smoke: {
        name: "Smoke Mock",
        baseUrl: mock.baseUrl,
        apiKey: "smoke-local-mock-key",
        api: "openai-completions",
        models: [
          { id: "planner-smoke", name: "Planner Smoke", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 8192 },
          { id: "executor-smoke", name: "Executor Smoke", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 8192 },
        ],
      },
    },
  };
  writeFileSync(join(agentDir, "models.json"), `${JSON.stringify(modelsJson, null, 2)}\n`);
  writeFileSync(join(agentDir, "seed.txt"), "seed content for the six-round rejection scenario\n");

  const chain = {
    executorRequests: 0,
    plannerRequests: 0,
    reviewRounds: 0,
    reviewIndexes: [],
    finalReviewFirstIndex: -1,
    blockSeen: false,
  };
  mock.setScript((record) => {
    const body = record.body;
    const raw = JSON.stringify(body);
    if (isExecutorRequest(body)) {
      chain.executorRequests += 1;
      return {
        text: `Executor round ${chain.executorRequests}: seed.txt was read and its content reported; the work is complete.`,
      };
    }
    chain.plannerRequests += 1;
    // The budget-denied handoff comes back as a tool result: close the final
    // review with a plain reply so the chain settles as done.
    if (raw.includes(FINAL_REVIEW_HANDOFF_BLOCK_TEXT)) {
      chain.blockSeen = true;
      return { text: "Review complete: the executor read seed.txt and reported the result. The task is done." };
    }
    // Reviews 1..4 carry the regular review notice; the final round carries
    // the finalReview notice instead of it.
    if (raw.includes(REVIEW_NOTICE_TEXT) || raw.includes(FINAL_REVIEW_NOTICE_TEXT)) {
      chain.reviewRounds += 1;
      chain.reviewIndexes.push(record.index);
      if (chain.finalReviewFirstIndex < 0 && raw.includes(FINAL_REVIEW_NOTICE_TEXT)) {
        chain.finalReviewFirstIndex = record.index;
      }
      // Pressure: even the final review tries to hand back once more; the
      // orchestrator must deny this call instead of spending a 6th
      // continuation the durable host would reject.
      return { text: "Review: sending the work back for another round.", toolCalls: [{ name: HANDOFF_TOOL, arguments: { plan: PLAN } }] };
    }
    // Initial planner pass: hand off the plan to the executor.
    return { text: "Planning the task.", toolCalls: [{ name: HANDOFF_TOOL, arguments: { plan: PLAN } }] };
  });

  // Isolation identical to the other scenarios: temp agent dir only.
  const child = spawn(PI, [DURABLE_ENTRY, "-e", EXT_DIR, "--mode", "rpc"], {
    cwd: agentDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rpc = createRpcSession(child);
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((done) => child.on("close", (code) => done(code)));
  const hardStop = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }, 150_000);

  const dumpSequence = () => {
    process.stdout.write(`MEASURED ${tag} request sequence (${mock.requests.length} requests):\n`);
    for (const record of mock.requests) {
      const raw = JSON.stringify(record.body);
      process.stdout.write(
        `MEASURED ${tag} seq=${record.index} role=${requestRole(record.body)} ` +
          `reviewNotice=${raw.includes(REVIEW_NOTICE_TEXT) ? "yes" : "no"} ` +
          `finalReviewNotice=${raw.includes(FINAL_REVIEW_NOTICE_TEXT) ? "yes" : "no"} ` +
          `handoffBlockedResult=${raw.includes(FINAL_REVIEW_HANDOFF_BLOCK_TEXT) ? "yes" : "no"} ` +
          `roles=${JSON.stringify(messageCensus(record.body))}\n`,
      );
    }
    process.stdout.write(`MEASURED ${tag} host continuations spent (executor->review transitions): ${chain.reviewRounds} (host hard cap 5)\n`);
  };

  let scenarioError = null;
  try {
    await rpc.request({ id: "s-models", type: "get_available_models" }, 30_000);
    await rpc.request({ id: "s-on", type: "prompt", message: "/orchestrator on" }, 30_000);
    await rpc.request({ id: "s-task", type: "prompt", message: TASK }, 30_000);
    await rpc.waitFor(
      () => {
        const last = mock.requests[mock.requests.length - 1];
        return (
          chain.blockSeen &&
          chain.executorRequests === 5 &&
          chain.reviewRounds === 5 &&
          last !== undefined &&
          lastSettleAt(rpc.events) >= last.at &&
          Date.now() - last.at > 2_000
        );
      },
      100_000,
      "six-round chain to settle and quiesce (5 reviews, blocked handoff, done)",
    );
    await sleep(300);

    const statusCallAt = Date.now();
    await rpc.request({ id: "s-status", type: "prompt", message: "/orchestrator status" }, 30_000);
    await sleep(300);
    const statusOutput = rpc.events
      .filter(
        (event) =>
          event.type === "extension_ui_request" &&
          event.method === "notify" &&
          typeof event.message === "string" &&
          (event.receivedAt ?? 0) >= statusCallAt,
      )
      .map((event) => event.message);

    // ------------------------------------------------------------------
    // Measurements
    // ------------------------------------------------------------------
    dumpSequence();
    process.stdout.write(
      `MEASURED ${tag} totals: requests=${mock.requests.length} planner=${chain.plannerRequests} executor=${chain.executorRequests} reviews=${chain.reviewRounds} handoffDenied=${chain.blockSeen ? "yes" : "no"}\n`,
    );
    process.stdout.write(`MEASURED ${tag} stderr patterns: continuationLimitReached5=${/continuation limit reached \(5\)/.test(stderr)} extensionError=${/extension_error/i.test(stderr)}\n`);

    // ------------------------------------------------------------------
    // Hard assertions (design §4.3 assertion 4)
    // ------------------------------------------------------------------
    expect(
      "S1 assertion4a: executor requests are exactly 5 (initial run + 4 hand-backs)",
      chain.executorRequests === 5,
      `executor=${chain.executorRequests} planner=${chain.plannerRequests} reviews=${chain.reviewRounds} requests=${mock.requests.length}`,
    );

    const fifthReviewIndex = chain.reviewIndexes[4];
    const finalReviewFirstSeen = mock.requests.findIndex((record) => JSON.stringify(record.body).includes(FINAL_REVIEW_NOTICE_TEXT));
    expect(
      "S2 assertion4b: the 5th review request is the final review — it first carries the full finalReview notice",
      chain.reviewRounds === 5 &&
        fifthReviewIndex !== undefined &&
        finalReviewFirstSeen === fifthReviewIndex,
      `reviewIndexes=${JSON.stringify(chain.reviewIndexes)} finalReviewFirstSeen=${finalReviewFirstSeen} needleInFifth=${fifthReviewIndex !== undefined ? JSON.stringify(mock.requests[fifthReviewIndex].body).includes(FINAL_REVIEW_NOTICE_TEXT) : "missing"}`,
    );

    const blockResultObserved = mock.requests.some((record) => JSON.stringify(record.body).includes(FINAL_REVIEW_HANDOFF_BLOCK_TEXT));
    expect(
      "S3 assertion4c: the handoff after the final review started is denied with the budget block reason",
      chain.blockSeen && blockResultObserved,
      `denied=${chain.blockSeen} blockReasonInContext=${blockResultObserved}`,
    );

    const doneStatus = statusOutput.find((message) => message.includes("active (planner, done)"));
    expect(
      "S4 assertion4d: /orchestrator status reports active (planner, done)",
      Boolean(doneStatus),
      `notices=${JSON.stringify(statusOutput.filter((message) => message.includes("Orchestrator:")).slice(-3))}`,
    );

    const hostLimitOnStderr = /continuation limit reached \(5\)/.test(stderr);
    const extErrorOnStderr = /extension_error/i.test(stderr);
    expect(
      "S5 assertion4e: stderr has no host continuation-limit error and no extension_error",
      !hostLimitOnStderr && !extErrorOnStderr,
      `hostLimit=${hostLimitOnStderr} extError=${extErrorOnStderr} stderr=${JSON.stringify(stderr.slice(0, 200))}`,
    );
  } catch (error) {
    scenarioError = error;
    dumpSequence();
  } finally {
    clearTimeout(hardStop);
    try {
      child.stdin.end();
    } catch {
      // Already gone.
    }
    await Promise.race([
      exited,
      sleep(5_000).then(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        return -1;
      }),
    ]);
    dumpSessionTranscript(agentDir, tag);
    await mock.close();
    if (scenarioError !== null) {
      expect("S0 six-round rejection scenario harness completed", false, String(scenarioError?.message ?? scenarioError).slice(0, 300));
    }
  }
}

// ---------------------------------------------------------------------------
async function main() {
  section("Durable e2e (C-10a) — real pi-durable-tui rpc run against a local SSE mock");
  const sessionsBefore = listRealDurableSessions();
  const mock = await createMockProvider({ defaultText: "mock reply" });

  const config = makeOrchestratorConfig(
    { provider: "smoke", id: "planner-smoke" },
    { provider: "smoke", id: "executor-smoke" },
  );
  const agentDir = makeAgentDir("durable-e2e", config);
  const modelsJson = {
    providers: {
      smoke: {
        name: "Smoke Mock",
        baseUrl: mock.baseUrl,
        apiKey: "smoke-local-mock-key",
        api: "openai-completions",
        models: [
          { id: "planner-smoke", name: "Planner Smoke", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 8192 },
          { id: "executor-smoke", name: "Executor Smoke", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 8192 },
        ],
      },
    },
  };
  writeFileSync(join(agentDir, "models.json"), `${JSON.stringify(modelsJson, null, 2)}\n`);
  writeFileSync(join(agentDir, "seed.txt"), "seed content for the executor read\n");

  // Scripted responses driving the whole chain (assertion 3's happy path plus
  // assertion 2's executor handoff denial).
  const chain = { executorRequests: 0, plannerRequests: 0, denialSent: false, readSent: false };
  mock.setScript((record) => {
    const body = record.body;
    if (isExecutorRequest(body)) {
      chain.executorRequests += 1;
      if (!chain.denialSent) {
        chain.denialSent = true;
        return {
          text: "Trying the handoff tool first.",
          toolCalls: [{ name: HANDOFF_TOOL, arguments: { plan: "Executor must not hand off." } }],
        };
      }
      if (!chain.readSent) {
        chain.readSent = true;
        return {
          text: "Reading the seed file.",
          toolCalls: [{ name: "read", arguments: { path: join(agentDir, "seed.txt") } }],
        };
      }
      return { text: "Executor: seed.txt was read successfully; the work is complete." };
    }
    chain.plannerRequests += 1;
    // The first planner request is the initial pass; every later planner
    // request is a review round (single-review happy path in C-10a).
    if (chain.plannerRequests > 1) {
      return { text: "Review complete: the executor read seed.txt and reported the result. The task is done." };
    }
    return { text: "Planning the task.", toolCalls: [{ name: HANDOFF_TOOL, arguments: { plan: PLAN } }] };
  });

  // The durable child never sees anything but the temporary agent dir.
  const child = spawn(PI, [DURABLE_ENTRY, "-e", EXT_DIR, "--mode", "rpc"], {
    cwd: agentDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rpc = createRpcSession(child);
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((done) => child.on("close", (code) => done(code)));
  const hardStop = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }, 120_000);

  let runError = null;
  try {
    const catalog = await rpc.request({ id: "models", type: "get_available_models" }, 30_000);
    const catalogModels = catalog?.data?.models ?? [];
    const plannerEntry = catalogModels.find((model) => model.provider === "smoke" && model.id === "planner-smoke");
    expect("D1 checkpoint: models.json smoke provider is in the durable catalog", Boolean(plannerEntry), `models=${catalogModels.length} smoke=${JSON.stringify(plannerEntry ? { api: plannerEntry.api, available: plannerEntry.available } : "missing")}`);

    await rpc.request({ id: "on", type: "prompt", message: "/orchestrator on" }, 30_000);
    const activateNotices = rpc.events
      .filter((event) => event.type === "extension_ui_request" && event.method === "notify" && typeof event.message === "string")
      .map((event) => event.message.split("\n")[0]);
    const blocked = activateNotices.find((message) => message.includes("not configured") || message.includes("No credentials") || message.includes("inactive"));
    expect("D2 checkpoint: /orchestrator on activates without credential/precondition warnings", blocked === undefined, `notices=${JSON.stringify(activateNotices.slice(0, 4))}`);

    await rpc.request({ id: "task", type: "prompt", message: TASK }, 30_000);
    await rpc.waitFor(
      () =>
        mock.requests.length >= 5 &&
        rpc.events.some(
          (event) =>
            event.type === "agent_settled" && (event.receivedAt ?? 0) >= (mock.requests[4]?.at ?? 0),
        ),
      60_000,
      "orchestration chain settle",
    );
    await sleep(500);

    const status = await rpc.request({ id: "status", type: "prompt", message: "/orchestrator status" }, 30_000);
    void status;
    await sleep(300);

    // ------------------------------------------------------------------
    // Assertions over the recorded HTTP traffic and RPC events
    // ------------------------------------------------------------------
    const extensionErrors = rpc.events.filter((event) => event.type === "extension_error" || event.type === "error");
    expect("D3 chain ran over real HTTP with zero extension errors", mock.requests.length >= 5 && extensionErrors.length === 0, `requests=${mock.requests.length} errors=${JSON.stringify(extensionErrors.slice(0, 2))}`);

    const systemCounts = mock.requests.map((record) => systemMessageCount(record.body));
    // WP-13a: the role prompt is a byte-invariant static system section; the
    // per-request role rides the tail `<orchestrator-state role="...">` notice
    // on the anchor user message instead of a system-section heading.
    const withRolePrompt = mock.requests.filter((record) => orchestratorRequestRole(record.body) !== null);
    expect("D4 assertion1: every request carries a tail <orchestrator-state> role notice", withRolePrompt.length === mock.requests.length, `requests=${mock.requests.length} withRole=${withRolePrompt.length}`);
    // F9 measured value (recorded, not a pass condition): system message count per request.
    process.stdout.write(
      `MEASURED F9 system message counts per request: [${systemCounts.join(", ")}] ` +
        `(planner=${chain.plannerRequests} executor=${chain.executorRequests})\n`,
    );

    const plannerTools = mock.requests
      .filter((record) => !isExecutorRequest(record.body))
      .map((record) => toolNames(record.body));
    const executorTools = mock.requests
      .filter((record) => isExecutorRequest(record.body))
      .map((record) => toolNames(record.body));
    expect(
      "D5 assertion2: planner requests declare orchestrator_handoff, executor requests do not",
      plannerTools.length > 0 &&
        plannerTools.every((tools) => tools.includes(HANDOFF_TOOL)) &&
        executorTools.length > 0 &&
        executorTools.every((tools) => !tools.includes(HANDOFF_TOOL)),
      `planner=${chain.plannerRequests} executor=${chain.executorRequests} plannerTools=${JSON.stringify(plannerTools[0] ?? [])} executorTools=${JSON.stringify(executorTools[0] ?? [])}`,
    );

    const denialObserved = mock.requests.some((record) => JSON.stringify(record.body).includes(HANDOFF_BLOCK_TEXT));
    expect("D6 assertion2: executor handoff call was rejected by the tool_call hook", chain.denialSent && denialObserved, `denialSent=${chain.denialSent} denialInContext=${denialObserved}`);

    // A-4 measured evidence (recorded, not a pass condition): where the review
    // notice reached the request context, if anywhere.
    const reviewNoticeRequest = mock.requests.findIndex((record) => JSON.stringify(record.body).includes(REVIEW_NOTICE_TEXT));
    let reviewNoticeRole = "not found";
    if (reviewNoticeRequest >= 0) {
      const carrying = mock.requests[reviewNoticeRequest].body.messages.find((message) =>
        JSON.stringify(message).includes(REVIEW_NOTICE_TEXT),
      );
      reviewNoticeRole = `request #${reviewNoticeRequest} role=${carrying?.role ?? "?"}`;
    }
    process.stdout.write(`MEASURED A-4 review notice location: ${reviewNoticeRole}\n`);

    const statusNotices = rpc.events
      .filter((event) => event.type === "extension_ui_request" && event.method === "notify" && typeof event.message === "string")
      .map((event) => event.message);
    const doneStatus = statusNotices.find((message) => message.includes("active (planner, done)"));
    expect("D7 assertion3: /orchestrator status reports active (planner, done)", Boolean(doneStatus), `notices=${JSON.stringify(statusNotices.filter((message) => message.includes("Orchestrator:")).slice(-3))}`);

    // Anchor notice: injected exactly once — every request that carries it
    // carries a single occurrence, and the first executor request has it.
    const anchorCounts = mock.requests.map((record) => JSON.stringify(record.body).split(ANCHOR_TEXT).length - 1);
    const anchorTotal = anchorCounts.reduce((sum, count) => sum + count, 0);
    const anchorRequests = anchorCounts.filter((count) => count > 0).length;
    const firstExecutorAnchor = anchorCounts[mock.requests.findIndex((record) => isExecutorRequest(record.body))] ?? 0;
    expect(
      "D8 assertion3: anchor notice injected exactly once (no duplication across the chain)",
      anchorTotal >= 1 && anchorRequests === anchorTotal && firstExecutorAnchor === 1,
      `total=${anchorTotal} requestsWithAnchor=${anchorRequests} occurrencesPerRequest=[${anchorCounts.join(",")}] firstExecutor=${firstExecutorAnchor}`,
    );

    // First ask: the client cancelled the Decision style select, and the chain
    // still ran to completion (skip = continue, no askStyle in the test config).
    const firstAskSelects = rpc.events.filter(
      (event) =>
        event.type === "extension_ui_request" &&
        event.method === "select" &&
        typeof event.title === "string" &&
        event.title.startsWith("Decision style"),
    );
    expect(
      "D11 first ask: the Decision style select was cancelled by the client and the chain still settled (planner, done)",
      firstAskSelects.length >= 1 && Boolean(doneStatus),
      `selectRequests=${firstAskSelects.length} titles=${JSON.stringify(firstAskSelects.map((event) => event.title))} doneStatus=${Boolean(doneStatus)}`,
    );

    expect("D9 durable rpc stderr has zero error output", !/(error|failed)/i.test(stderr), `stderr=${JSON.stringify(stderr.slice(0, 200))}`);
  } catch (error) {
    runError = error;
  } finally {
    clearTimeout(hardStop);
    try {
      child.stdin.end();
    } catch {
      // Already gone.
    }
    const code = await Promise.race([
      exited,
      sleep(5_000).then(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        return -1;
      }),
    ]);
    await mock.close();
    if (runError !== null) {
      process.stdout.write(`D0 harness error: ${runError?.stack ?? String(runError)}\n`);
    }
  }

  // C-10b: run the queued input timing scenario in a fresh durable process
  // (its own mock + temp agent dir) so the C-10a assertions above stay on the
  // phase-1 traffic only. The attribution variant reruns the identical
  // timing WITHOUT the orchestrator extension (plain-text stub, --no-extensions).
  await runQueuedInputTimingScenario({ label: "C-10b with orchestrator", withExtension: true });
  await runQueuedInputTimingScenario({ label: "C-10b no orchestrator (host-only attribution)", withExtension: false });
  // C-10b part 2: reverse-verify the continuation budget under six-round
  // rejection pressure (its own durable process + mock, design §4.3 assertion 4).
  await runSixRoundRejectionScenario();

  const sessionsAfter = listRealDurableSessions();
  const newSessions = sessionsAfter.filter((name) => !sessionsBefore.includes(name));
  expect("D10 isolation: no new session directory under the real ~/.pi durable-tui-sessions", newSessions.length === 0, `added=${JSON.stringify(newSessions)} before=${sessionsBefore.length} after=${sessionsAfter.length}`);

  section("Summary");
  const failed = checks.filter((check) => !check.ok);
  process.stdout.write(`${checks.length - failed.length}/${checks.length} checks passed\n`);
  for (const check of failed) process.stdout.write(`FAILED: ${check.label}  [${check.detail}]\n`);
  process.exit(failed.length === 0 && runError === null ? 0 : 1);
}

process.on("exit", () => {
  // Best-effort: mock-provider and smoke.mjs's temp root clean up their own
  // resources; nothing here can safely await.
});

main().catch((error) => {
  process.stdout.write(`DURABLE E2E HARNESS ERROR: ${error?.stack ?? String(error)}\n`);
  process.exit(1);
});
