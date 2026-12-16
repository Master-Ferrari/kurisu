// Server-side Groq LLM proxy for Amadeus plugins.
// Keeps the Groq API key strictly on the server while exposing chat completions,
// SSE streaming, model listing, JSON mode and tool calling to authenticated users.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 120_000;
const MODELS_TIMEOUT_MS = 10_000;
const MAX_MESSAGES = 200;
const MAX_TOOLS = 128;
const MAX_STOP = 4;
const MODEL_ID_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;

const NON_CHAT_MODEL_RE = /(?:^|[/._-])(?:whisper|orpheus|playai-tts|tts|prompt-guard|llama-guard)(?:$|[/._-])/i;
const NON_ROTATION_MODEL_RE = /(?:^|[/._-])(?:safeguard|guard|allam)(?:$|[/._-])/i;
const DEFAULT_429_COOLDOWN_MS = 60_000;
const TRANSIENT_COOLDOWN_MS = 30_000;
const MAX_ROUTING_MODELS = 32;

const PREFERRED_DEFAULT_MODELS = Object.freeze([
  "openai/gpt-oss-20b",
  "llama-3.3-70b-versatile",
  "llama-3.1-8b-instant",
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-120b",
]);

const VALID_ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);
const VALID_REASONING_EFFORTS = new Set(["none", "low", "medium", "high", "default"]);
const VALID_REASONING_FORMATS = new Set(["parsed", "raw", "hidden"]);
const VALID_ROTATION_MODES = new Set(["round-robin", "priority", "failover"]);

function extractRetryAfterMsFromMessage(message) {
  if (!message) return 0;
  const match = String(message).match(
    /try again in\s+((?:\d+(?:\.\d+)?\s*(?:ms|d|h|m|s)\s*)+)/i
  );
  if (!match) return 0;
  return parseGroqDurationMs(match[1]);
}

function isFailoverError(err) {
  if (!err) return false;
  const status = Number(err.upstreamStatus || err.status || 0);
  if (status === 429 || status === 503 || status === 404) return true;
  const code = String(err.code || "").toLowerCase();
  if (code === "model_decommissioned" || code === "model_not_found") return true;
  return false;
}

function httpError(status, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extra);
  return err;
}

export function readGroqApiKey({ env = process.env, fsModule = fs, homeDir = os.homedir() } = {}) {
  const envKey = String(env.GROQ_API_KEY || "").trim();
  if (envKey) return envKey;
  const keyPath = env.AMADEUS_GROQ_KEY_PATH || path.join(homeDir, ".config", "kurisu-stt-groq.key");
  try {
    return fsModule.readFileSync(keyPath, "utf8").trim();
  } catch {
    return "";
  }
}

export function isChatLlmModel(model) {
  if (!model || typeof model !== "object") return false;
  if (model.active === false) return false;
  const id = String(model.id || "").trim();
  if (!id || !MODEL_ID_RE.test(id)) return false;
  if (NON_CHAT_MODEL_RE.test(id)) return false;
  return true;
}

function parseIntHeader(headers, name) {
  const raw = headers?.get?.(name);
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseStringHeader(headers, name) {
  const raw = headers?.get?.(name);
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  return trimmed || null;
}

export function parseGroqDurationMs(raw) {
  if (raw === null || raw === undefined) return 0;
  const s = String(raw).trim().toLowerCase();
  if (!s) return 0;
  let totalMs = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(ms|h|m|s|d)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const val = Number(m[1]);
    if (!Number.isFinite(val)) continue;
    matched = true;
    const unit = m[2];
    if (unit === "d") totalMs += val * 86_400_000;
    else if (unit === "h") totalMs += val * 3_600_000;
    else if (unit === "m") totalMs += val * 60_000;
    else if (unit === "s") totalMs += val * 1_000;
    else if (unit === "ms") totalMs += val;
  }
  if (matched) return Math.max(0, Math.round(totalMs));
  const plain = Number(s);
  return Number.isFinite(plain) && plain > 0 ? Math.round(plain * 1000) : 0;
}

export function parseGroqRateLimitHeaders(headers) {
  if (!headers) return null;
  const requestsLimit = parseIntHeader(headers, "x-ratelimit-limit-requests");
  const requestsRemaining = parseIntHeader(headers, "x-ratelimit-remaining-requests");
  const requestsReset = parseStringHeader(headers, "x-ratelimit-reset-requests");
  const tokensLimit = parseIntHeader(headers, "x-ratelimit-limit-tokens");
  const tokensRemaining = parseIntHeader(headers, "x-ratelimit-remaining-tokens");
  const tokensReset = parseStringHeader(headers, "x-ratelimit-reset-tokens");
  const retryAfterSec = parseIntHeader(headers, "retry-after");
  if (
    requestsLimit === null &&
    requestsRemaining === null &&
    requestsReset === null &&
    tokensLimit === null &&
    tokensRemaining === null &&
    tokensReset === null &&
    retryAfterSec === null
  ) {
    return null;
  }
  return {
    requestsLimit,
    requestsRemaining,
    requestsReset,
    tokensLimit,
    tokensRemaining,
    tokensReset,
    ...(retryAfterSec !== null ? { retryAfterSec } : {}),
  };
}

function normalizeUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    promptTokens: num(rawUsage.prompt_tokens),
    completionTokens: num(rawUsage.completion_tokens),
    totalTokens: num(rawUsage.total_tokens),
    ...(rawUsage.queue_time !== undefined ? { queueTime: num(rawUsage.queue_time) } : {}),
    ...(rawUsage.prompt_time !== undefined ? { promptTime: num(rawUsage.prompt_time) } : {}),
    ...(rawUsage.completion_time !== undefined ? { completionTime: num(rawUsage.completion_time) } : {}),
    ...(rawUsage.total_time !== undefined ? { totalTime: num(rawUsage.total_time) } : {}),
  };
}

