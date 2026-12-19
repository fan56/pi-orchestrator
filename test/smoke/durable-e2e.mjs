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
 * HARD ISOLATION: the durable process only ever sees the temporary agent dir;
 * the real `~/.pi/agent/experimental/durable-tui-sessions` listing is compared
 * before/after and must not gain entries. The mock listens on 127.0.0.1 only.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveDurableCliEntry } from "../../scripts/host-resolver.mjs";
import {
  createMockProvider,
  isExecutorRequest,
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

const PLAN =
  "# Durable e2e smoke plan\n\n## Goal\nRead the seed file and confirm its content.\n\n## Steps\n1. Read seed.txt.\n2. Report the file content.\n\n## Verification\n1. seed.txt was read successfully.";

const TASK = "Run the durable e2e smoke task: read seed.txt and report its content.";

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
    const withRolePrompt = mock.requests.filter((record) => /## Your role: (PLANNER|EXECUTOR)/.test(systemText(record.body)));
    expect("D4 assertion1: every request's system text carries a role prompt", withRolePrompt.length === mock.requests.length, `requests=${mock.requests.length} withRole=${withRolePrompt.length}`);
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
