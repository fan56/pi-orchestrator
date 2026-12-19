/**
 * WP-19: offline provider conversion test (design §5, sync-dsh-1.8.1).
 *
 * Evidence target: tail-state anchoring (design §4.3) must not break provider
 * prefix caching. The same conversation is projected at step k and step k+1
 * (only an assistant/toolResult pair added), each projection is fed through
 * pi-ai's real provider converters, and the captured request bodies must show:
 *
 *  1. no conversion/validation error is thrown;
 *  2. after stripping cache markers (`cache_control`, `cachePoint`), step k's
 *     `messages` JSON is a byte prefix of step k+1's (only the array's closing
 *     bracket differs);
 *  3. `<orchestrator-state` sits in the same message in both steps (and that
 *     message is a user message — the tail is merged, never a new message);
 *  4. no adjacent user messages anywhere (Bedrock rejects that shape).
 *
 * Zero network: the HTTP providers (anthropic-messages, openai-completions,
 * google-generative-ai) run with an injected `options.fetch` that records the
 * request body and returns a minimal legal SSE response. bedrock-converse-
 * stream routes through the AWS SDK, which does not honour `options.fetch`;
 * its payload is captured via `options.onPayload` (invoked on the fully
 * converted command input before sending) and the send itself lands on a dead
 * loopback endpoint, so the transport fails fast without leaving the machine.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  executorStateNotice,
  plannerStateNotice,
  staticOrchestratorPrompt,
  type ExecutorStateView,
  type PlannerStateView,
} from "../../src/core/prompts.ts";
import { projectContextWithSystem } from "../../src/runtime/tool-visibility.ts";
import { withToolsAdded } from "../integration/tail-state-helpers.ts";
import { normalizeContext } from "@earendil-works/pi-ai";
import type {
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Message,
  Model,
  ProviderStreams,
} from "@earendil-works/pi-ai";

// ---------------------------------------------------------------------------
// pi-ai per-API converters, resolved through the host loader's redirection.
// ---------------------------------------------------------------------------

const PI_AI_ENTRY = import.meta.resolve("@earendil-works/pi-ai");

async function lazyApi(rel: string, exportName: string): Promise<ProviderStreams> {
  const url = new URL(rel, PI_AI_ENTRY).href;
  const module = (await import(url)) as Record<string, unknown>;
  const factory = module[exportName];
  assert.equal(typeof factory, "function", `${rel} must export ${exportName}`);
  return (factory as () => ProviderStreams)();
}

const ANTHROPIC_API = await lazyApi("./api/anthropic-messages.lazy.js", "anthropicMessagesApi");
const OPENAI_API = await lazyApi("./api/openai-completions.lazy.js", "openAICompletionsApi");
const GOOGLE_API = await lazyApi("./api/google-generative-ai.lazy.js", "googleGenerativeAIApi");
const BEDROCK_API = await lazyApi("./api/bedrock-converse-stream.lazy.js", "bedrockConverseStreamApi");

// ---------------------------------------------------------------------------
// Conversation fixtures: one phase, two steps of the same session.
// ---------------------------------------------------------------------------

const PLAN = "# Fix core\n## Goal\nMake it work.\n## Steps\n1. edit\n## Acceptance criteria\n- tests pass";

const EXECUTOR_VIEW: ExecutorStateView = {
  plan: PLAN,
  notes: null,
  planTruncated: false,
  resume: false,
  stepCap: 30,
  toolFailThreshold: 2,
};

const PLANNER_VIEW: PlannerStateView = {
  plan: PLAN,
  reviewRound: 1,
  maxReviewRounds: 3,
  planTruncated: false,
  interrupted: false,
  resume: false,
  finalReview: false,
};

interface PhaseSpec {
  readonly name: string;
  readonly declaredTools: readonly string[];
  readonly hiddenToolNames: readonly string[];
  readonly tailState: string;
}

const EXECUTOR_PHASE: PhaseSpec = {
  name: "executor",
  declaredTools: ["orchestrator_handoff", "read", "edit", "bash"],
  hiddenToolNames: [],
  tailState: executorStateNotice(EXECUTOR_VIEW),
};

const PLANNER_PHASE: PhaseSpec = {
  name: "planner",
  declaredTools: ["orchestrator_handoff", "orchestrator_task_update", "read"],
  hiddenToolNames: ["orchestrator_task_update"],
  tailState: plannerStateNotice(PLANNER_VIEW),
};

const BASE_SYSTEM = "You are a coding agent inside the pi orchestrator.";
const TASK_PROMPT = "Explore the repo and report what you find.";

/** Step k conversation; step k+1 is this plus an assistant/toolResult pair. */
function baseStep1(api: string): Message[] {
  return [
    { role: "system", content: BASE_SYSTEM, timestamp: 0 },
    { role: "user", content: TASK_PROMPT, timestamp: 1 },
  ];
}