function formatToolCalls(rawToolCalls) {
  if (!Array.isArray(rawToolCalls) || !rawToolCalls.length) return [];
  return rawToolCalls.map((tc, idx) => {
    const fn = tc?.function && typeof tc.function === "object" ? tc.function : {};
    const name = String(fn.name || "");
    const rawArgs = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
    let args = null;
    try {
      args = rawArgs ? JSON.parse(rawArgs) : {};
    } catch {
      args = null;
    }
    return {
      id: String(tc?.id || `call_${idx}`),
      type: String(tc?.type || "function"),
      name,
      arguments: rawArgs,
      args,
    };
  });
}

function normalizeMessageContent(content) {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    if (!content.length || content.length > 64) {
      throw httpError(400, "массив частей content должен содержать от 1 до 64 элементов");
    }
    return content.map((part) => {
      if (!part || typeof part !== "object") {
        throw httpError(400, "некорректная часть content сообщения");
      }
      if (part.type === "text" && typeof part.text === "string") {
        return { type: "text", text: part.text };
      }
      if (part.type === "image_url" && part.image_url && typeof part.image_url.url === "string") {
        const url = part.image_url.url.trim();
        if (!/^(?:https?:\/\/|data:image\/)/i.test(url)) {
          throw httpError(400, "image_url должен быть http(s) или data:image/");
        }
        return {
          type: "image_url",
          image_url: {
            url,
            ...(typeof part.image_url.detail === "string" ? { detail: part.image_url.detail } : {}),
          },
        };
      }
      throw httpError(400, `неподдерживаемый тип части content: ${String(part.type || "")}`);
    });
  }
  throw httpError(400, "поле content сообщения должно быть строкой, массивом или null");
}

function normalizeMessages(body) {
  const out = [];
  if (typeof body.system === "string" && body.system.trim()) {
    out.push({ role: "system", content: body.system });
  }
  if (Array.isArray(body.messages)) {
    for (const raw of body.messages) {
      if (!raw || typeof raw !== "object") {
        throw httpError(400, "каждое сообщение в messages должно быть объектом");
      }
      const role = String(raw.role || "").trim();
      if (!VALID_ROLES.has(role)) {
        throw httpError(400, `недопустимая роль сообщения: ${role || "(пусто)"}`);
      }
      const msg = { role };
      if (raw.content === null) {
        msg.content = null;
      } else if (raw.content !== undefined) {
        msg.content = normalizeMessageContent(raw.content);
      } else if (role === "assistant" && Array.isArray(raw.tool_calls)) {
        msg.content = null;
      } else {
        throw httpError(400, "сообщение должно содержать content");
      }
      if (typeof raw.name === "string" && raw.name.trim()) {
        msg.name = raw.name.trim().slice(0, 64);
      }
      if (role === "tool") {
        const callId = String(raw.tool_call_id || raw.toolCallId || "").trim();
        if (!callId) throw httpError(400, "сообщение с ролью tool требует tool_call_id");
        msg.tool_call_id = callId.slice(0, 128);
      }
      const rawToolCalls = raw.tool_calls ?? raw.toolCalls;
      if (role === "assistant" && Array.isArray(rawToolCalls) && rawToolCalls.length) {
        msg.tool_calls = rawToolCalls.map((tc, i) => {
          if (!tc || typeof tc !== "object") throw httpError(400, "некорректный элемент tool_calls");
          const fn = tc.function && typeof tc.function === "object"
            ? {
                name: String(tc.function.name || ""),
                arguments:
                  typeof tc.function.arguments === "string"
                    ? tc.function.arguments
                    : JSON.stringify(tc.function.arguments ?? {}),
              }
            : {
                name: String(tc.name || ""),
                arguments:
                  typeof tc.arguments === "string"
                    ? tc.arguments
                    : JSON.stringify(tc.args ?? tc.arguments ?? {}),
              };
          if (!fn.name) throw httpError(400, "tool_calls требует имя функции");
          return {
            id: String(tc.id || `call_${i}`),
            type: "function",
            function: fn,
          };
        });
      }
      out.push(msg);
    }
  } else if (typeof body.prompt === "string" && body.prompt.trim()) {
    out.push({ role: "user", content: body.prompt });
  }
  if (!out.length) {
    throw httpError(400, "передай непустой массив messages или строку prompt");
  }
  if (out.length > MAX_MESSAGES) {
    throw httpError(400, `слишком много сообщений (максимум ${MAX_MESSAGES})`);
  }
  return out;
}

function normalizeResponseFormat(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw httpError(400, "responseFormat должен быть объектом");
  }
  const type = String(raw.type || "").trim();
  if (type === "text" || type === "json_object") {
    return { type };
  }
  if (type === "json_schema") {
    const spec = raw.json_schema || raw.jsonSchema;
    if (!spec || typeof spec !== "object" || typeof spec.name !== "string" || !spec.name.trim() || !spec.schema || typeof spec.schema !== "object") {
      throw httpError(400, "responseFormat json_schema требует json_schema: { name, schema }");
    }
    return {
      type: "json_schema",
      json_schema: {
        name: spec.name.trim().slice(0, 64),
        ...(typeof spec.description === "string" ? { description: spec.description } : {}),
        schema: spec.schema,
        ...(spec.strict !== undefined ? { strict: Boolean(spec.strict) } : {}),
      },
    };
  }
  throw httpError(400, `неподдерживаемый responseFormat.type: ${type || "(пусто)"}`);
}

