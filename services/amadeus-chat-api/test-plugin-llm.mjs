import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  createPluginLlmService,
  isChatLlmModel,
  normalizeChatRequest,
  parseGroqDurationMs,
  parseGroqRateLimitHeaders,
} from "./plugin-llm.mjs";
import { handlePluginRoutes } from "./routes/plugins.mjs";
import { parsePluginManifest, PLUGIN_PERMISSIONS } from "./public/modules/plugin-manifest.js";
import { pluginServices } from "./public/modules/plugin-services.js";
import { runIsolated } from "./public/modules/plugin-isolated.js";
import { pluginInstallOverlay } from "./public/modules/plugin-access.js";

function makeSseResponse(chunks, { status = 200, headers = {} } = {}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      ...headers,
    },
  });
}

test("isChatLlmModel filters out whisper, tts, guard and inactive models", () => {
  assert.equal(isChatLlmModel({ id: "openai/gpt-oss-20b", active: true }), true);
  assert.equal(isChatLlmModel({ id: "qwen/qwen3.8-27b", active: true }), true);
  assert.equal(isChatLlmModel({ id: "whisper-large-v3", active: true }), false);
  assert.equal(isChatLlmModel({ id: "whisper-large-v3-turbo", active: true }), false);
  assert.equal(isChatLlmModel({ id: "canopylabs/orpheus-v1-english", active: true }), false);
  assert.equal(isChatLlmModel({ id: "meta-llama/llama-prompt-guard-2-86m", active: true }), false);
  assert.equal(isChatLlmModel({ id: "openai/gpt-oss-120b", active: false }), false);
});

test("parseGroqRateLimitHeaders extracts request/token quotas and retry-after", () => {
  const headers = new Headers({
    "x-ratelimit-limit-requests": "1000",
    "x-ratelimit-remaining-requests": "998",
    "x-ratelimit-reset-requests": "2m15s",
    "x-ratelimit-limit-tokens": "200000",
    "x-ratelimit-remaining-tokens": "195400",
    "x-ratelimit-reset-tokens": "4s",
    "retry-after": "12",
  });
  assert.deepEqual(parseGroqRateLimitHeaders(headers), {
    requestsLimit: 1000,
    requestsRemaining: 998,
    requestsReset: "2m15s",
    tokensLimit: 200000,
    tokensRemaining: 195400,
    tokensReset: "4s",
    retryAfterSec: 12,
  });
  assert.equal(parseGroqRateLimitHeaders(new Headers()), null);
});

test("normalizeChatRequest supports prompt/system shorthand, JSON mode, tools and rejects invalid input", () => {
  const simple = normalizeChatRequest(
    {
      system: "будь краток",
      prompt: "привет",
      temperature: 0.3,
      maxTokens: 256,
      responseFormat: {
        type: "json_schema",
        jsonSchema: { name: "reply", schema: { type: "object" }, strict: true },
      },
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "погода",
            parameters: { type: "object", properties: { city: { type: "string" } } },
          },
        },
      ],
      toolChoice: "auto",
      reasoningEffort: "low",
    },
    { defaultModel: "openai/gpt-oss-20b" }
  );

  assert.equal(simple.model, "openai/gpt-oss-20b");
  assert.deepEqual(simple.messages, [
    { role: "system", content: "будь краток" },
    { role: "user", content: "привет" },
  ]);
  assert.equal(simple.temperature, 0.3);
  assert.equal(simple.max_completion_tokens, 256);
  assert.deepEqual(simple.response_format, {
    type: "json_schema",
    json_schema: { name: "reply", schema: { type: "object" }, strict: true },
  });
  assert.equal(simple.tools.length, 1);
  assert.equal(simple.tools[0].function.name, "get_weather");
  assert.equal(simple.tool_choice, "auto");
  assert.equal(simple.reasoning_effort, "low");

  assert.throws(() => normalizeChatRequest({ model: "whisper-large-v3", prompt: "hi" }), /не является текстовой LLM/);
  assert.throws(() => normalizeChatRequest({ model: "openai/gpt-oss-20b", messages: [] }), /messages|prompt/);
  assert.throws(() => normalizeChatRequest({ model: "openai/gpt-oss-20b", prompt: "hi", temperature: 5 }), /temperature/);
  assert.throws(
    () => normalizeChatRequest({ model: "openai/gpt-oss-20b", messages: [{ role: "tool", content: "ok" }] }),
    /tool_call_id/
  );
});

