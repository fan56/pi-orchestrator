/**
 * Local OpenAI-completions SSE mock provider for the durable end-to-end smoke
 * (C-10a). Binds to 127.0.0.1 only — no real model endpoint is ever contacted.
 *
 * The durable host resolves custom providers from `<PI_CODING_AGENT_DIR>/models.json`
 * with `api: "openai-completions"`; its pi-ai client posts to `<baseUrl>/chat/completions`
 * and parses standard `data: {...}` SSE chunks. This mock serves exactly that shape
 * and records every request body for the assertions in `durable-e2e.mjs`.
 *
 * Responses are scripted through a callback (`setScript`, which may be async
 * to hold a response behind an in-test gate) so C-10b can append additional
 * scenarios without changing the transport layer.
 */

import { createServer } from "node:http";

/** Parse every message content (string or content-part array) into plain text. */
function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("");
  }
  return "";
}

/** Concatenated text of all system/developer messages in a recorded request body. */
export function systemText(body) {
  return (body?.messages ?? [])
    .filter((message) => message?.role === "system" || message?.role === "developer")
    .map((message) => contentToText(message.content))
    .join("\n");
}

/** Number of system/developer messages in a request body (F9 measured value). */
export function systemMessageCount(body) {
  return (body?.messages ?? []).filter(
    (message) => message?.role === "system" || message?.role === "developer",
  ).length;
}

/** Sorted tool function names declared in a request body. */
export function toolNames(body) {
  return (body?.tools ?? [])
    .map((tool) => tool?.function?.name)
    .filter((name) => typeof name === "string")
    .sort();
}

/**
 * Orchestrator role selected by a recorded request body (WP-13a): the tail
 * `<orchestrator-state role="...">` notice rides the last non-system message,
 * so only non-system messages are scanned — the static system section merely
 * quotes `<orchestrator-state role="executor">` as sample text and must never
 * decide the role. Returns "planner" / "executor", or null when the request
 * carries no tail notice (inactive or host-only request).
 */
export function requestRole(body) {
  let role = null;
  for (const message of body?.messages ?? []) {
    if (message?.role === "system" || message?.role === "developer") continue;
    const text = contentToText(message?.content);
    for (const match of text.matchAll(/<orchestrator-state role="(planner|executor)"/g)) {
      role = match[1];
    }
  }
  return role;
}

/** True when the request's tail `<orchestrator-state>` notice selects the executor role. */
export function isExecutorRequest(body) {
  return requestRole(body) === "executor";
}

/**
 * Create the mock server. Returns `{ port, baseUrl, requests, setScript, scriptErrors, close }`.
 * The script callback receives `(record, index)` and returns
 * `{ text?, toolCalls?: [{name, arguments}], finishReason? }`; the default is one plain text reply.
 */
export async function createMockProvider({ defaultText = "mock plain reply" } = {}) {
  const requests = [];
  const scriptErrors = [];
  let script = null;
  let counter = 0;

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", async () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        body = {};
      }
      const index = counter++;
      const record = { index, method: req.method, url: req.url, body, at: Date.now() };
      requests.push(record);

      let scripted = { text: `${defaultText} ${index}` };
      if (script !== null) {
        try {
          scripted = (await script(record, index)) ?? scripted;
        } catch (error) {
          scriptErrors.push(`script #${index}: ${error?.stack ?? String(error)}`);
        }
      }

      const model = typeof body.model === "string" ? body.model : "mock-model";
      const usage = {
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 2,
      };
      const toolCalls = scripted.toolCalls ?? [];
      const finishReason = scripted.finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop");
      const chunkId = `chatcmpl-mock-${index}`;
      const chunkBase = {
        id: chunkId,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
      };

      if (body.stream === false) {
        const message = { role: "assistant", content: scripted.text ?? "" };
        if (toolCalls.length > 0) {
          message.tool_calls = toolCalls.map((call, callIndex) => ({
            id: `mockcall-${index}-${callIndex}`,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
          }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          `${JSON.stringify({
            id: chunkId,
            object: "chat.completion",
            created: chunkBase.created,
            model,
            choices: [{ index: 0, message, finish_reason: finishReason }],
            usage,
          })}\n`,
        );
        return;
      }

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const write = (delta, finish) => {
        res.write(
          `data: ${JSON.stringify({
            ...chunkBase,
            choices: [{ index: 0, delta, finish_reason: finish ?? null }],
          })}\n\n`,
        );
      };
      write({ role: "assistant", content: "" });
      if (typeof scripted.text === "string" && scripted.text.length > 0) {
        write({ content: scripted.text });
      }
      toolCalls.forEach((call, callIndex) => {
        write({
          tool_calls: [
            {
              index: callIndex,
              id: `mockcall-${index}-${callIndex}`,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
            },
          ],
        });
      });
      write({}, finishReason);
      res.write(
        `data: ${JSON.stringify({ ...chunkBase, choices: [], usage })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();

  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    scriptErrors,
    setScript(fn) {
      script = fn;
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