function normalizeTools(rawTools) {
  if (rawTools === undefined || rawTools === null) return undefined;
  if (!Array.isArray(rawTools)) throw httpError(400, "tools должен быть массивом");
  if (rawTools.length > MAX_TOOLS) throw httpError(400, `слишком много tools (максимум ${MAX_TOOLS})`);
  if (!rawTools.length) return undefined;
  return rawTools.map((tool) => {
    if (!tool || typeof tool !== "object") throw httpError(400, "некорректное описание инструмента в tools");
    const fn = tool.type === "function" && tool.function && typeof tool.function === "object"
      ? tool.function
      : typeof tool.name === "string"
        ? tool
        : null;
    if (!fn || typeof fn.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(fn.name.trim())) {
      throw httpError(400, "инструмент в tools должен иметь валидное function.name");
    }
    return {
      type: "function",
      function: {
        name: fn.name.trim(),
        ...(typeof fn.description === "string" ? { description: fn.description } : {}),
        ...(fn.parameters && typeof fn.parameters === "object" ? { parameters: fn.parameters } : {}),
        ...(fn.strict !== undefined ? { strict: Boolean(fn.strict) } : {}),
      },
    };
  });
}

function normalizeToolChoice(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    if (!["none", "auto", "required"].includes(raw)) {
      throw httpError(400, "toolChoice должен быть none, auto, required или объектом функции");
    }
    return raw;
  }
  if (raw && typeof raw === "object" && raw.type === "function" && typeof raw.function?.name === "string" && raw.function.name.trim()) {
    return { type: "function", function: { name: raw.function.name.trim() } };
  }
  throw httpError(400, "некорректное значение toolChoice");
}

function checkNumber(value, name, min, max, { integer = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || n < min || n > max) {
    throw httpError(400, `${name} должно быть ${integer ? "целым " : ""}числом от ${min} до ${max}`);
  }
  return n;
}

function assertChatModelId(id) {
  const clean = String(id || "").trim();
  if (!clean || !MODEL_ID_RE.test(clean)) {
    throw httpError(400, "некорректный идентификатор модели");
  }
  if (NON_CHAT_MODEL_RE.test(clean)) {
    throw httpError(400, `модель «${clean}» не является текстовой LLM`);
  }
  return clean;
}

function normalizeRoutingOptions(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "ожидается JSON-объект запроса");
  }
  const rawModel = typeof body.model === "string" ? body.model.trim() : "";
  const isAutoModel = !rawModel || rawModel.toLowerCase() === "auto";
  const explicitModel = isAutoModel ? "" : assertChatModelId(rawModel);

  let explicitModels = null;
  if (body.models !== undefined && body.models !== null) {
    if (!Array.isArray(body.models) || !body.models.length || body.models.length > MAX_ROUTING_MODELS) {
      throw httpError(400, `models должен быть массивом от 1 до ${MAX_ROUTING_MODELS} моделей`);
    }
    explicitModels = [];
    const seen = new Set();
    for (const item of body.models) {
      if (typeof item !== "string") {
        throw httpError(400, "каждый элемент models должен быть строкой");
      }
      const clean = assertChatModelId(item);
      if (!seen.has(clean)) {
        seen.add(clean);
        explicitModels.push(clean);
      }
    }
  }

  let rotation = "";
  if (body.rotation !== undefined && body.rotation !== null && body.rotation !== "") {
    const val = String(body.rotation).trim().toLowerCase();
    if (!VALID_ROTATION_MODES.has(val)) {
      throw httpError(400, "некорректный режим rotation (допустимо: round-robin, priority, failover)");
    }
    rotation = val;
  }

  const fallback =
    body.fallback !== undefined && body.fallback !== null
      ? Boolean(body.fallback)
      : isAutoModel || Boolean(explicitModels?.length);

  return { isAutoModel, explicitModel, explicitModels, rotation, fallback };
}

export function normalizeChatRequest(body, { defaultModel = "" } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "ожидается JSON-объект запроса");
  }
  const rawModel = typeof body.model === "string" ? body.model.trim() : "";
  const model = assertChatModelId(
    (rawModel && rawModel.toLowerCase() !== "auto" ? rawModel : "") || String(defaultModel || "").trim()
  );

  const payload = {
    model,
    messages: normalizeMessages(body),
  };

  if (body.temperature !== undefined && body.temperature !== null) {
    payload.temperature = checkNumber(body.temperature, "temperature", 0, 2);
  }
  const topP = body.topP ?? body.top_p;
  if (topP !== undefined && topP !== null) {
    payload.top_p = checkNumber(topP, "topP", 0, 1);
  }
  const maxTokens = body.maxCompletionTokens ?? body.max_completion_tokens ?? body.maxTokens ?? body.max_tokens;
  if (maxTokens !== undefined && maxTokens !== null) {
    payload.max_completion_tokens = checkNumber(maxTokens, "maxTokens", 1, 131072, { integer: true });
  }
  if (body.stop !== undefined && body.stop !== null) {
    if (typeof body.stop === "string") {
      payload.stop = body.stop;
    } else if (Array.isArray(body.stop) && body.stop.length <= MAX_STOP && body.stop.every((s) => typeof s === "string")) {
      payload.stop = body.stop;
    } else {
      throw httpError(400, `stop должен быть строкой или массивом до ${MAX_STOP} строк`);
    }
  }
  if (body.seed !== undefined && body.seed !== null) {
    payload.seed = checkNumber(body.seed, "seed", -2147483648, 2147483647, { integer: true });
  }
  const presencePenalty = body.presencePenalty ?? body.presence_penalty;
  if (presencePenalty !== undefined && presencePenalty !== null) {
    payload.presence_penalty = checkNumber(presencePenalty, "presencePenalty", -2, 2);
  }
  const frequencyPenalty = body.frequencyPenalty ?? body.frequency_penalty;
  if (frequencyPenalty !== undefined && frequencyPenalty !== null) {
    payload.frequency_penalty = checkNumber(frequencyPenalty, "frequencyPenalty", -2, 2);
  }

  const responseFormat = normalizeResponseFormat(body.responseFormat ?? body.response_format);
  if (responseFormat) payload.response_format = responseFormat;

  const tools = normalizeTools(body.tools);
  if (tools) payload.tools = tools;

  const toolChoice = normalizeToolChoice(body.toolChoice ?? body.tool_choice);
  if (toolChoice !== undefined) payload.tool_choice = toolChoice;

  const parallelToolCalls = body.parallelToolCalls ?? body.parallel_tool_calls;
  if (parallelToolCalls !== undefined && parallelToolCalls !== null) {
    payload.parallel_tool_calls = Boolean(parallelToolCalls);
  }

  const reasoningEffort = body.reasoningEffort ?? body.reasoning_effort;
  if (reasoningEffort !== undefined && reasoningEffort !== null && reasoningEffort !== "") {
    const val = String(reasoningEffort).trim().toLowerCase();
    if (!VALID_REASONING_EFFORTS.has(val)) {
      throw httpError(400, "некорректный reasoningEffort");
    }
    payload.reasoning_effort = val;
  }

  const reasoningFormat = body.reasoningFormat ?? body.reasoning_format;
  if (reasoningFormat !== undefined && reasoningFormat !== null && reasoningFormat !== "") {
    const val = String(reasoningFormat).trim().toLowerCase();
    if (!VALID_REASONING_FORMATS.has(val)) {
      throw httpError(400, "некорректный reasoningFormat");
    }
    payload.reasoning_format = val;
  }

  return payload;
}