function baseStep2(api: string): Message[] {
  return [
    ...baseStep1(api),
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "README.md" } }],
      api,
      provider: "test",
      model: "test-model",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "read",
      content: [{ type: "text", text: "README.md contents" }],
      isError: false,
      timestamp: 3,
    },
  ];
}

/** Project one step through the production path under test. */
function project(messages: Message[], phase: PhaseSpec): Message[] {
  return projectContextWithSystem(withToolsAdded(messages, phase.declaredTools), {
    hiddenToolNames: phase.hiddenToolNames,
    rolePrompt: staticOrchestratorPrompt(),
    tailState: phase.tailState,
  });
}

function stepContexts(api: string, phase: PhaseSpec): ReturnType<typeof normalizeContext>[] {
  const messages1 = project(baseStep1(api), phase);
  const messages2 = project(baseStep2(api), phase);
  // streamSimple expects the normalized transcript shape providers receive.
  return [normalizeContext({ messages: messages1 }), normalizeContext({ messages: messages2 })];
}

// ---------------------------------------------------------------------------
// Model fixtures (catalog-free; every field providers actually read).
// ---------------------------------------------------------------------------

function makeModel(api: string, provider: string, baseUrl: string): Model<never> {
  return {
    id: "test-model",
    name: "Test Model",
    api,
    provider,
    baseUrl,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 200_000,
    maxTokens: 8_192,
  } as unknown as Model<never>;
}

// ---------------------------------------------------------------------------
// Offline capture: fetch replacement with minimal legal SSE responses.
// ---------------------------------------------------------------------------

interface CapturedRequest {
  readonly url: string;
  readonly body: unknown;
}

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function anthropicSse(): string {
  return [
    sseEvent("message_start", {
      type: "message_start",
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        content: [],
        model: "test-model",
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    }),
    sseEvent("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    sseEvent("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "ok" },
    }),
    sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
    sseEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
    sseEvent("message_stop", { type: "message_stop" }),
  ].join("");
}