test("createPluginLlmService lists models, caches them, calls chat with tools and parses 429 rateLimit", async () => {
  const calls = [];
  let nowTs = 1000;
  const service = createPluginLlmService({
    readApiKey: () => "gsk_test_secret_key",
    now: () => nowTs,
    fetchImpl: async (url, opts) => {
      calls.push({ url, method: opts.method, auth: opts.headers.Authorization, body: opts.body ? JSON.parse(opts.body) : null });
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "whisper-large-v3", owned_by: "OpenAI", context_window: 448, active: true },
              { id: "qwen/qwen3.8-27b", owned_by: "Alibaba Cloud", context_window: 131072, max_completion_tokens: 16384, active: true },
              { id: "openai/gpt-oss-20b", owned_by: "OpenAI", context_window: 131072, max_completion_tokens: 65536, active: true },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      const reqBody = JSON.parse(opts.body);
      if (reqBody.messages.at(-1)?.content === "trigger-429") {
        return new Response(JSON.stringify({ error: { message: "Rate limit reached", code: "rate_limit_exceeded" } }), {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "retry-after": "7",
            "x-ratelimit-remaining-requests": "0",
            "x-ratelimit-limit-requests": "100",
          },
        });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-1",
          model: reqBody.model,
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: "",
                reasoning: "нужно вызвать погоду",
                tool_calls: [
                  {
                    id: "call_abc",
                    type: "function",
                    function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 18, completion_tokens: 12, total_tokens: 30, total_time: 0.14 },
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "x-ratelimit-limit-requests": "1000",
            "x-ratelimit-remaining-requests": "999",
            "x-ratelimit-limit-tokens": "50000",
            "x-ratelimit-remaining-tokens": "49970",
          },
        }
      );
    },
  });

  const m1 = await service.listModels();
  assert.equal(m1.provider, "groq");
  assert.equal(m1.defaultModel, "openai/gpt-oss-20b");
  assert.deepEqual(m1.models.map((m) => m.id), ["openai/gpt-oss-20b", "qwen/qwen3.8-27b"]);

  // Cached hit
  nowTs += 1000;
  await service.listModels();
  assert.equal(calls.length, 1);

  const reply = await service.chat({
    prompt: "какая погода в Токио?",
    tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
  });
  assert.equal(reply.model, "openai/gpt-oss-20b");
  assert.equal(reply.reasoning, "нужно вызвать погоду");
  assert.equal(reply.finishReason, "tool_calls");
  assert.equal(reply.toolCalls.length, 1);
  assert.equal(reply.toolCalls[0].name, "get_weather");
  assert.deepEqual(reply.toolCalls[0].args, { city: "Tokyo" });
  assert.equal(reply.message.tool_calls[0].id, "call_abc");
  assert.equal(reply.usage.totalTokens, 30);
  assert.equal(reply.rateLimit.requestsRemaining, 999);
  assert.equal(calls[1].auth, "Bearer gsk_test_secret_key");

  await assert.rejects(
    () => service.chat({ model: "openai/gpt-oss-20b", prompt: "trigger-429" }),
    (err) => {
      assert.equal(err.status, 429);
      assert.equal(err.retryAfterSec, 7);
      assert.equal(err.rateLimit.requestsRemaining, 0);
      assert.doesNotMatch(err.message, /gsk_test_secret_key/);
      return true;
    }
  );
});

test("createPluginLlmService streams deltas, tool_calls, usage and rateLimit cleanly", async () => {
  const service = createPluginLlmService({
    readApiKey: () => "gsk_stream_key",
    fetchImpl: async () =>
      makeSseResponse(
        [
          'data: {"id":"cmpl-s1","model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"role":"assistant","reasoning":"думаю"}}]}\n\n',
          'data: {"id":"cmpl-s1","model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"при"}}]}\n\n',
          'data: {"id":"cmpl-s1","model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"вет","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"ping","arguments":"{\\"ok\\":"}}]}}]}\n\n',
          'data: {"id":"cmpl-s1","model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"true}"}}]},"finish_reason":"tool_calls"}],"x_groq":{"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}}\n\n',
          "data: [DONE]\n\n",
        ],
        {
          headers: {
            "x-ratelimit-limit-requests": "500",
            "x-ratelimit-remaining-requests": "499",
          },
        }
      ),
  });

  const opened = await service.openStream({ model: "openai/gpt-oss-20b", prompt: "скажи привет" });
  const events = [];
  for await (const ev of opened.events()) events.push(ev);

  assert.equal(events[0].type, "start");
  assert.equal(events[0].rateLimit.requestsRemaining, 499);
  const deltas = events.filter((e) => e.type === "delta");
  assert.equal(deltas.map((d) => d.text).join(""), "привет");
  assert.equal(deltas[0].reasoning, "думаю");

  const done = events.at(-1);
  assert.equal(done.type, "done");
  assert.equal(done.text, "привет");
  assert.equal(done.reasoning, "думаю");
  assert.equal(done.finishReason, "tool_calls");
  assert.deepEqual(done.toolCalls[0].args, { ok: true });
  assert.equal(done.usage.totalTokens, 15);
  assert.equal(done.rateLimit.requestsRemaining, 499);
});