function buildNormalizedCompletion({ id = "", model = "", content = "", reasoning = "", rawToolCalls = [], finishReason = null, usage = null, rateLimit = null }) {
  const toolCalls = formatToolCalls(rawToolCalls);
  const message = {
    role: "assistant",
    content: content || (toolCalls.length ? null : ""),
    ...(reasoning ? { reasoning } : {}),
    ...(toolCalls.length
      ? {
          tool_calls: rawToolCalls.map((tc, i) => ({
            id: String(tc.id || `call_${i}`),
            type: "function",
            function: {
              name: String(tc.function?.name || ""),
              arguments: typeof tc.function?.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
            },
          })),
        }
      : {}),
  };
  return {
    id: String(id || ""),
    provider: "groq",
    model: String(model || ""),
    text: String(content || ""),
    ...(reasoning ? { reasoning: String(reasoning) } : {}),
    message,
    toolCalls,
    finishReason: finishReason || null,
    usage: normalizeUsage(usage),
    rateLimit,
  };
}

async function parseUpstreamError(response) {
  const rateLimit = parseGroqRateLimitHeaders(response.headers);
  let detail = "";
  let code = "";
  let type = "";
  try {
    const parsed = await response.json();
    detail = String(parsed?.error?.message || parsed?.message || "").trim();
    code = String(parsed?.error?.code || "").trim();
    type = String(parsed?.error?.type || "").trim();
  } catch {
    try {
      detail = (await response.text()).trim().slice(0, 400);
    } catch {}
  }
  const status = response.status === 401 || response.status === 403 ? 502 : response.status || 502;
  const message =
    response.status === 401 || response.status === 403
      ? "ошибка авторизации groq api на сервере"
      : detail
        ? `groq: ${detail}`
        : `groq api HTTP ${response.status}`;
  return httpError(status, message, {
    upstreamStatus: response.status,
    ...(code ? { code } : {}),
    ...(type ? { type } : {}),
    ...(rateLimit ? { rateLimit } : {}),
    ...(rateLimit?.retryAfterSec !== undefined ? { retryAfterSec: rateLimit.retryAfterSec } : {}),
  });
}