function openaiSse(): string {
  const chunkBase = {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
  };
  return [
    `data: ${JSON.stringify({ ...chunkBase, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ ...chunkBase, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ ...chunkBase, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    `data: ${JSON.stringify({ ...chunkBase, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
}

function googleSse(): string {
  return `data: ${JSON.stringify({
    candidates: [
      {
        content: { parts: [{ text: "ok" }], role: "model" },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    modelVersion: "test-model",
    responseId: "resp-test",
  })}\n\n`;
}

async function decodeBody(raw: unknown): Promise<unknown> {
  if (typeof raw === "string") return raw.length > 0 ? JSON.parse(raw) : {};
  if (raw instanceof Uint8Array) return JSON.parse(new TextDecoder().decode(raw));
  return null;
}

function makeCapture(respond: () => string) {
  const requests: CapturedRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const body = await decodeBody(init?.body);
    requests.push({ url: url.href, body });
    return new Response(respond(), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  return { requests, fetchImpl };
}

async function drain(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

// ---------------------------------------------------------------------------
// Assertions on captured request bodies.
// ---------------------------------------------------------------------------

/** Keys providers attach as prompt-cache markers; stripped before comparisons. */
const CACHE_MARKER_KEYS = new Set(["cache_control", "cachePoint"]);

function stripCacheMarkers(value: unknown): unknown {
  // Anthropic attaches its cache breakpoint by rewriting a string user content
  // into a singleton `[{type: "text", text, cache_control}]` array (and it
  // always lands on the LAST message, so the same transcript text is a string
  // in step 1 and a wrapped block in step 2). Removing the marker includes
  // undoing that wrapper: string content and a singleton text block are the
  // same payload on the wire.
  if (
    Array.isArray(value) &&
    value.length === 1 &&
    value[0] !== null &&
    typeof value[0] === "object" &&
    "cache_control" in (value[0] as Record<string, unknown>) &&
    (value[0] as Record<string, unknown>).type === "text"
  ) {
    return (value[0] as { text: unknown }).text;
  }
  if (Array.isArray(value)) return value.map(stripCacheMarkers);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (!CACHE_MARKER_KEYS.has(key)) out[key] = stripCacheMarkers(child);
    }
    return out;
  }
  return value;
}

function roleOf(message: unknown): string | null {
  if (message === null || typeof message !== "object") return null;
  const role = (message as { role?: unknown }).role;
  return typeof role === "string" ? role : null;
}

/**
 * The needle is the phase-stable tail text in its JSON-escaped form: the
 * static role prompt itself contains `<orchestrator-state role=...>` samples,
 * so only the full notice text identifies the tail-carrying message.
 */
function tailNeedle(tailState: string): string {
  return JSON.stringify(tailState).slice(1, -1);
}

function anchorIndexOf(messages: readonly unknown[], needle: string): number {
  return messages.findIndex((message) => JSON.stringify(message).includes(needle));
}

interface BodyCheck {
  readonly label: string;
  /** The per-step converted message lists taken from the request body. */
  readonly step1Messages: readonly unknown[];
  readonly step2Messages: readonly unknown[];
  /** The tail notice text whose carrier message must be stable. */
  readonly tailState: string;
}

function assertTwoStepShape({ label, step1Messages, step2Messages, tailState }: BodyCheck): void {
  // (2) Prefix property: after stripping cache markers, step k's messages JSON
  // is a byte prefix of step k+1's. The array's closing bracket is the only
  // byte that must differ when step 2 appends messages.
  const json1 = JSON.stringify(stripCacheMarkers(step1Messages));
  const json2 = JSON.stringify(stripCacheMarkers(step2Messages));
  assert.ok(
    json2.startsWith(json1.slice(0, -1)),
    `${label}: step 1 messages must be a byte prefix of step 2 messages.\nstep1: ${json1.slice(0, 400)}\nstep2: ${json2.slice(0, 400)}`,
  );
  assert.ok(
    step2Messages.length > step1Messages.length,
    `${label}: step 2 must carry the added assistant/toolResult messages`,
  );

  // (3) The tail notice stays in the same message (and that message is user).
  const needle = tailNeedle(tailState);
  const anchor1 = anchorIndexOf(step1Messages, needle);
  const anchor2 = anchorIndexOf(step2Messages, needle);
  assert.ok(anchor1 >= 0, `${label}: step 1 carries no <orchestrator-state> anchor`);
  assert.ok(anchor2 >= 0, `${label}: step 2 carries no <orchestrator-state> anchor`);
  assert.equal(anchor2, anchor1, `${label}: anchor message index changed between steps`);
  assert.equal(roleOf(step1Messages[anchor1]), "user", `${label}: anchor is not a user message`);
  assert.equal(roleOf(step2Messages[anchor2]), "user", `${label}: anchor is not a user message`);

  // (4) No adjacent user messages (M9; Bedrock rejects that shape).
  for (let index = 1; index < step2Messages.length; index += 1) {
    const previous = roleOf(step2Messages[index - 1]);
    const current = roleOf(step2Messages[index]);
    assert.ok(
      !(current === "user" && previous === "user"),
      `${label}: adjacent user messages at indices ${index - 1}, ${index}.\nbody: ${JSON.stringify(step2Messages).slice(0, 600)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Provider matrix.
// ---------------------------------------------------------------------------

interface ProviderSpec {
  readonly api: string;
  readonly provider: string;
  readonly baseUrl: string;
  readonly streams: ProviderStreams;
}

const HTTP_PROVIDERS: readonly ProviderSpec[] = [
  { api: "anthropic-messages", provider: "anthropic", baseUrl: "https://api.anthropic.com", streams: ANTHROPIC_API },
  { api: "openai-completions", provider: "openai", baseUrl: "https://api.openai.com/v1", streams: OPENAI_API },
  {
    api: "google-generative-ai",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com",
    streams: GOOGLE_API,
  },
];

const HTTP_RESPONSES: Record<string, () => string> = {
  "anthropic-messages": anthropicSse,
  "openai-completions": openaiSse,
  "google-generative-ai": googleSse,
};

/** Per-provider message list extraction from a captured request body. */
function bodyMessages(api: string, body: unknown): readonly unknown[] {
  const record = (body ?? {}) as { messages?: unknown; contents?: unknown };
  if (api === "google-generative-ai") {
    assert.ok(Array.isArray(record.contents), "google request body must carry contents");
    return record.contents;
  }
  assert.ok(Array.isArray(record.messages), `${api} request body must carry messages`);
  return record.messages;
}

describe("tail-state provider shape (WP-19)", () => {
  for (const phase of [EXECUTOR_PHASE, PLANNER_PHASE]) {
    for (const spec of HTTP_PROVIDERS) {
      test(`${spec.api} [${phase.name}]: prefix cache shape survives tail anchoring`, async () => {
        const { requests, fetchImpl } = makeCapture(HTTP_RESPONSES[spec.api] ?? (() => ""));
        const [context1, context2] = stepContexts(spec.api, phase);
        const model = makeModel(spec.api, spec.provider, spec.baseUrl);
        const options = { apiKey: "test", fetch: fetchImpl };

        // (1) No conversion/validation error is thrown by either call.
        const events1 = await drain(spec.streams.streamSimple(model, context1, options));
        const events2 = await drain(spec.streams.streamSimple(model, context2, options));

        assert.equal(requests.length, 2, `${spec.api}: capture must see exactly two requests`);
        for (const request of requests) {
          assert.ok(
            request.url.startsWith(spec.baseUrl),
            `${spec.api}: request escaped the declared baseUrl: ${request.url}`,
          );
        }
        for (const events of [events1, events2]) {
          const last = events[events.length - 1];
          assert.ok(last, `${spec.api}: stream produced no events`);
          assert.notEqual(last.type, "error", `${spec.api}: stream ended in error: ${JSON.stringify(last)}`);
          assert.equal(last.type, "done", `${spec.api}: stream did not complete`);
        }

        const label = `${spec.api} [${phase.name}]`;
        assertTwoStepShape({
          label,
          step1Messages: bodyMessages(spec.api, requests[0].body),
          step2Messages: bodyMessages(spec.api, requests[1].body),
          tailState: phase.tailState,
        });
      });
    }

    test(`bedrock-converse-stream [${phase.name}]: prefix cache shape survives tail anchoring`, async () => {
      // The AWS SDK transport does not honour options.fetch (pi-ai 1.8.0
      // ProviderRequestOptions docs: adapters "may reject it"). Capture the
      // fully converted command input via options.onPayload instead; the send
      // targets a dead loopback endpoint so nothing leaves the machine.
      const payloads: unknown[] = [];
      const [context1, context2] = stepContexts("bedrock-converse-stream", phase);
      const model = makeModel(
        "bedrock-converse-stream",
        "amazon-bedrock",
        "http://127.0.0.1:1", // loopback, port 1: connection refused, explicit endpoint is always pinned for non-AWS URLs
      );
      const options = {
        apiKey: "test", // becomes a bearer token; no SigV4 credentials needed
        onPayload: (payload: unknown) => {
          payloads.push(payload);
          return undefined;
        },
      };

      const streams = BEDROCK_API;
      const events1 = await drain(streams.streamSimple(model, context1, options));
      const events2 = await drain(streams.streamSimple(model, context2, options));

      // (1) Conversion succeeded: both command inputs were fully built.
      assert.equal(payloads.length, 2, "bedrock: onPayload must see exactly two payloads");
      const label = `bedrock-converse-stream [${phase.name}]`;
      // The transport error is expected (dead endpoint); it must be a transport
      // failure, not a request-construction problem.
      for (const events of [events1, events2]) {
        const last = events[events.length - 1];
        assert.ok(last, "bedrock: stream produced no events");
        if (last.type === "error") {
          const message = JSON.stringify(last);
          assert.doesNotMatch(
            message,
            /ValidationException|SerializationException|UnrecognizedClient/i,
            `${label}: provider rejected the request payload: ${message}`,
          );
        }
      }

      assertTwoStepShape({
        label,
        step1Messages: bodyMessages("bedrock-converse-stream", payloads[0]),
        step2Messages: bodyMessages("bedrock-converse-stream", payloads[1]),
        tailState: phase.tailState,
      });
    });
  }
});

// ---------------------------------------------------------------------------
// B-1 regression: the slash-direct first request
// ---------------------------------------------------------------------------

/**
 * On the slash-skill direct path the run's FIRST request carries the expanded
 * skill block as its only user message, with the executor tail anchored into
 * that same message (`notify: false` — the commit must not steer a hidden
 * notice, because the first request has no assistant/toolResult pair between
 * the prompt and the notice, so a steered notice would land as a second
 * ADJACENT user message, a shape Bedrock-class providers reject).
 */
describe("slash-direct first request shape (B-1)", () => {
  const SKILL_PROMPT =
    '<skill name="repo-audit" location="/tmp/skills/repo-audit">\nAudit the repo end to end.\n</skill>';

  function directStep(api: string, withToolPair: boolean): Message[] {
    const base: Message[] = [
      { role: "system", content: BASE_SYSTEM, timestamp: 0 },
      { role: "user", content: SKILL_PROMPT, timestamp: 1 },
    ];
    if (!withToolPair) return base;
    return [...base, ...baseStep2(api).slice(-2)];
  }

  for (const spec of HTTP_PROVIDERS) {
    test(`${spec.api}: the direct first request has no adjacent user messages`, async () => {
      const { requests, fetchImpl } = makeCapture(HTTP_RESPONSES[spec.api] ?? (() => ""));
      const context1 = normalizeContext({
        messages: project(directStep(spec.api, false), EXECUTOR_PHASE),
      });
      const context2 = normalizeContext({
        messages: project(directStep(spec.api, true), EXECUTOR_PHASE),
      });
      const model = makeModel(spec.api, spec.provider, spec.baseUrl);
      const options = { apiKey: "test", fetch: fetchImpl };

      const events1 = await drain(spec.streams.streamSimple(model, context1, options));
      const events2 = await drain(spec.streams.streamSimple(model, context2, options));
      assert.equal(requests.length, 2, `${spec.api}: capture must see exactly two requests`);
      for (const events of [events1, events2]) {
        const last = events[events.length - 1];
        assert.notEqual(last.type, "error", `${spec.api}: stream ended in error`);
        assert.equal(last.type, "done", `${spec.api}: stream did not complete`);
      }

      assertTwoStepShape({
        label: `${spec.api} [slash-direct]`,
        step1Messages: bodyMessages(spec.api, requests[0].body),
        step2Messages: bodyMessages(spec.api, requests[1].body),
        tailState: EXECUTOR_PHASE.tailState,
      });
    });
  }

  test("bedrock-converse-stream [slash-direct]: the direct first request has no adjacent user messages", async () => {
    const payloads: unknown[] = [];
    const context1 = normalizeContext({
      messages: project(directStep("bedrock-converse-stream", false), EXECUTOR_PHASE),
    });
    const context2 = normalizeContext({
      messages: project(directStep("bedrock-converse-stream", true), EXECUTOR_PHASE),
    });
    const model = makeModel(
      "bedrock-converse-stream",
      "amazon-bedrock",
      "http://127.0.0.1:1",
    );
    const options = {
      apiKey: "test",
      onPayload: (payload: unknown) => {
        payloads.push(payload);
        return undefined;
      },
    };

    await drain(BEDROCK_API.streamSimple(model, context1, options));
    await drain(BEDROCK_API.streamSimple(model, context2, options));
    assert.equal(payloads.length, 2, "bedrock: onPayload must see exactly two payloads");

    assertTwoStepShape({
      label: "bedrock-converse-stream [slash-direct]",
      step1Messages: bodyMessages("bedrock-converse-stream", payloads[0]),
      step2Messages: bodyMessages("bedrock-converse-stream", payloads[1]),
      tailState: EXECUTOR_PHASE.tailState,
    });
  });
});