test("handlePluginRoutes serves /app/api/plugins/llm/{models,chat,stream} over HTTP", async (t) => {
  const mockLlm = createPluginLlmService({
    readApiKey: () => "gsk_route_key",
    fetchImpl: async (url, opts) => {
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "openai/gpt-oss-20b", owned_by: "OpenAI", context_window: 131072, active: true }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      const reqBody = JSON.parse(opts.body);
      if (reqBody.stream) {
        return makeSseResponse([
          'data: {"id":"s-1","model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{"content":"ок!"}}]}\n\n',
          'data: {"id":"s-1","model":"openai/gpt-oss-20b","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
      return new Response(
        JSON.stringify({
          id: "c-1",
          model: reqBody.model,
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "готово" } }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
  });

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, "http://127.0.0.1");
    const handled = await handlePluginRoutes({
      req,
      res,
      pathname: urlObj.pathname,
      urlObj,
      owner: "42",
      pluginLlm: mockLlm,
    });
    if (!handled) {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const modelsRes = await fetch(`${base}/app/api/plugins/llm/models`);
  assert.equal(modelsRes.status, 200);
  const modelsJson = await modelsRes.json();
  assert.equal(modelsJson.ok, true);
  assert.equal(modelsJson.defaultModel, "openai/gpt-oss-20b");

  const badType = await fetch(`${base}/app/api/plugins/llm/chat`, { method: "POST", body: "hi" });
  assert.equal(badType.status, 415);

  const chatRes = await fetch(`${base}/app/api/plugins/llm/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "тест" }),
  });
  assert.equal(chatRes.status, 200);
  const chatJson = await chatRes.json();
  assert.equal(chatJson.text, "готово");
  assert.equal(chatJson.usage.totalTokens, 6);

  const streamRes = await fetch(`${base}/app/api/plugins/llm/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "стрим" }),
  });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get("content-type") || "", /text\/event-stream/);
  const sseText = await streamRes.text();
  const parsed = sseText
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => JSON.parse(l.slice(5).trim()));
  assert.equal(parsed[0].type, "start");
  assert.equal(parsed[1].type, "delta");
  assert.equal(parsed[1].text, "ок!");
  assert.equal(parsed[2].type, "done");
  assert.equal(parsed[2].text, "ок!");
});