function linkSignals(externalSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (externalSignal.aborted || timeoutSignal.aborted) {
    controller.abort();
  } else {
    externalSignal.addEventListener("abort", abort, { once: true });
    timeoutSignal.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}

export function createPluginLlmService({
  fetchImpl = (...args) => globalThis.fetch(...args),
  readApiKey = () => readGroqApiKey(),
  baseUrl = GROQ_BASE_URL,
  now = () => Date.now(),
  env = process.env,
  modelsCacheTtlMs = MODELS_CACHE_TTL_MS,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  limitsPath = "",
} = {}) {
  let modelsCache = null;
  let limitsStore = null;
  let rotationCursor = 0;
  const transientCooldowns = new Map();

  function loadLimitsStore() {
    if (limitsStore) return limitsStore;
    if (limitsPath) {
      try {
        const parsed = JSON.parse(fs.readFileSync(limitsPath, "utf8"));
        if (parsed && typeof parsed === "object" && parsed.models && typeof parsed.models === "object") {
          limitsStore = { updatedAt: Number(parsed.updatedAt || 0), models: { ...parsed.models } };
          return limitsStore;
        }
      } catch {}
    }
    limitsStore = { updatedAt: 0, models: {} };
    return limitsStore;
  }

  function persistLimitsStore(store) {
    if (!limitsPath) return;
    try {
      fs.mkdirSync(path.dirname(limitsPath), { recursive: true });
      const tmp = `${limitsPath}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2), "utf8");
      fs.renameSync(tmp, limitsPath);
    } catch {}
  }

  function recordRateLimit({ model, rateLimit = null, usage = null, ok = true, error = "", status = 0 } = {}) {
    const cleanModel = String(model || "").trim();
    if (!cleanModel) return;
    const isRateLimited = Number(status || 0) === 429 || rateLimit?.retryAfterSec !== undefined;
    if (!rateLimit && !usage && ok && !isRateLimited) return;
    const ts = now();
    if (ok) transientCooldowns.delete(cleanModel);
    const store = loadLimitsStore();
    const prev = store.models[cleanModel] || {};
    const requestsResetAt =
      rateLimit?.requestsReset !== undefined && rateLimit?.requestsReset !== null
        ? ts + parseGroqDurationMs(rateLimit.requestsReset)
        : (prev.requestsResetAt ?? 0);
    const tokensResetAt =
      rateLimit?.tokensReset !== undefined && rateLimit?.tokensReset !== null
        ? ts + parseGroqDurationMs(rateLimit.tokensReset)
        : (prev.tokensResetAt ?? 0);

    let retryAfterAt = ok ? 0 : Number(prev.retryAfterAt || 0);
    if (!ok && isRateLimited) {
      let retryMs = 0;
      if (rateLimit?.retryAfterSec !== undefined && rateLimit?.retryAfterSec !== null) {
        retryMs = Math.max(1000, Math.round(Number(rateLimit.retryAfterSec) * 1000));
      } else {
        retryMs = extractRetryAfterMsFromMessage(error);
      }
      if (retryMs <= 0) {
        if (rateLimit?.tokensRemaining === 0 && tokensResetAt > ts) {
          retryMs = tokensResetAt - ts;
        } else if (rateLimit?.requestsRemaining === 0 && requestsResetAt > ts) {
          const reqLim = Number(rateLimit?.requestsLimit ?? prev.requestsLimit ?? 0);
          const slotMs = reqLim > 0 ? Math.ceil(86_400_000 / reqLim) : DEFAULT_429_COOLDOWN_MS;
          retryMs = Math.min(requestsResetAt - ts, slotMs);
        } else {
          retryMs = DEFAULT_429_COOLDOWN_MS;
        }
      }
      retryAfterAt = ts + Math.max(1000, retryMs);
    }

    const next = {
      model: cleanModel,
      requestsLimit: rateLimit?.requestsLimit ?? prev.requestsLimit ?? null,
      requestsRemaining: rateLimit?.requestsRemaining ?? prev.requestsRemaining ?? null,
      requestsResetAt,
      tokensLimit: rateLimit?.tokensLimit ?? prev.tokensLimit ?? null,
      tokensRemaining: rateLimit?.tokensRemaining ?? prev.tokensRemaining ?? null,
      tokensResetAt,
      retryAfterAt,
      totalRequests: Number(prev.totalRequests || 0) + (rateLimit ? 1 : 0),
      totalTokens: Number(prev.totalTokens || 0) + Number(usage?.totalTokens ?? usage?.total_tokens ?? 0),
      ok: Boolean(ok),
      error: ok ? "" : String(error || ""),
      updatedAt: ts,
    };
    store.models[cleanModel] = next;
    store.updatedAt = ts;
    persistLimitsStore(store);
  }

  function getModelCooldownUntil(modelId, ts) {
    let until = 0;
    const transientUntil = Number(transientCooldowns.get(modelId) || 0);
    if (transientUntil > ts) {
      until = transientUntil;
    } else if (transientUntil > 0) {
      transientCooldowns.delete(modelId);
    }

    const store = loadLimitsStore();
    const rec = store.models?.[modelId];
    if (!rec) return until;

    let retryAt = Number(rec.retryAfterAt || 0);
    if (!retryAt && rec.ok === false && rec.error && rec.updatedAt) {
      const parsedMs = extractRetryAfterMsFromMessage(rec.error);
      if (parsedMs > 0) retryAt = Number(rec.updatedAt) + parsedMs;
    }

    if (retryAt > ts) {
      until = Math.max(until, retryAt);
    } else {
      const retryExpired = retryAt > 0 && ts >= retryAt;
      if (!retryExpired) {
        const reqLim = Number(rec.requestsLimit || 0);
        if (
          reqLim > 0 &&
          rec.requestsRemaining !== null &&
          rec.requestsRemaining !== undefined &&
          Number(rec.requestsRemaining) <= 0
        ) {
          const rawResetAt = Number(rec.requestsResetAt || 0);
          if (rawResetAt > ts) {
            const slotMs = Math.ceil(86_400_000 / Math.max(1, reqLim));
            const estReset = rec.updatedAt ? Math.min(rawResetAt, Number(rec.updatedAt) + slotMs) : rawResetAt;
            if (estReset > ts) until = Math.max(until, estReset);
          }
        }
        const tokLim = Number(rec.tokensLimit || 0);
        if (
          tokLim > 0 &&
          rec.tokensRemaining !== null &&
          rec.tokensRemaining !== undefined &&
          Number(rec.tokensRemaining) <= 0
        ) {
          const tokResetAt = Number(rec.tokensResetAt || 0);
          if (tokResetAt > ts) until = Math.max(until, tokResetAt);
        }
      }
    }
    return until > ts ? until : 0;
  }

  function buildRotationPool(models) {
    const ids = new Set(models.map((m) => m.id));
    const pool = [];
    const seen = new Set();
    const add = (id) => {
      const clean = String(id || "").trim();
      if (!clean || seen.has(clean) || !ids.has(clean)) return;
      seen.add(clean);
      pool.push(clean);
    };

    const rawEnvPool = String(env.AMADEUS_GROQ_MODEL_POOL || "").trim();
    if (rawEnvPool) {
      for (const part of rawEnvPool.split(",")) add(part);
      if (pool.length) return pool;
    }

    const configured = String(env.AMADEUS_GROQ_DEFAULT_MODEL || "").trim();
    if (configured) add(configured);
    for (const candidate of PREFERRED_DEFAULT_MODELS) add(candidate);
    for (const m of models) {
      if (!NON_ROTATION_MODEL_RE.test(m.id)) add(m.id);
    }
    if (!pool.length) {
      for (const m of models) add(m.id);
    }
    return pool;
  }

  function advanceRotationCursor(pool, usedModel) {
    if (!Array.isArray(pool) || !pool.length) return;
    const idx = pool.indexOf(usedModel);
    if (idx >= 0) rotationCursor = (idx + 1) % pool.length;
  }

  function orderCandidates(pool, { rotate = false, allowFallback = true, ts = now() } = {}) {
    if (!pool.length) return [];
    const startIdx = rotate ? rotationCursor % pool.length : 0;
    const healthy = [];
    const cooling = [];
    for (let offset = 0; offset < pool.length; offset++) {
      const model = pool[(startIdx + offset) % pool.length];
      const cooldownUntil = getModelCooldownUntil(model, ts);
      if (cooldownUntil > ts) {
        cooling.push({ model, cooldownUntil });
      } else {
        healthy.push(model);
      }
    }
    if (healthy.length) {
      if (rotate) advanceRotationCursor(pool, healthy[0]);
      return allowFallback ? healthy : [healthy[0]];
    }
    cooling.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    return [cooling[0].model];
  }

  function buildModelLimitsItem(rec, ts) {
    const windows = [];
    const reqLim = Number(rec.requestsLimit || 0);
    if (reqLim > 0) {
      const rawResetAt = Number(rec.requestsResetAt || 0);
      const expired = rawResetAt > 0 && ts >= rawResetAt;
      const rem = expired
        ? reqLim
        : Math.max(0, Math.min(reqLim, rec.requestsRemaining !== undefined && rec.requestsRemaining !== null ? Number(rec.requestsRemaining) : reqLim));
      const remPct = Math.max(0, Math.min(100, Math.round((rem / reqLim) * 100)));
      windows.push({
        id: "rpd",
        label: "запросы / день",
        usedPercent: 100 - remPct,
        remainingPercent: remPct,
        remaining: rem,
        limit: reqLim,
        detail: `${rem} / ${reqLim}`,
        resetAt: rawResetAt > ts ? rawResetAt : 0,
      });
    }
    const tokLim = Number(rec.tokensLimit || 0);
    if (tokLim > 0) {
      const rawResetAt = Number(rec.tokensResetAt || 0);
      const expired = rawResetAt > 0 && ts >= rawResetAt;
      const rem = expired
        ? tokLim
        : Math.max(0, Math.min(tokLim, rec.tokensRemaining !== undefined && rec.tokensRemaining !== null ? Number(rec.tokensRemaining) : tokLim));
      const remPct = Math.max(0, Math.min(100, Math.round((rem / tokLim) * 100)));
      windows.push({
        id: "tpm",
        label: "токены / мин",
        usedPercent: 100 - remPct,
        remainingPercent: remPct,
        remaining: rem,
        limit: tokLim,
        detail: `${rem} / ${tokLim}`,
        resetAt: rawResetAt > ts ? rawResetAt : 0,
      });
    }
    const allExpired = windows.length > 0 && windows.every((w) => w.resetAt === 0 && w.remainingPercent === 100);
    return {
      model: String(rec.model),
      ok: rec.ok !== false || allExpired,
      updatedAt: Number(rec.updatedAt || ts),
      totalRequests: Number(rec.totalRequests || 0),
      totalTokens: Number(rec.totalTokens || 0),
      windows,
      ...(!allExpired && rec.ok === false && rec.error ? { error: String(rec.error) } : {}),
    };
  }

  async function getLimitsSnapshot({ force = false, signal = null } = {}) {
    const ts = now();
    const apiKey = String(readApiKey() || "").trim();
    if (!apiKey) {
      return {
        enabled: false,
        ok: false,
        provider: "none",
        defaultModel: "",
        availableModels: [],
        items: [],
        updatedAt: ts,
        error: "groq api ключ не настроен",
      };
    }

    let availableModels = [];
    let defaultModel = "";
    let probeError = "";
    try {
      const listed = await listModels({ force, signal });
      availableModels = listed.models.map((m) => m.id);
      defaultModel = listed.defaultModel || "";
    } catch (err) {
      probeError = err?.message || "не удалось подключиться к groq";
    }

    // Re-read from disk on force so external writers or fresh restarts are picked up.
    if (force && limitsPath) limitsStore = null;
    const store = loadLimitsStore();
    const items = Object.values(store.models || {})
      .filter((rec) => rec && typeof rec.model === "string" && rec.model)
      .map((rec) => buildModelLimitsItem(rec, ts))
      .filter((item) => item.windows.length > 0)
      .sort((a, b) => (b.updatedAt - a.updatedAt) || a.model.localeCompare(b.model));

    return {
      enabled: true,
      ok: !probeError,
      provider: "groq",
      defaultModel,
      availableModels,
      items,
      updatedAt: Math.max(Number(store.updatedAt || 0), ts),
      ...(probeError ? { error: probeError } : {}),
    };
  }

  function requireKey() {
    const key = String(readApiKey() || "").trim();
    if (!key) throw httpError(503, "groq api ключ не настроен");
    return key;
  }

  function pickDefaultModel(models) {
    const ids = new Set(models.map((m) => m.id));
    const configured = String(env.AMADEUS_GROQ_DEFAULT_MODEL || "").trim();
    if (configured && ids.has(configured)) return configured;
    for (const candidate of PREFERRED_DEFAULT_MODELS) {
      if (ids.has(candidate)) return candidate;
    }
    return models[0]?.id || "";
  }

  async function listModels({ force = false, signal = null } = {}) {
    const ts = now();
    if (!force && modelsCache && ts - modelsCache.cachedAt < modelsCacheTtlMs) {
      return modelsCache;
    }
    const apiKey = requireKey();
    let res;
    try {
      res = await fetchImpl(`${baseUrl}/models`, {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: linkSignals(signal, MODELS_TIMEOUT_MS),
      });
    } catch (err) {
      if (signal?.aborted) throw httpError(499, "запрос отменён");
      throw httpError(502, `не удалось подключиться к groq: ${err?.message || err}`);
    }
    if (!res.ok) throw await parseUpstreamError(res);
    const data = await res.json().catch(() => ({}));
    const models = (Array.isArray(data?.data) ? data.data : [])
      .filter(isChatLlmModel)
      .map((m) => ({
        id: String(m.id),
        ownedBy: String(m.owned_by || ""),
        contextWindow: Number.isFinite(Number(m.context_window)) ? Number(m.context_window) : null,
        maxCompletionTokens: Number.isFinite(Number(m.max_completion_tokens)) ? Number(m.max_completion_tokens) : null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const rotationModels = buildRotationPool(models);
    const result = {
      provider: "groq",
      defaultModel: pickDefaultModel(models),
      rotationModels,
      models,
      cachedAt: ts,
    };
    modelsCache = result;
    return result;
  }

  function recordUpstreamFailure(model, upErr) {
    const upstreamStatus = Number(upErr?.upstreamStatus || upErr?.status || 0);
    if (upErr?.rateLimit || upstreamStatus === 429) {
      recordRateLimit({
        model,
        rateLimit: upErr.rateLimit || null,
        ok: false,
        error: upErr.message,
        status: upstreamStatus,
      });
      return;
    }
    if (isFailoverError(upErr)) {
      transientCooldowns.set(model, now() + TRANSIENT_COOLDOWN_MS);
    }
  }

  async function resolveCandidates(routing, signal) {
    const ts = now();
    const envRotation = String(env.AMADEUS_GROQ_ROTATION_MODE || "round-robin").trim().toLowerCase();
    const effectiveMode = routing.rotation || (VALID_ROTATION_MODES.has(envRotation) ? envRotation : "round-robin");
    const useRoundRobin = effectiveMode === "round-robin";

    if (!routing.isAutoModel && !routing.explicitModels && !routing.fallback) {
      return { candidates: [routing.explicitModel], pool: [routing.explicitModel], advanceCursor: false };
    }

    if (routing.explicitModels) {
      const pool = routing.explicitModel
        ? [routing.explicitModel, ...routing.explicitModels.filter((m) => m !== routing.explicitModel)]
        : [...routing.explicitModels];
      const rotate = useRoundRobin && routing.isAutoModel;
      return {
        candidates: orderCandidates(pool, { rotate, allowFallback: routing.fallback, ts }),
        pool,
        advanceCursor: rotate,
      };
    }

    if (!routing.isAutoModel && routing.fallback) {
      let serverPool = [];
      try {
        const listed = await listModels({ signal });
        serverPool = listed.rotationModels || [];
      } catch {}
      const pool = [routing.explicitModel, ...serverPool.filter((m) => m !== routing.explicitModel)];
      return {
        candidates: orderCandidates(pool, { rotate: false, allowFallback: true, ts }),
        pool,
        advanceCursor: false,
      };
    }

    const listed = await listModels({ signal });
    const pool = listed.rotationModels?.length ? listed.rotationModels : (listed.defaultModel ? [listed.defaultModel] : []);
    if (!pool.length) throw httpError(503, "нет доступных текстовых моделей groq");
    return {
      candidates: orderCandidates(pool, { rotate: useRoundRobin, allowFallback: routing.fallback, ts }),
      pool,
      advanceCursor: useRoundRobin,
    };
  }

  async function chat(body, { signal = null } = {}) {
    const apiKey = requireKey();
    const routing = normalizeRoutingOptions(body);
    const basePayload = normalizeChatRequest(body, { defaultModel: routing.explicitModel || "auto-placeholder" });
    const { candidates, pool, advanceCursor } = await resolveCandidates(routing, signal);

    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
      const candidateModel = candidates[i];
      const payload = { ...basePayload, model: candidateModel, stream: false };
      let res;
      try {
        res = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: linkSignals(signal, requestTimeoutMs),
        });
      } catch (err) {
        if (signal?.aborted) throw httpError(499, "запрос отменён");
        throw httpError(502, `не удалось подключиться к groq: ${err?.message || err}`);
      }
      if (!res.ok) {
        const upErr = await parseUpstreamError(res);
        recordUpstreamFailure(payload.model, upErr);
        lastErr = upErr;
        if (i < candidates.length - 1 && isFailoverError(upErr)) {
          continue;
        }
        throw upErr;
      }
      const rateLimit = parseGroqRateLimitHeaders(res.headers);
      const data = await res.json().catch(() => null);
      if (!data || typeof data !== "object") {
        throw httpError(502, "некорректный ответ groq api");
      }
      const choice = Array.isArray(data.choices) ? data.choices[0] : null;
      const msg = choice?.message || {};
      const completion = buildNormalizedCompletion({
        id: data.id,
        model: data.model || payload.model,
        content: typeof msg.content === "string" ? msg.content : "",
        reasoning: typeof msg.reasoning === "string" ? msg.reasoning : "",
        rawToolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
        finishReason: choice?.finish_reason || null,
        usage: data.usage || data.x_groq?.usage || null,
        rateLimit,
      });
      recordRateLimit({ model: completion.model || payload.model, rateLimit, usage: completion.usage, ok: true });
      if (advanceCursor && i > 0) advanceRotationCursor(pool, candidateModel);
      return completion;
    }
    throw lastErr || httpError(503, "нет доступных текстовых моделей groq");
  }

  async function openStream(body, { signal = null } = {}) {
    const apiKey = requireKey();
    const routing = normalizeRoutingOptions(body);
    const basePayload = normalizeChatRequest(body, { defaultModel: routing.explicitModel || "auto-placeholder" });
    const { candidates, pool, advanceCursor } = await resolveCandidates(routing, signal);

    let res = null;
    let payload = null;
    let chosenCandidate = "";
    let chosenIndex = 0;
    let lastErr = null;

    for (let i = 0; i < candidates.length; i++) {
      const candidateModel = candidates[i];
      const attemptPayload = {
        ...basePayload,
        model: candidateModel,
        stream: true,
        stream_options: { include_usage: true },
      };
      let attemptRes;
      try {
        attemptRes = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify(attemptPayload),
          signal: linkSignals(signal, requestTimeoutMs),
        });
      } catch (err) {
        if (signal?.aborted) throw httpError(499, "запрос отменён");
        throw httpError(502, `не удалось подключиться к groq: ${err?.message || err}`);
      }
      if (!attemptRes.ok) {
        const upErr = await parseUpstreamError(attemptRes);
        recordUpstreamFailure(attemptPayload.model, upErr);
        lastErr = upErr;
        if (i < candidates.length - 1 && isFailoverError(upErr)) {
          continue;
        }
        throw upErr;
      }
      res = attemptRes;
      payload = attemptPayload;
      chosenCandidate = candidateModel;
      chosenIndex = i;
      break;
    }

    if (!res || !payload) throw lastErr || httpError(503, "нет доступных текстовых моделей groq");
    if (!res.body) throw httpError(502, "пустой поток ответа groq api");

    const rateLimit = parseGroqRateLimitHeaders(res.headers);
    recordRateLimit({ model: payload.model, rateLimit, ok: true });
    if (advanceCursor && chosenIndex > 0) advanceRotationCursor(pool, chosenCandidate);

    async function* events() {
      let id = "";
      let model = payload.model;
      let text = "";
      let reasoning = "";
      let finishReason = null;
      let usage = null;
      const toolCallsByIndex = new Map();

      yield { type: "start", provider: "groq", model, rateLimit };

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const processLine = (rawLine, outEvents) => {
        const line = rawLine.trim();
        if (!line || line.startsWith(":") || !line.startsWith("data:")) return;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === "[DONE]") return;
        let chunk;
        try {
          chunk = JSON.parse(dataStr);
        } catch {
          return;
        }
        if (chunk.error) {
          throw httpError(502, `groq: ${String(chunk.error.message || chunk.error)}`);
        }
        if (chunk.id) id = String(chunk.id);
        if (chunk.model) model = String(chunk.model);
        if (chunk.usage) usage = chunk.usage;
        if (chunk.x_groq?.usage) usage = chunk.x_groq.usage;

        const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
        if (!choice) return;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const delta = choice.delta || {};
        const deltaText = typeof delta.content === "string" ? delta.content : "";
        const deltaReasoning = typeof delta.reasoning === "string" ? delta.reasoning : "";
        let toolCallDeltas = null;

        if (deltaText) text += deltaText;
        if (deltaReasoning) reasoning += deltaReasoning;

        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
          toolCallDeltas = [];
          for (const tc of delta.tool_calls) {
            const idx = Number.isInteger(tc?.index) ? tc.index : toolCallsByIndex.size;
            const prev = toolCallsByIndex.get(idx) || {
              id: "",
              type: "function",
              function: { name: "", arguments: "" },
            };
            if (tc.id) prev.id = String(tc.id);
            if (tc.type) prev.type = String(tc.type);
            if (tc.function?.name) prev.function.name += String(tc.function.name);
            if (tc.function?.arguments) prev.function.arguments += String(tc.function.arguments);
            toolCallsByIndex.set(idx, prev);
            toolCallDeltas.push({
              index: idx,
              ...(tc.id ? { id: String(tc.id) } : {}),
              ...(tc.function?.name ? { name: String(tc.function.name) } : {}),
              ...(tc.function?.arguments ? { arguments: String(tc.function.arguments) } : {}),
            });
          }
        }

        if (deltaText || deltaReasoning || toolCallDeltas) {
          outEvents.push({
            type: "delta",
            text: deltaText,
            ...(deltaReasoning ? { reasoning: deltaReasoning } : {}),
            ...(toolCallDeltas ? { toolCallDeltas } : {}),
          });
        }
      };

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || "";
          const batch = [];
          for (const line of lines) processLine(line, batch);
          for (const ev of batch) yield ev;
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          const batch = [];
          for (const line of buffer.split(/\r?\n/)) processLine(line, batch);
          for (const ev of batch) yield ev;
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {}
      }

      const rawToolCalls = [...toolCallsByIndex.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, tc]) => tc);

      const doneCompletion = buildNormalizedCompletion({
        id,
        model,
        content: text,
        reasoning,
        rawToolCalls,
        finishReason,
        usage,
        rateLimit,
      });
      if (doneCompletion.usage) {
        recordRateLimit({ model: doneCompletion.model || payload.model, usage: doneCompletion.usage, ok: true });
      }

      yield {
        type: "done",
        ...doneCompletion,
      };
    }

    return { model: payload.model, rateLimit, events };
  }

  return {
    listModels,
    chat,
    openStream,
    getLimitsSnapshot,
    clearCache() {
      modelsCache = null;
      limitsStore = null;
      rotationCursor = 0;
      transientCooldowns.clear();
    },
  };
}

export const defaultPluginLlm = createPluginLlmService({
  limitsPath: process.env.AMADEUS_GROQ_LLM_LIMITS_PATH || path.join(os.homedir(), ".cache", "kurisu-stt", "groq-llm-limits.json"),
});