test("plugin manifest, access modal and client SDK enforce llm permission and stream via fetch", async () => {
  assert.ok(PLUGIN_PERMISSIONS.llm);
  const explicit = parsePluginManifest("// @amadeus isolated\n// @amadeus permissions llm\nexport default () => {};");
  assert.deepEqual(explicit.errors, []);
  assert.deepEqual(explicit.permissions, ["llm"]);

  const inferred = parsePluginManifest("export default async (a) => { await a.llm.stream({ prompt: 'hi' }); };");
  assert.ok(inferred.permissions.includes("llm"));

  const overlay = pluginInstallOverlay(
    { cols: 64, rows: 24 },
    {
      id: "translator",
      name: "переводчик",
      mode: "install",
      manifest: explicit,
      requirements: { ok: true, checks: [], reasons: [] },
      finish: () => {},
    }
  );
  const installText = overlay.items
    .find((i) => i.id === "inst-scroll")
    .items.map((i) => i.text || "")
    .join(" ");
  assert.match(installText, /Groq/);

  const deniedCleanups = new Set();
  const deniedSvc = pluginServices(
    "no-llm",
    { getOwner: () => "42", api: async () => ({}) },
    deniedCleanups,
    null,
    { enforcedPermissions: new Set(["limits"]) }
  );
  await assert.rejects(() => deniedSvc.llm.models(), /нет разрешения плагина: llm/);
  await assert.rejects(() => deniedSvc.llm.chat({ prompt: "hi" }), /нет разрешения плагина: llm/);
  await assert.rejects(() => deniedSvc.llm.stream({ prompt: "hi" }), /нет разрешения плагина: llm/);

  const calls = [];
  const deltas = [];
  const events = [];
  const cleanups = new Set();
  const svc = pluginServices(
    "helper",
    {
      getOwner: () => "42",
      requestPluginAccess: () => true,
      async api(url, opts) {
        calls.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
        if (url.startsWith("/app/api/plugins/llm/models")) {
          return { ok: true, provider: "groq", defaultModel: "openai/gpt-oss-20b", models: [] };
        }
        return { ok: true, provider: "groq", model: "openai/gpt-oss-20b", text: "ответ", toolCalls: [], usage: null, rateLimit: null };
      },
      async fetch(url, opts) {
        calls.push({ url, body: JSON.parse(opts.body) });
        return makeSseResponse([
          'data: {"type":"start","provider":"groq","model":"openai/gpt-oss-20b","rateLimit":null}\n\n',
          'data: {"type":"delta","text":"раз "}\n\n',
          'data: {"type":"delta","text":"два"}\n\n',
          'data: {"type":"done","id":"s1","provider":"groq","model":"openai/gpt-oss-20b","text":"раз два","message":{"role":"assistant","content":"раз два"},"toolCalls":[],"finishReason":"stop","usage":{"totalTokens":5},"rateLimit":null}\n\n',
        ]);
      },
    },
    cleanups,
    null,
    { enforcedPermissions: new Set(["llm"]), approvedPermissions: new Set(["llm"]) }
  );

  const models = await svc.llm.models({ refresh: true });
  assert.equal(models.defaultModel, "openai/gpt-oss-20b");
  assert.equal(models.ok, undefined);
  assert.equal(calls[0].url, "/app/api/plugins/llm/models?refresh=1");

  const chat = await svc.llm.chat({ prompt: "привет" });
  assert.equal(chat.text, "ответ");
  assert.equal(calls[1].url, "/app/api/plugins/llm/chat");

  const streamed = await svc.llm.stream(
    { prompt: "посчитай", onEvent: (ev) => events.push(ev.type) },
    (chunk) => deltas.push(chunk.text)
  );
  assert.deepEqual(deltas, ["раз ", "два"]);
  assert.deepEqual(events, ["start", "delta", "delta", "done"]);
  assert.equal(streamed.text, "раз два");
  assert.equal(streamed.usage.totalTokens, 5);
});

test("runIsolated bridges llm.models, llm.chat, llm.stream events and llm.abort", async (t) => {
  const posted = [];
  let worker;
  class FakeWorker {
    constructor() {
      worker = this;
    }
    postMessage(data) {
      posted.push(data);
    }
    terminate() {}
  }
  const original = globalThis.Worker;
  globalThis.Worker = FakeWorker;
  t.after(() => {
    if (original) globalThis.Worker = original;
    else delete globalThis.Worker;
  });

  let aborted = false;
  const cleanups = new Set();
  const handle = {
    id: "iso-llm",
    name: "iso-llm",
    native: { available: false },
    webview: { available: false },
    llm: {
      async models(opts) {
        return { provider: "groq", defaultModel: "openai/gpt-oss-20b", refresh: Boolean(opts.refresh) };
      },
      async chat(opts) {
        if (opts.prompt === "fail") {
          const err = new Error("groq: rate limit");
          err.status = 429;
          err.data = { retryAfterSec: 5 };
          throw err;
        }
        return { text: "echo:" + opts.prompt };
      },
      async stream(opts) {
        opts.signal.addEventListener("abort", () => {
          aborted = true;
        });
        opts.onEvent({ type: "delta", text: "часть 1" });
        opts.onEvent({ type: "delta", text: "часть 2" });
        return { text: "часть 1часть 2", usage: { totalTokens: 7 } };
      },
    },
  };

  const ready = runIsolated("", handle, cleanups);
  await worker.onmessage({ data: { ready: true } });
  await ready;

  await worker.onmessage({ data: { n: 1, op: "llm.models", args: [101, { refresh: true }] } });
  assert.equal(posted.at(-1).value.defaultModel, "openai/gpt-oss-20b");

  await worker.onmessage({ data: { n: 2, op: "llm.chat", args: [102, { prompt: "hi" }] } });
  assert.equal(posted.at(-1).value.text, "echo:hi");

  await worker.onmessage({ data: { n: 3, op: "llm.chat", args: [103, { prompt: "fail" }] } });
  assert.equal(posted.at(-1).status, 429);
  assert.deepEqual(posted.at(-1).data, { retryAfterSec: 5 });

  await worker.onmessage({ data: { n: 4, op: "llm.stream", args: [104, { prompt: "go" }] } });
  const streamMsgs = posted.filter((m) => m.llmStream === 104);
  assert.equal(streamMsgs.length, 2);
  assert.equal(streamMsgs[0].event.text, "часть 1");
  assert.equal(posted.at(-1).value.text, "часть 1часть 2");

  // Verify cleanup aborts in-flight stream
  let resolveHang;
  handle.llm.stream = (opts) =>
    new Promise((resolve) => {
      opts.signal.addEventListener("abort", () => {
        aborted = true;
        resolve({ text: "" });
      });
      resolveHang = resolve;
    });
  const pending = worker.onmessage({ data: { n: 5, op: "llm.stream", args: [105, { prompt: "hang" }] } });
  await worker.onmessage({ data: { n: 6, op: "llm.abort", args: [105] } });
  await pending;
  assert.equal(aborted, true);
  resolveHang?.({ text: "" });
});

test("parseGroqDurationMs, getLimitsSnapshot persistence/expiry, and Groq virtual node modal", async (t) => {
  assert.equal(parseGroqDurationMs("14m24s"), (14 * 60 + 24) * 1000);
  assert.equal(parseGroqDurationMs("1h2m3s"), (3600 + 120 + 3) * 1000);
  assert.equal(parseGroqDurationMs("1.5s"), 1500);
  assert.equal(parseGroqDurationMs("500ms"), 500);
  assert.equal(parseGroqDurationMs(""), 0);

  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "groq-lim-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const limitsFile = path.join(tmpDir, "groq-llm-limits.json");

  let nowTs = 1_700_000_000_000;
  const service = createPluginLlmService({
    readApiKey: () => "gsk_lim_key",
    now: () => nowTs,
    limitsPath: limitsFile,
    fetchImpl: async (url) => {
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "openai/gpt-oss-20b", owned_by: "OpenAI", context_window: 131072, active: true },
              { id: "qwen/qwen3.8-27b", owned_by: "Alibaba Cloud", context_window: 131072, active: true },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          id: "c1",
          model: "openai/gpt-oss-20b",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "x-ratelimit-limit-requests": "100",
            "x-ratelimit-remaining-requests": "97",
            "x-ratelimit-reset-requests": "30m",
            "x-ratelimit-limit-tokens": "8000",
            "x-ratelimit-remaining-tokens": "7200",
            "x-ratelimit-reset-tokens": "10s",
          },
        }
      );
    },
  });

  // Before any call: available models listed, items empty
  const snapBefore = await service.getLimitsSnapshot();
  assert.equal(snapBefore.ok, true);
  assert.deepEqual(snapBefore.availableModels, ["openai/gpt-oss-20b", "qwen/qwen3.8-27b"]);
  assert.equal(snapBefore.items.length, 0);

  // After a chat call: persisted to disk with both windows
  await service.chat({ prompt: "hello" });
  assert.equal(fs.existsSync(limitsFile), true);
  const snapAfter = await service.getLimitsSnapshot({ force: true });
  assert.equal(snapAfter.items.length, 1);
  assert.equal(snapAfter.items[0].model, "openai/gpt-oss-20b");
  assert.equal(snapAfter.items[0].windows[0].remainingPercent, 97);
  assert.equal(snapAfter.items[0].windows[1].remainingPercent, 90);

  // Advance clock past 10s token reset -> TPM resets to 100%, RPD still 97%
  nowTs += 15_000;
  const snapExpiredTpm = await service.getLimitsSnapshot();
  assert.equal(snapExpiredTpm.items[0].windows[0].remainingPercent, 97);
  assert.equal(snapExpiredTpm.items[0].windows[1].remainingPercent, 100);
  assert.equal(snapExpiredTpm.items[0].windows[1].resetAt, 0);

  // Render Groq virtual node in limits modal & check divider above personal stats
  const { buildLimitsModal } = await import("./public/modules/limits.js");
  const groqState = {
    cols: 90,
    rows: 34,
    modal: { kind: "limits", nodeId: "groq", nodes: [{ id: "nd1", name: "nd1", online: true, engines: ["codex", "agy"] }] },
    me: { username: "@test", codexEnabled: true, agyEnabled: true },
    limits: {
      loading: false,
      sources: { groq: "done", personal: "done" },
      data: {
        groq: {
          ok: true,
          enabled: true,
          provider: "groq",
          llm: snapAfter,
          whisper: {
            ok: true,
            model: "whisper-large-v3",
            windows: [
              { label: "аудио / час", remainingPercent: 100, resetAt: 0 },
              { label: "запросы / день", remainingPercent: 100, resetAt: 0 },
            ],
          },
        },
        personal: {
          totalTokens: 1000,
          inputTokens: 600,
          outputTokens: 400,
          sessionsCount: 2,
          messagesCount: 10,
          agySessionsCount: 1,
          agyMessagesCount: 5,
          storageUsedBytes: 1024,
          storageQuotaBytes: 1024 * 1024,
          lastActiveAt: nowTs,
        },
      },
    },
  };
  const overlay = buildLimitsModal(
    {
      state: groqState,
      draw() {},
      loadLimits() {},
      nodeMenu(nodes, nodeId, onSelect) {
        return {
          type: "menu",
          text: "[нода:" + nodeId + "]",
          width: 12,
          options: nodes.map((n) => ({ text: n.name, onActivate: () => onSelect(n.id) })),
        };
      },
      modalCloseBtn: (id, w) => ({ id, type: "button", x: w - 5, y: 0, text: "[×]" }),
    },
    groqState.modal
  );
  const box = overlay.items.find((i) => i.id === "lm-box");
  const top = overlay.items.find((i) => i.id === "lm-scroll");
  const me = overlay.items.find((i) => i.id === "lm-me-scroll");
  const picker = overlay.items.find((i) => i.id === "lm-node");
  assert.ok(picker && picker.text.includes("groq"));
  assert.equal(picker.options.length, 2);
  assert.ok(box.dividers?.length === 1 && me.y > box.dividers[0]);
  const txt = (id) => {
    const it = [...top.items, ...me.items].find((x) => x.id === id);
    assert.ok(it, `missing ${id}`);
    return it.runs ? it.runs.map((r) => r.text).join("") : it.text;
  };
  assert.equal(txt("lm-gl-m-0"), "groq llm · openai/gpt-oss-20b");
  assert.match(txt("lm-gl-0-0"), /1д запр.*97%/);
  assert.match(txt("lm-gl-0-1"), /1м ток.*90%/);
  assert.match(txt("lm-gl-avail"), /qwen\/qwen3\.8-27b/);
  assert.equal(txt("lm-h-whisper"), "groq whisper · whisper-large-v3");
  assert.match(txt("lm-wh-0"), /1ч аудио.*100%/);
  assert.equal(txt("lm-h-me"), "личная статистика · @test");
  assert.equal(top.items.some((x) => x.id === "lm-h-codex"), false);
});

test("createPluginLlmService rotates healthy general models round-robin and excludes safeguard/allam", async () => {
  const seenModels = [];
  const service = createPluginLlmService({
    readApiKey: () => "gsk_rot_key",
    fetchImpl: async (url, opts) => {
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "allam-2-7b", owned_by: "SDAIA", active: true },
              { id: "openai/gpt-oss-120b", owned_by: "OpenAI", active: true },
              { id: "openai/gpt-oss-20b", owned_by: "OpenAI", active: true },
              { id: "openai/gpt-oss-safeguard-20b", owned_by: "OpenAI", active: true },
              { id: "qwen/qwen3.8-27b", owned_by: "Alibaba Cloud", active: true },
              { id: "whisper-large-v3", owned_by: "OpenAI", active: true },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      const reqBody = JSON.parse(opts.body);
      seenModels.push(reqBody.model);
      return new Response(
        JSON.stringify({
          id: `c-${seenModels.length}`,
          model: reqBody.model,
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: `from:${reqBody.model}` } }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "x-ratelimit-limit-requests": "100",
            "x-ratelimit-remaining-requests": "95",
          },
        }
      );
    },
  });

  const listed = await service.listModels();
  assert.deepEqual(listed.rotationModels, [
    "openai/gpt-oss-20b",
    "qwen/qwen3.8-27b",
    "openai/gpt-oss-120b",
  ]);
  assert.equal(listed.models.some((m) => m.id === "allam-2-7b"), true);
  assert.equal(listed.models.some((m) => m.id === "openai/gpt-oss-safeguard-20b"), true);

  const r1 = await service.chat({ prompt: "1" });
  const r2 = await service.chat({ prompt: "2" });
  const r3 = await service.chat({ prompt: "3", model: "auto" });
  const r4 = await service.chat({ prompt: "4" });

  assert.deepEqual(seenModels, [
    "openai/gpt-oss-20b",
    "qwen/qwen3.8-27b",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
  ]);
  assert.equal(r1.model, "openai/gpt-oss-20b");
  assert.equal(r2.model, "qwen/qwen3.8-27b");
  assert.equal(r3.model, "openai/gpt-oss-120b");
  assert.equal(r4.model, "openai/gpt-oss-20b");

  // Explicit model outside rotation pool still works when requested directly
  const explicit = await service.chat({ model: "allam-2-7b", prompt: "direct" });
  assert.equal(explicit.model, "allam-2-7b");
});

test("createPluginLlmService fails over on 429 in chat and stream, skips cooling models and recovers after retry-after", async () => {
  let nowTs = 1_800_000_000_000;
  const attempts = [];
  let gpt20Blocked = true;

  const service = createPluginLlmService({
    readApiKey: () => "gsk_failover_key",
    now: () => nowTs,
    fetchImpl: async (url, opts) => {
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "openai/gpt-oss-20b", active: true },
              { id: "qwen/qwen3.8-27b", active: true },
              { id: "openai/gpt-oss-120b", active: true },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      const reqBody = JSON.parse(opts.body);
      attempts.push({ model: reqBody.model, stream: Boolean(reqBody.stream) });

      if (reqBody.model === "openai/gpt-oss-20b" && gpt20Blocked) {
        return new Response(
          JSON.stringify({ error: { message: "Rate limit reached. Please try again in 30s.", code: "rate_limit_exceeded" } }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "retry-after": "30",
              "x-ratelimit-limit-requests": "100",
              "x-ratelimit-remaining-requests": "0",
              "x-ratelimit-reset-requests": "24h",
            },
          }
        );
      }
      if (reqBody.stream) {
        return makeSseResponse(
          [
            `data: {"id":"s-fo","model":"${reqBody.model}","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n`,
            `data: {"id":"s-fo","model":"${reqBody.model}","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\n`,
            "data: [DONE]\n\n",
          ],
          {
            headers: {
              "x-ratelimit-limit-requests": "100",
              "x-ratelimit-remaining-requests": "99",
            },
          }
        );
      }
      return new Response(
        JSON.stringify({
          id: "c-fo",
          model: reqBody.model,
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "x-ratelimit-limit-requests": "100",
            "x-ratelimit-remaining-requests": "99",
          },
        }
      );
    },
  });

  // 1) First chat tries gpt-oss-20b -> 429 -> transparently falls back to qwen/qwen3.8-27b
  const r1 = await service.chat({ prompt: "hello" });
  assert.equal(r1.model, "qwen/qwen3.8-27b");
  assert.deepEqual(attempts, [
    { model: "openai/gpt-oss-20b", stream: false },
    { model: "qwen/qwen3.8-27b", stream: false },
  ]);

  // 2) Next call skips cooling-down gpt-oss-20b without even calling it, moves to gpt-oss-120b
  attempts.length = 0;
  const r2 = await service.chat({ prompt: "second" });
  assert.equal(r2.model, "openai/gpt-oss-120b");
  assert.deepEqual(attempts, [{ model: "openai/gpt-oss-120b", stream: false }]);

  // 3) Next call wraps around and still skips cooling-down gpt-oss-20b -> goes to qwen/qwen3.8-27b
  attempts.length = 0;
  const r3 = await service.chat({ prompt: "third" });
  assert.equal(r3.model, "qwen/qwen3.8-27b");
  assert.deepEqual(attempts, [{ model: "qwen/qwen3.8-27b", stream: false }]);

  // 4) Explicit model WITH fallback: true skips cooling gpt-oss-20b and streams from next healthy model
  attempts.length = 0;
  const stream = await service.openStream({ model: "openai/gpt-oss-20b", fallback: true, prompt: "stream-fo" });
  const events = [];
  for await (const ev of stream.events()) events.push(ev);
  assert.equal(stream.model, "qwen/qwen3.8-27b");
  assert.equal(events.at(-1).model, "qwen/qwen3.8-27b");
  assert.deepEqual(attempts, [{ model: "qwen/qwen3.8-27b", stream: true }]);

  // 5) Advance past 30s retry-after (even though requestsResetAt was 24h!) -> gpt-oss-20b re-enters rotation
  nowTs += 31_000;
  gpt20Blocked = false;
  attempts.length = 0;
  const r4 = await service.chat({ prompt: "fourth" });
  const r5 = await service.chat({ prompt: "fifth" });
  assert.ok([r4.model, r5.model].includes("openai/gpt-oss-20b"));
});

test("createPluginLlmService skips pre-exhausted model from persisted limits file and supports custom models/env pool", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "groq-rot-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const limitsFile = path.join(tmpDir, "groq-llm-limits.json");

  const nowTs = 1_800_000_000_000;
  // Simulate legacy persisted cache without retryAfterAt (like production groq-llm-limits.json)
  fs.writeFileSync(
    limitsFile,
    JSON.stringify({
      updatedAt: nowTs - 60_000,
      models: {
        "openai/gpt-oss-20b": {
          model: "openai/gpt-oss-20b",
          requestsLimit: 100,
          requestsRemaining: 0,
          requestsResetAt: nowTs + 86_400_000,
          ok: false,
          error: "groq: Rate limit reached. Please try again in 14m24s.",
          updatedAt: nowTs - 60_000,
        },
      },
    }),
    "utf8"
  );

  const tried = [];
  const service = createPluginLlmService({
    readApiKey: () => "gsk_disk_key",
    now: () => nowTs,
    limitsPath: limitsFile,
    env: { AMADEUS_GROQ_MODEL_POOL: "openai/gpt-oss-20b, qwen/qwen3.8-27b" },
    fetchImpl: async (url, opts) => {
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "openai/gpt-oss-20b", active: true },
              { id: "qwen/qwen3.8-27b", active: true },
              { id: "openai/gpt-oss-120b", active: true },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      const reqBody = JSON.parse(opts.body);
      tried.push(reqBody.model);
      return new Response(
        JSON.stringify({
          id: "c-disk",
          model: reqBody.model,
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
  });

  const listed = await service.listModels();
  assert.deepEqual(listed.rotationModels, ["openai/gpt-oss-20b", "qwen/qwen3.8-27b"]);

  // Immediately skips openai/gpt-oss-20b from disk cache and goes straight to qwen/qwen3.8-27b
  const reply = await service.chat({ prompt: "hi" });
  assert.equal(reply.model, "qwen/qwen3.8-27b");
  assert.deepEqual(tried, ["qwen/qwen3.8-27b"]);

  // Priority rotation with explicit models array always picks first healthy model
  tried.length = 0;
  const p1 = await service.chat({ models: ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"], rotation: "priority", prompt: "p1" });
  const p2 = await service.chat({ models: ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"], rotation: "priority", prompt: "p2" });
  assert.equal(p1.model, "openai/gpt-oss-120b");
  assert.equal(p2.model, "openai/gpt-oss-120b");
  assert.deepEqual(tried, ["openai/gpt-oss-120b", "openai/gpt-oss-120b"]);
});

test("createPluginLlmService does not failover on 400/401 and probes earliest-recovering model when all exhausted", async () => {
  let nowTs = 1_800_000_000_000;
  const tried = [];
  let mode = "bad_request";

  const service = createPluginLlmService({
    readApiKey: () => "gsk_edge_key",
    now: () => nowTs,
    fetchImpl: async (url, opts) => {
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "openai/gpt-oss-20b", active: true },
              { id: "qwen/qwen3.8-27b", active: true },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      const reqBody = JSON.parse(opts.body);
      tried.push(reqBody.model);
      if (mode === "bad_request") {
        return new Response(JSON.stringify({ error: { message: "Invalid schema" } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      const retrySec = reqBody.model === "openai/gpt-oss-20b" ? "120" : "20";
      return new Response(JSON.stringify({ error: { message: "Rate limit reached" } }), {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "retry-after": retrySec,
          "x-ratelimit-limit-requests": "100",
          "x-ratelimit-remaining-requests": "0",
        },
      });
    },
  });

  // 400 must fail immediately without retrying other models
  await assert.rejects(() => service.chat({ prompt: "bad" }), (err) => err.status === 400);
  assert.equal(tried.length, 1);

  // Exhaust both models (one retries in 120s, the other in 20s)
  tried.length = 0;
  mode = "all_429";
  await assert.rejects(() => service.chat({ prompt: "all429" }), (err) => err.status === 429);
  assert.equal(tried.length, 2);

  // Next call when all exhausted probes ONLY the earliest-recovering model (qwen/qwen3.8-27b with 20s)
  tried.length = 0;
  await assert.rejects(() => service.chat({ prompt: "probe" }), (err) => err.status === 429);
  assert.deepEqual(tried, ["qwen/qwen3.8-27b"]);
});

