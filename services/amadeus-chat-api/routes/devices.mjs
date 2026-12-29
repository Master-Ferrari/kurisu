import { preferredModelId } from "../public/modules/model-selection.js";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { shortDescription } from "../public/modules/mcp-descriptions.js";
import { numberDevices } from "../public/modules/workspace.js";
import { BUILTIN_AMADEUS_MCPS } from "../sandbox.mjs";
import {
  PROMPT_TAGS,
} from "../public/modules/prompt-templates.js";
import { getTtsQuotaNotice, synthesizeSpeech } from "../tts.mjs";
import { defaultPluginLlm } from "../plugin-llm.mjs";

import { getDesktopLatestVersion, readJsonBody, sendJson } from "./helpers.mjs";

const execFileAsync = promisify(execFile);
const MAX_STT_BYTES = 20 * 1024 * 1024;

function readRawBody(req, maxBytes = MAX_STT_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(Object.assign(new Error("Аудиофайл слишком большой (макс. 20 МБ)"), { status: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", fail);
  });
}

function extFromAudioMime(mime = "") {
  const m = String(mime || "").toLowerCase();
  if (m.includes("ogg") || m.includes("opus")) return ".ogg";
  if (m.includes("webm")) return ".webm";
  if (m.includes("mp4") || m.includes("m4a")) return ".m4a";
  if (m.includes("mpeg") || m.includes("mp3")) return ".mp3";
  if (m.includes("wav")) return ".wav";
  if (m.includes("flac")) return ".flac";
  return ".webm";
}

async function readGroqWhisperLimits({ force = false } = {}) {
  const now = Date.now();
  const home = os.homedir();
  const keyPath = process.env.AMADEUS_GROQ_KEY_PATH || path.join(home, ".config", "kurisu-stt-groq.key");
  const limitsPath = process.env.AMADEUS_GROQ_LIMITS_PATH || path.join(home, ".cache", "kurisu-stt", "groq-limits.json");
  const fallbackExists = fs.existsSync(path.join(home, ".local", "share", "kurisu-stt-venv", "bin", "python"));

  let apiKey = String(process.env.GROQ_API_KEY || "").trim();
  if (!apiKey) {
    try {
      apiKey = fs.readFileSync(keyPath, "utf8").trim();
    } catch {}
  }

  let cached = null;
  try {
    cached = JSON.parse(fs.readFileSync(limitsPath, "utf8"));
  } catch {}

  if (!apiKey) {
    return {
      enabled: fallbackExists,
      ok: false,
      provider: fallbackExists ? "local" : "none",
      model: fallbackExists ? "faster-whisper small" : "",
      fallback: "",
      updatedAt: now,
      windows: [],
      error: fallbackExists ? "" : "groq api ключ не настроен",
    };
  }

  let probeError = "";
  if (force) {
    try {
      const r = await fetch("https://api.groq.com/openai/v1/models/whisper-large-v3", {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(4000),
      });
      if (!r.ok) probeError = `groq api HTTP ${r.status}`;
    } catch (err) {
      probeError = err?.message || "не удалось подключиться к groq";
    }
  }

  const audioLim = Math.max(1, Number(cached?.audioSecondsLimit || 7200));
  const rawAudioResetAt = Number(cached?.audioSecondsResetAt || 0);
  const audioExpired = rawAudioResetAt > 0 && now >= rawAudioResetAt;
  const audioRem = audioExpired
    ? audioLim
    : Math.max(
        0,
        Math.min(
          audioLim,
          cached?.audioSecondsRemaining !== undefined ? Number(cached.audioSecondsRemaining) : audioLim
        )
      );
  const audioRemPct = Math.max(0, Math.min(100, Math.round((audioRem / audioLim) * 100)));

  const reqLim = Math.max(1, Number(cached?.requestsLimit || 2000));
  const rawReqResetAt = Number(cached?.requestsResetAt || 0);
  const reqExpired = rawReqResetAt > 0 && now >= rawReqResetAt;
  const reqRem = reqExpired
    ? reqLim
    : Math.max(
        0,
        Math.min(reqLim, cached?.requestsRemaining !== undefined ? Number(cached.requestsRemaining) : reqLim)
      );
  const reqRemPct = Math.max(0, Math.min(100, Math.round((reqRem / reqLim) * 100)));

  const fmtMin = (sec) => {
    const mins = Math.round(sec / 60);
    return mins >= 1 || sec === 0 ? `${mins} мин` : `${Math.round(sec)} сек`;
  };

  return {
    enabled: true,
    ok: !probeError && (cached ? cached.ok !== false || audioExpired || reqExpired : true),
    provider: "groq",
    model: String(cached?.model || "whisper-large-v3"),
    fallback: fallbackExists ? "локальный faster-whisper small" : "",
    updatedAt: Number(cached?.updatedAt || now),
    totalRequests: Number(cached?.totalRequests || 0),
    totalAudioSeconds: Number(cached?.totalAudioSeconds || 0),
    windows: [
      {
        label: "аудио / час",
        usedPercent: 100 - audioRemPct,
        remainingPercent: audioRemPct,
        remaining: audioRem,
        limit: audioLim,
        detail: `${fmtMin(audioRem)} / ${fmtMin(audioLim)}`,
        resetAt: rawAudioResetAt > now ? rawAudioResetAt : 0,
      },
      {
        label: "запросы / день",
        usedPercent: 100 - reqRemPct,
        remainingPercent: reqRemPct,
        remaining: reqRem,
        limit: reqLim,
        detail: `${reqRem} / ${reqLim}`,
        resetAt: rawReqResetAt > now ? rawReqResetAt : 0,
      },
    ],
    ...(probeError
      ? { error: probeError }
      : cached?.error && cached.ok === false
        ? { error: String(cached.error) }
        : {}),
  };
}

export function createPilotSnapshotCache({ pilot, clock, ttlMs = 3000 }) {
  const cache = new Map();
  return {
    async get(owner, { force = false } = {}) {
      const now = clock();
      const hit = cache.get(owner);
      if (!force && hit && now - hit.at < ttlMs) return hit;
      const [d, b] = await Promise.all([
        pilot({ action: "devices", user: owner }, 2500).catch(() => null),
        pilot({ action: "bindings", user: owner }, 2500).catch(() => null),
      ]);
      const snap = { at: now, d, b };
      cache.set(owner, snap);
      return snap;
    },
    invalidate(owner) {
      if (owner) cache.delete(owner);
      else cache.clear();
    },
  };
}

function sanitizeRelayMcps(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name || "").trim().toLowerCase();
    const transport = item.transport === "http" ? "http" : "stdio";
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) || name === "amadeus" || name === "pc" || seen.has(name)) continue;
    seen.add(name);
    const description = shortDescription(item.description);
    out.push({ name, transport, ...(description && { description }) });
    if (out.length >= 32) break;
  }
  return out;
}

export function buildUnifiedDevicesList(d, b) {
  const rawOnline = Array.isArray(d?.devices) ? d.devices : [];
  const rawConsole = Array.isArray(d?.consoleDevices) ? d.consoleDevices : rawOnline;
  const rawPaired = Array.isArray(b?.bindings) ? b.bindings : [];

  const activeDevices = rawOnline.map((x) => ({
    id: String(x.id || ""),
    bindingId: String(x.binding || ""),
    shortId: String(x.id || "").slice(0, 8),
    label: String(x.label || "").trim() || "ПК",
    folderName: x.shares?.[0]?.name || "",
    multiShare: x.multiShare === true,
    shares: Array.isArray(x.shares) ? x.shares : [],
    mcps: sanitizeRelayMcps(x.mcps),
  }));

  const pairedDevices = rawPaired.map((x) => ({
    id: String(x.id || ""),
    label: String(x.label || "").trim() || "ПК",
  }));

  const onlineByBinding = new Map();
  const matchedOnlineIds = new Set();
  const consoleDevices = rawConsole.map((x) => ({
    id: String(x.id || ""),
    bindingId: String(x.binding || ""),
    shortId: String(x.id || "").slice(0, 8),
    label: String(x.label || "").trim() || "ПК",
    folderName: x.shares?.[0]?.name || "",
    multiShare: x.multiShare === true,
    shares: Array.isArray(x.shares) ? x.shares : [],
    mcps: sanitizeRelayMcps(x.mcps),
  }));
  const consoleByBinding = new Map();
  const matchedConsoleIds = new Set();
  for (const con of consoleDevices) {
    if (con.bindingId) consoleByBinding.set(con.bindingId, con);
  }
  for (const on of activeDevices) {
    if (on.bindingId) onlineByBinding.set(on.bindingId, on);
  }

  const devices = [];
  for (const p of pairedDevices) {
    let on = onlineByBinding.get(p.id) || null;
    if (!on) {
      on =
        activeDevices.find(
          (x) => !x.bindingId && !matchedOnlineIds.has(x.id) && x.label === p.label
        ) || null;
    }
    if (on) matchedOnlineIds.add(on.id);
    let con = consoleByBinding.get(p.id) || null;
    if (!con) {
      con =
        consoleDevices.find(
          (x) => !x.bindingId && !matchedConsoleIds.has(x.id) && x.label === p.label
        ) || null;
    }
    if (con) matchedConsoleIds.add(con.id);
    const live = on || con;
    devices.push({
      bindingId: p.id,
      deviceId: live?.id || "",
      shortId: live?.shortId || p.id.slice(0, 8),
      label: (live?.label && live.label !== "ПК" ? live.label : p.label) || "ПК",
      online: Boolean(on),
      mcpOnline: Boolean(live),
      mcps: con?.mcps?.length ? con.mcps : on?.mcps || [],
      folderName: on?.folderName || "",
      multiShare: Boolean(on?.multiShare),
      shares: Array.isArray(on?.shares) ? on.shares : [],
    });
  }

  for (const on of activeDevices) {
    if (matchedOnlineIds.has(on.id)) continue;
    matchedConsoleIds.add(on.id);
    if (on.bindingId && devices.some((x) => x.bindingId === on.bindingId)) continue;
    devices.push({
      bindingId: on.bindingId || on.id,
      deviceId: on.id,
      shortId: on.shortId,
      label: on.label || "ПК",
      online: true,
      mcpOnline: true,
      mcps: on.mcps || [],
      folderName: on.folderName || "",
      multiShare: Boolean(on.multiShare),
      shares: Array.isArray(on.shares) ? on.shares : [],
    });
  }

  for (const con of consoleDevices) {
    if (matchedConsoleIds.has(con.id)) continue;
    if (con.bindingId && devices.some((x) => x.bindingId === con.bindingId)) continue;
    devices.push({
      bindingId: con.bindingId || con.id,
      deviceId: con.id,
      shortId: con.shortId,
      label: con.label || "ПК",
      online: false,
      mcpOnline: true,
      folderName: "",
      mcps: con.mcps || [],
    });
  }

  devices.sort(
    (a, bItem) =>
      Number(bItem.online) - Number(a.online) || a.label.localeCompare(bItem.label)
  );

  const primary = activeDevices[0] || null;
  const folder = primary
    ? {
        connected: true,
        name: primary.folderName || "project",
        deviceId: primary.id,
        bindingId: primary.bindingId,
        deviceShortId: primary.shortId,
        deviceLabel: primary.label,
      }
    : { connected: false };

  return { folder, activeDevices, pairedDevices, devices };
}

function resolveDefaultDeviceNodeId(nodes, owner, rawNodeId) {
  const explicit = typeof rawNodeId === "string" ? rawNodeId.trim() : "";
  if (explicit) return { nodeId: explicit, explicit: true };
  const list = nodes?.list?.(owner) || [];
  const online = list.filter((n) => n.online && n.engines?.length);
  const picked =
    online.find((n) => n.mine) ||
    online[0] ||
    list.find((n) => n.mine) ||
    list[0];
  if (picked?.id) {
    return { nodeId: picked.id, explicit: false };
  }
  const nd1 = nodes?.inspect?.(owner, "nd1");
  if (nd1?.id) {
    return { nodeId: nd1.id, explicit: false };
  }
  return { nodeId: "nd1", explicit: false };
}

export async function handleDeviceAndMetaRoutes({
  req,
  res,
  pathname,
  urlObj,
  owner,
  agentId,
  db,
  nodes,
  workspaces = null,
  codexEngine,
  agyEngine,
  claudeEngine = null,
  adminService,
  authAccounts = null,
  emailSettings = null,
  botToken = "",
  getBotUsername = () => "",
  userLimits = null,
  storageArtifacts,
  pilot,
  pilotCache,
  pcApprovals,
  mcpAdmin = null,
  eventBus = null,
  chatOrchestrator = null,
  pluginLlm = defaultPluginLlm, nodeLimitHistory = null,
  resolveOwnerUsername,
}) {
  if (req.method === "POST" && pathname === "/app/api/mcp-builtin-policy") {
    const body = await readJsonBody(req, 4096);
    const name = String(body?.name || "").trim().toLowerCase();
    if (!BUILTIN_AMADEUS_MCPS.has(name) || typeof body?.allowed !== "boolean") {
      sendJson(res, 400, { error: "неверное имя штатного мсп или значение allowed" });
      return true;
    }
    const disabledBuiltinMcps = db.setBuiltinMcpAllowed(owner, name, body.allowed);
    eventBus?.broadcast?.(owner, "sessions", { action: "mcp_policy", disabledBuiltinMcps });
    sendJson(res, 200, { ok: true, disabledBuiltinMcps });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/mcp-admin") {
    if (!mcpAdmin) {
      sendJson(res, 503, { error: "mcp-admin недоступен" });
      return true;
    }
    const body = await readJsonBody(req, 512 * 1024);
    try {
      sendJson(res, 200, mcpAdmin.api(owner, body));
    } catch (err) {
      sendJson(res, err?.status || 400, { error: err?.message || "ошибка mcp-admin" });
    }
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/mcp-admin/manage") {
    if (!mcpAdmin) {
      sendJson(res, 503, { error: "удалённое управление мсп недоступно" });
      return true;
    }
    const body = (await readJsonBody(req, 512 * 1024)) || {};
    const op = String(body.op || "").trim().toLowerCase();
    if (!["list", "save", "delete", "toggle", "import_json", "export_json", "test"].includes(op)) {
      sendJson(res, 400, { error: "неизвестная операция мсп" });
      return true;
    }
    const snap = await pilotCache.get(owner, { force: false }).catch(() => null);
    const unified = snap ? buildUnifiedDevicesList(snap.d, snap.b) : { devices: [], pairedDevices: [] };
    const numbered = numberDevices(unified.devices, unified.pairedDevices);
    const resolved = mcpAdmin.resolveBridge(owner, {
      device: typeof body.device === "string" ? body.device : "",
      numberedDevices: numbered,
    });
    if (!resolved.ok) {
      sendJson(res, 503, { error: resolved.error, bridges: resolved.bridges });
      return true;
    }
    const bridge = resolved.bridge;
    const meta =
      numbered.find((d) => bridge.bindingId && d.bindingId === bridge.bindingId) ||
      numbered.find((d) => bridge.deviceId && d.deviceId === bridge.deviceId) ||
      numbered.find((d) => bridge.deviceLabel && d.label && d.label.toLowerCase() === bridge.deviceLabel.toLowerCase()) ||
      null;
    const sourceId = meta?.bindingId || bridge.bindingId || meta?.deviceId || bridge.deviceId || "";
    const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
    const controller = new AbortController();
    res.once("close", () => controller.abort());

    if (op === "list") {
      const rpc = await mcpAdmin.invoke(bridge, "list", {}, { timeoutMs: 15_000, signal: controller.signal });
      if (!rpc.ok) {
        sendJson(res, 502, { error: rpc.error });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        servers: Array.isArray(rpc.data?.servers) ? rpc.data.servers : [],
        mcpDescriptions: db.getMcpDescriptions(owner),
      });
      return true;
    }
    if (op === "save") {
      const cfg = body.config && typeof body.config === "object" ? body.config : null;
      const previousName = String(body.previousName || "").trim().toLowerCase();
      if (!cfg || typeof cfg.name !== "string") {
        sendJson(res, 400, { error: "некорректная конфигурация мсп" });
        return true;
      }
      let cleanDesc;
      if (body.description !== undefined) {
        const rawDesc = String(body.description || "").trim();
        if (rawDesc === "") cleanDesc = "";
        else {
          cleanDesc = shortDescription(rawDesc);
          if (!cleanDesc) {
            sendJson(res, 400, { error: "до 30 слов (240 симв.) или оставь поле пустым" });
            return true;
          }
        }
      }
      const rpc = await mcpAdmin.invoke(
        bridge,
        "save",
        { config: cfg, previousName },
        { timeoutMs: 20_000, signal: controller.signal }
      );
      if (!rpc.ok) {
        sendJson(res, 502, { error: rpc.error });
        return true;
      }
      if (cleanDesc !== undefined && UUID_RE.test(sourceId)) {
        db.saveMcpDescription(owner, sourceId, String(cfg.name).trim().toLowerCase(), cleanDesc, previousName);
      }
      pilotCache.invalidate(owner);
      sendJson(res, 200, {
        ok: true,
        servers: Array.isArray(rpc.data?.servers) ? rpc.data.servers : [],
        mcpDescriptions: db.getMcpDescriptions(owner),
      });
      return true;
    }
    if (op === "delete") {
      const name = String(body.name || "").trim().toLowerCase();
      if (!name) {
        sendJson(res, 400, { error: "укажи имя мсп" });
        return true;
      }
      const rpc = await mcpAdmin.invoke(bridge, "delete", { name }, { timeoutMs: 20_000, signal: controller.signal });
      if (!rpc.ok) {
        sendJson(res, 502, { error: rpc.error });
        return true;
      }
      if (UUID_RE.test(sourceId)) {
        db.saveMcpDescription(owner, sourceId, name, "");
      }
      pilotCache.invalidate(owner);
      sendJson(res, 200, {
        ok: true,
        servers: Array.isArray(rpc.data?.servers) ? rpc.data.servers : [],
        mcpDescriptions: db.getMcpDescriptions(owner),
      });
      return true;
    }
    if (op === "toggle") {
      const name = String(body.name || "").trim().toLowerCase();
      const rpc = await mcpAdmin.invoke(
        bridge,
        "toggle",
        { name, enabled: Boolean(body.enabled) },
        { timeoutMs: 20_000, signal: controller.signal }
      );
      if (!rpc.ok) {
        sendJson(res, 502, { error: rpc.error });
        return true;
      }
      pilotCache.invalidate(owner);
      sendJson(res, 200, { ok: true, servers: Array.isArray(rpc.data?.servers) ? rpc.data.servers : [] });
      return true;
    }
    if (op === "import_json") {
      const rpc = await mcpAdmin.invoke(
        bridge,
        "import_json",
        { json: String(body.json || "") },
        { timeoutMs: 20_000, signal: controller.signal }
      );
      if (!rpc.ok) {
        sendJson(res, 502, { error: rpc.error });
        return true;
      }
      pilotCache.invalidate(owner);
      sendJson(res, 200, { ok: true, servers: Array.isArray(rpc.data?.servers) ? rpc.data.servers : [] });
      return true;
    }
    if (op === "export_json") {
      const rpc = await mcpAdmin.invoke(bridge, "export_json", {}, { timeoutMs: 15_000, signal: controller.signal });
      if (!rpc.ok) {
        sendJson(res, 502, { error: rpc.error });
        return true;
      }
      sendJson(res, 200, { ok: true, json: typeof rpc.data?.json === "string" ? rpc.data.json : "" });
      return true;
    }
    if (op === "test") {
      let cfg = body.config && typeof body.config === "object" ? body.config : null;
      if (!cfg && body.name) {
        const listRpc = await mcpAdmin.invoke(bridge, "list", {}, { timeoutMs: 12_000, signal: controller.signal });
        if (!listRpc.ok) {
          sendJson(res, 502, { error: listRpc.error });
          return true;
        }
        const targetName = String(body.name).trim().toLowerCase();
        cfg = (listRpc.data?.servers || []).find((s) => String(s?.name || "").toLowerCase() === targetName) || null;
        if (!cfg) {
          sendJson(res, 404, { error: `мсп "${targetName}" не найден на устройстве` });
          return true;
        }
      }
      if (!cfg) {
        sendJson(res, 400, { error: "укажи config или name для проверки" });
        return true;
      }
      const rpc = await mcpAdmin.invoke(bridge, "test", { config: cfg }, { timeoutMs: 25_000, signal: controller.signal });
      if (!rpc.ok) {
        sendJson(res, 502, { error: rpc.error });
        return true;
      }
      sendJson(res, 200, rpc.data || { ok: false, error: "пустой ответ проверки" });
      return true;
    }
  }

  if (req.method === "POST" && pathname.startsWith("/app/api/pc-approvals/")) {
    const body = await readJsonBody(req, 32 * 1024);
    if (pathname === "/app/api/pc-approvals/locate") {
      sendJson(res, 200, pcApprovals.locate(owner, body));
    } else if (pathname === "/app/api/pc-approvals/dispatch") {
      sendJson(res, 200, pcApprovals.dispatch(owner, body));
    } else if (pathname === "/app/api/pc-approvals/status") {
      sendJson(res, 200, pcApprovals.status(owner, body));
    } else if (pathname === "/app/api/pc-approvals/route") {
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      const reply = await pcApprovals.route(owner, body, controller.signal);
      if (!res.destroyed) sendJson(res, 200, reply);
    } else if (pathname === "/app/api/pc-approvals/pending") {
      sendJson(res, 200, { prompts: pcApprovals.list(owner, body.client) });
    } else if (pathname === "/app/api/pc-approvals/answer" && pcApprovals.answer(owner, body)) {
      sendJson(res, 200, { ok: true });
    } else {
      sendJson(res, 404, { error: "запрос подтверждения недоступен" });
    }
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/tts") {
    const body = await readJsonBody(req, 16 * 1024);
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    try {
      const wav = await synthesizeSpeech(body?.text, controller.signal);
      if (!res.destroyed) {
        res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": wav.length, "Cache-Control": "no-store" });
        res.end(wav);
      }
    } catch (err) {
      if (!res.destroyed) sendJson(res, err.status || 502, { error: err.status ? err.message : "ошибка соединения с сервисом озвучки" });
    }
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/mcp-description") {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    const body = await readJsonBody(req, 4096);
    const { source, name, previousName = "", remove } = body || {};
    const description = shortDescription(body?.description);
    const validName = value => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(value);
    if (body?.owner !== owner || typeof source !== "string" ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(source) ||
        !validName(name) || (previousName !== "" && !validName(previousName)) ||
        (remove !== true && !description)) {
      sendJson(res, 400, { error: "проверь пк, имя и описание мсп (до 30 слов и 240 символов)" });
      return true;
    }
    db.saveMcpDescription(owner, source, name, remove === true ? "" : description, previousName);
    sendJson(res, 200, { mcpDescriptions: db.getMcpDescriptions(owner) });
    return true;
  }

  // GET /app/api/me
  if (req.method === "GET" && pathname === "/app/api/me") {
    const force = urlObj.searchParams.get("refresh") === "1";
    const [snap, username] = await Promise.all([
      pilotCache.get(owner, { force }),
      resolveOwnerUsername(owner),
    ]);
    const { folder, activeDevices, pairedDevices, devices: rawDevices } = buildUnifiedDevicesList(
      snap.d,
      snap.b
    );
    const mcpAdminBridges = mcpAdmin ? mcpAdmin.listBridges(owner) : [];
    const devices = rawDevices.map((dev) => {
      const hasBridge = mcpAdminBridges.some(
        (b) =>
          (dev.bindingId && b.bindingId && b.bindingId === dev.bindingId) ||
          (dev.deviceId && b.deviceId && b.deviceId === dev.deviceId) ||
          (dev.label && b.deviceLabel && b.deviceLabel.toLowerCase() === dev.label.toLowerCase())
      );
      return hasBridge ? { ...dev, adminBridgeOnline: true } : dev;
    });
    const limCfg = userLimits ? userLimits.getConfig(owner) : null;
    const accessible = nodes.list(owner);
    const codexEnabled = accessible.some(n => n.engines.includes("codex"));
    const execEnabled = Boolean(adminService.getRights(owner).exec);
    const ownerWorkspaces = workspaces ? workspaces.list(owner) : [];
    const authProfile = authAccounts?.getUserAuthProfile?.(owner) || null;
    const cleanBot = String(getBotUsername?.() || "").trim().replace(/^@+/, "");
    const tgBotActive = Boolean(String(botToken || "").trim());
    sendJson(res, 200, {
      owner,
      username,
      handle: authProfile?.handle || authAccounts?.getHandle?.(owner) || "",
      coreId: authAccounts?.coreId || "",
      authMethods: {
        totp: Boolean(authProfile?.methods?.totp?.linked),
        recoveryCodesLeft: Number(authProfile?.methods?.totp?.recoveryCodesLeft || 0),
        email: authProfile?.methods?.email?.masked || "",
        emailLinked: Boolean(authProfile?.methods?.email?.linked),
        telegram: Boolean(authProfile?.methods?.telegram?.linked),
        linkedCount: Number(authProfile?.linkedCount || 0),
        available: {
          totp: true,
          telegram: tgBotActive,
          botUsername: tgBotActive && cleanBot ? cleanBot : "",
          email: Boolean(emailSettings?.isConfigured?.()),
        },
      },
      agentId,
      role: adminService.isAdmin(owner) ? "admin" : "user",
      isAdmin: adminService.isAdmin(owner),
      consoleEnabled: Boolean(execEnabled || pairedDevices.length || activeDevices.length || ownerWorkspaces.length),
      webArtifactsEnabled: true,
      vmEnabled: false,
      codexEnabled,
      agyEnabled: accessible.some(n => n.engines.includes("agy")),
      agyInstalled: agyEngine.isAvailable(),
      claudeEnabled: accessible.some(n => n.engines.includes("claude")),
      claudeInstalled: Boolean(claudeEngine?.isAvailable?.()),
      limitsRestricted: Boolean(limCfg?.enabled),
      allowExpensiveModels: !limCfg?.restrictModels,
      desktopLatestVersion: getDesktopLatestVersion(),
      helpSeenId: db.getHelpSeenId(owner),
      mcpDescriptions: db.getMcpDescriptions(owner),
      disabledBuiltinMcps: db.getDisabledBuiltinMcps ? db.getDisabledBuiltinMcps(owner) : [],
      mcpAdminBridges,
      folder,
      activeDevices,
      pairedDevices,
      devices,
      workspaces: ownerWorkspaces,
      thinkingDefault: "medium",
    });
    return true;
  }

  // GET /app/api/devices
  if (req.method === "GET" && pathname === "/app/api/devices") {
    const force = urlObj.searchParams.get("refresh") === "1";
    const snap = await pilotCache.get(owner, { force });
    const { folder, activeDevices, pairedDevices, devices } = buildUnifiedDevicesList(
      snap.d,
      snap.b
    );
    sendJson(res, 200, {
      folder,
      activeDevices,
      pairedDevices,
      devices,
      workspaces: workspaces ? workspaces.list(owner) : [],
    });
    return true;
  }

  // POST /app/api/help/seen
  if (req.method === "POST" && pathname === "/app/api/help/seen") {
    const body = await readJsonBody(req);
    const seenId = Math.max(0, Math.floor(Number(body?.seenId) || 0));
    const saved = db.markHelpSeen(owner, seenId);
    sendJson(res, 200, { ok: true, helpSeenId: saved });
    return true;
  }

  // GET /app/api/prompt-templates
  if (req.method === "GET" && pathname === "/app/api/prompt-templates") {
    const current = db.getPromptTemplates(owner);
    sendJson(res, 200, {
      ...current,
      defaults: db.getDefaultPromptTemplates(),
      tags: PROMPT_TAGS,
    });
    return true;
  }

  // POST/PUT /app/api/prompt-templates
  if ((req.method === "POST" || req.method === "PUT") && pathname === "/app/api/prompt-templates") {
    const body = await readJsonBody(req, 64 * 1024);
    const saved = body?.reset
      ? db.setPromptTemplates(owner, null)
      : db.setPromptTemplates(owner, {
          ...(typeof body?.start === "string" ? { start: body.start } : {}),
          ...(typeof body?.step === "string" ? { step: body.step } : {}),
          ...(body?.baseHashes && typeof body.baseHashes === "object" ? { baseHashes: body.baseHashes } : {}),
          ...(typeof body?.startBaseHash === "string" ? { startBaseHash: body.startBaseHash } : {}),
          ...(typeof body?.stepBaseHash === "string" ? { stepBaseHash: body.stepBaseHash } : {}),
        });
    sendJson(res, 200, {
      ok: true,
      ...saved,
      defaults: db.getDefaultPromptTemplates(),
    });
    return true;
  }

  // POST/PUT /app/api/prompt-templates/defaults (admin only: update global defaults for all users)
  if ((req.method === "POST" || req.method === "PUT") && pathname === "/app/api/prompt-templates/defaults") {
    if (!adminService.isAdmin(owner)) {
      sendJson(res, 403, { error: "доступно только администраторам" });
      return true;
    }
    const body = await readJsonBody(req, 64 * 1024);
    const defaults = body?.reset
      ? db.setDefaultPromptTemplates(null)
      : db.setDefaultPromptTemplates({
          ...(typeof body?.start === "string" ? { start: body.start } : {}),
          ...(typeof body?.step === "string" ? { step: body.step } : {}),
        });
    const saved = db.setPromptTemplates(owner, {
      start: defaults.start,
      step: defaults.step,
    });
    sendJson(res, 200, {
      ok: true,
      ...saved,
      defaults,
    });
    return true;
  }

  // POST /app/api/prompt-templates/preview
  if (req.method === "POST" && pathname === "/app/api/prompt-templates/preview") {
    if (!chatOrchestrator?.previewPromptTemplate) {
      sendJson(res, 503, { error: "предпросмотр недоступен" });
      return true;
    }
    const body = await readJsonBody(req, 64 * 1024);
    const clientDeviceId = String(req.headers["x-amadeus-device-id"] || body?.clientDeviceId || "").trim();
    const clientId = String(req.headers["x-amadeus-client-id"] || body?.clientId || "").trim();
    const preview = await chatOrchestrator.previewPromptTemplate(owner, {
      slot: body?.slot === "step" ? "step" : "start",
      template: typeof body?.template === "string" ? body.template : null,
      sessionKey: String(body?.sessionKey || "").trim(),
      clientDeviceId,
      clientId,
      sampleMessage: typeof body?.sampleMessage === "string" ? body.sampleMessage : "",
      simulateChanges: body?.simulateChanges !== false,
    });
    sendJson(res, 200, { ok: true, ...preview });
    return true;
  }

  // GET /app/api/limits
  if (req.method === "GET" && pathname === "/app/api/limits") {
    const refresh = urlObj.searchParams.get("refresh") === "1";
    const source = String(urlObj.searchParams.get("source") || "").trim().toLowerCase();
    const { nodeId, explicit: explicitNode } = resolveDefaultDeviceNodeId(
      nodes,
      owner,
      urlObj.searchParams.get("nodeId")
    );
    const restricted = Boolean(userLimits?.isRestricted(owner));
    const nonNodeSource =
      restricted || source === "whisper" || source === "groq" || source === "personal";
    const node = !explicitNode && nonNodeSource
      ? (nodes.inspect?.(owner, nodeId) || { id: nodeId, online: false, engines: [] })
      : nodes.lookup(owner, nodeId);

    const fetchCodex = async () => {
      if (!node.engines.includes("codex")) {
        return { enabled: false, ok: false, updatedAt: Date.now(), providers: [] };
      }
      const r = await nodes.resolve({ owner, nodeId, engine: "codex" }).getRateLimits({ force: refresh });
      nodeLimitHistory?.record(nodeId, "codex", r);
      return { enabled: true, ...r };
    };

    const fetchAgy = async () => {
      if (!node.engines.includes("agy")) {
        return { enabled: false, ok: false, updatedAt: Date.now(), items: [] };
      }
      const r = await nodes.resolve({ owner, nodeId, engine: "agy" }).getRateLimits({ force: refresh });
      nodeLimitHistory?.record(nodeId, "agy", r);
      return { enabled: true, ...r };
    };

    const fetchClaude = async () => {
      if (!node.engines.includes("claude")) {
        return { enabled: false, ok: false, updatedAt: Date.now(), providers: [] };
      }
      const r = await nodes.resolve({ owner, nodeId, engine: "claude" }).getRateLimits({ force: refresh });
      nodeLimitHistory?.record(nodeId, "claude", r);
      return { enabled: true, ...r };
    };

    const fetchWhisper = () => readGroqWhisperLimits({ force: refresh });
    const fetchGroq = async () => {
      const [llm, whisper] = await Promise.all([
        pluginLlm.getLimitsSnapshot({ force: refresh }),
        readGroqWhisperLimits({ force: refresh }),
      ]);
      return {
        enabled: Boolean(llm?.enabled || whisper?.enabled),
        ok: Boolean(llm?.ok || whisper?.ok),
        provider: llm?.provider === "groq" || whisper?.provider === "groq" ? "groq" : (whisper?.provider || "none"),
        updatedAt: Math.max(Number(llm?.updatedAt || 0), Number(whisper?.updatedAt || 0), Date.now()),
        llm,
        whisper,
      };
    };

    const fetchPersonal = async () => {
      const storageUsage = await Promise.resolve()
        .then(() => storageArtifacts.getUsage(owner))
        .catch(() => ({ usedBytes: 0, quotaBytes: 2 * 1024 * 1024 * 1024 }));
      const v3Stats = db.getOwnerUsageStats(owner);
      const personalLimits = restricted ? userLimits.getSnapshot(owner) : null;
      const rolling = typeof userLimits?.getPersonalRollingStats === "function"
        ? userLimits.getPersonalRollingStats(owner)
        : null;
      const weeklyShare = !restricted && typeof nodeLimitHistory?.getOwnerWeeklyShare === "function"
        ? nodeLimitHistory.getOwnerWeeklyShare(nodeId, owner, { allowedEngines: node.engines })
        : null;
      return {
        ...v3Stats,
        storageUsedBytes: Number(storageUsage?.usedBytes || 0),
        storageQuotaBytes: Number(storageUsage?.quotaBytes || 2 * 1024 * 1024 * 1024),
        ...(rolling ? { rolling } : {}),
        ...(weeklyShare ? { weeklyShare } : {}),
        ...(personalLimits ? { personalLimits } : {}),
      };
    };

    if (restricted) {
      const personal = await fetchPersonal();
      sendJson(res, 200, {
        restricted: true,
        ...(source ? { source } : {}),
        updatedAt: Date.now(),
        personal,
      });
      return true;
    }

    if (source === "history") {
      const history = typeof nodeLimitHistory?.getClientHistory === "function"
        ? nodeLimitHistory.getClientHistory(nodeId, owner, { allowedEngines: node.engines })
        : null;
      sendJson(res, 200, { nodeId, source: "history", updatedAt: Date.now(), history });
      return true;
    }
    if (source === "codex") {
      sendJson(res, 200, { nodeId, source: "codex", updatedAt: Date.now(), codex: await fetchCodex(), ...(nodeLimitHistory?.getClientHistory ? { history: nodeLimitHistory.getClientHistory(nodeId, owner, { allowedEngines: node.engines }) } : {}) });
      return true;
    }
    if (source === "agy") {
      sendJson(res, 200, { nodeId, source: "agy", updatedAt: Date.now(), agy: await fetchAgy(), ...(nodeLimitHistory?.getClientHistory ? { history: nodeLimitHistory.getClientHistory(nodeId, owner, { allowedEngines: node.engines }) } : {}) });
      return true;
    }
    if (source === "claude") {
      sendJson(res, 200, { nodeId, source: "claude", updatedAt: Date.now(), claude: await fetchClaude(), ...(nodeLimitHistory?.getClientHistory ? { history: nodeLimitHistory.getClientHistory(nodeId, owner, { allowedEngines: node.engines }) } : {}) });
      return true;
    }
    if (source === "whisper") {
      sendJson(res, 200, { source: "whisper", updatedAt: Date.now(), whisper: await fetchWhisper() });
      return true;
    }
    if (source === "groq") {
      const groq = await fetchGroq();
      sendJson(res, 200, { source: "groq", updatedAt: Date.now(), groq, whisper: groq.whisper });
      return true;
    }
    if (source === "personal") {
      sendJson(res, 200, { source: "personal", updatedAt: Date.now(), personal: await fetchPersonal(), tts: getTtsQuotaNotice() });
      return true;
    }

    const [codex, agy, claude, groq, personal] = await Promise.all([
      fetchCodex(),
      fetchAgy(),
      fetchClaude(),
      fetchGroq(),
      fetchPersonal(),
    ]);
    sendJson(res, 200, { nodeId, updatedAt: Date.now(), codex, agy, claude, whisper: groq.whisper, groq, personal, ...(nodeLimitHistory?.getClientHistory ? { history: nodeLimitHistory.getClientHistory(nodeId, owner, { allowedEngines: node.engines }) } : {}), tts: getTtsQuotaNotice() });
    return true;
  }

  // GET /app/api/devices/pending
  if (req.method === "GET" && pathname === "/app/api/devices/pending") {
    try {
      const r = await pilot({ action: "pending", user: owner }, 25000);
      sendJson(res, 200, { requests: Array.isArray(r?.requests) ? r.requests : [] });
    } catch {
      sendJson(res, 200, { requests: [] });
    }
    return true;
  }

  // POST /app/api/devices/approve
  if (req.method === "POST" && pathname === "/app/api/devices/approve") {
    const body = await readJsonBody(req);
    const id = String(body.id || "");
    const topic = Number(body.topic ?? 0);
    if (!id || !Number.isSafeInteger(topic) || topic < 0) {
      sendJson(res, 400, { error: "Invalid pairing request id/topic" });
      return true;
    }
    const r = await pilot({ action: "approve", user: owner, id, topic });
    pilotCache.invalidate(owner);
    if (r?.error) {
      sendJson(res, 400, { error: r.error });
      return true;
    }
    sendJson(res, 200, { ok: true, binding: r?.binding });
    return true;
  }

  // POST /app/api/devices/deny
  if (req.method === "POST" && pathname === "/app/api/devices/deny") {
    const body = await readJsonBody(req);
    const id = String(body.id || "");
    const topic = Number(body.topic ?? 0);
    if (!id || !Number.isSafeInteger(topic) || topic < 0) {
      sendJson(res, 400, { error: "Invalid pairing request id/topic" });
      return true;
    }
    const r = await pilot({ action: "deny", user: owner, id, topic });
    pilotCache.invalidate(owner);
    if (r?.error) {
      sendJson(res, 400, { error: r.error });
      return true;
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  // POST /app/api/devices/unpair
  if (req.method === "POST" && pathname === "/app/api/devices/unpair") {
    const body = await readJsonBody(req);
    const id = String(body.id || "").trim();
    if (!id || id.length > 128) {
      sendJson(res, 400, { error: "Некорректный идентификатор устройства" });
      return true;
    }
    const r = await pilot({ action: "unpair", user: owner, id });
    pilotCache.invalidate(owner);
    if (r?.error) {
      sendJson(res, r.error === "unavailable" ? 404 : 400, { error: r.error });
      return true;
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (req.method === "GET" && pathname === "/app/api/nodes") {
    sendJson(res, 200, { nodes: nodes.list(owner) });
    return true;
  }

  // GET /app/api/models
  if (req.method === "GET" && pathname === "/app/api/models") {
    const { nodeId } = resolveDefaultDeviceNodeId(
      nodes,
      owner,
      urlObj.searchParams.get("nodeId")
    );
    const node = nodes.lookup(owner, nodeId);
    const rawCodexModels = node.engines.includes("codex")
      ? await nodes.models({ owner, nodeId, engine: "codex" }) : [];
    const codexModels = userLimits ? userLimits.filterModels(owner, "codex", rawCodexModels) : rawCodexModels;
    let allModels = [...codexModels];
    let agyAuthenticated = false;
    let agyModels = [];
    if (node.engines.includes("agy")) {
      const rawAgyModels = await nodes.models({ owner, nodeId, engine: "agy" });
      agyAuthenticated = rawAgyModels.length > 0;
      agyModels = userLimits ? userLimits.filterModels(owner, "agy", rawAgyModels) : rawAgyModels;
      allModels = [...allModels, ...agyModels];
    }
    let claudeModels = [];
    if (node.engines.includes("claude")) {
      const rawClaudeModels = await nodes.models({ owner, nodeId, engine: "claude" });
      claudeModels = userLimits ? userLimits.filterModels(owner, "claude", rawClaudeModels) : rawClaudeModels;
      allModels = [...allModels, ...claudeModels];
    }
    const defaultModel = node.engines.includes("codex")
      ? preferredModelId("codex", codexModels)
      : node.engines.includes("agy")
        ? preferredModelId("agy", agyModels)
        : preferredModelId("claude", claudeModels);
    sendJson(res, 200, {
      defaultModel,
      nodeId,
      codexEnabled: node.engines.includes("codex"),
      agyAuthenticated,
      claudeEnabled: node.engines.includes("claude"),
      models: allModels,
    });
    return true;
  }

  // POST /app/api/stt
  if (req.method === "POST" && pathname === "/app/api/stt") {
    const encoding = String(urlObj.searchParams.get("encoding") || "").toLowerCase();
    let buf;
    let audioMime = req.headers["content-type"];
    try {
      if (encoding === "base64") {
        const raw = await readRawBody(req, Math.ceil(MAX_STT_BYTES * 1.4) + 1024);
        const parsed = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const b64 = String(parsed?.dataBase64 || "").replace(/\s+/g, "");
        if (parsed?.mime) audioMime = String(parsed.mime);
        buf = b64 ? Buffer.from(b64, "base64") : Buffer.alloc(0);
        if (buf.length > MAX_STT_BYTES) {
          throw Object.assign(new Error("Аудиофайл слишком большой (макс. 20 МБ)"), { status: 413 });
        }
      } else {
        buf = await readRawBody(req, MAX_STT_BYTES);
      }
    } catch (err) {
      sendJson(res, err?.status || 400, {
        ok: false,
        error: err?.message || "ошибка чтения аудио",
      });
      return true;
    }
    if (!buf || buf.length < 32) {
      sendJson(res, 400, { ok: false, emptyBody: true, error: "пустая голосовая запись" });
      return true;
    }
    const sttBin =
      process.env.AMADEUS_STT_BIN || path.join(os.homedir(), ".local", "bin", "kurisu-stt");
    const ext = extFromAudioMime(audioMime);
    const tmpFile = path.join(
      os.tmpdir(),
      `amadeus-stt-${crypto.randomBytes(6).toString("hex")}${ext}`
    );
    try {
      await fs.promises.writeFile(tmpFile, buf, { mode: 0o600 });
      const { stdout } = await execFileAsync(sttBin, ["--json", tmpFile], {
        timeout: 90_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const rawLine = String(stdout || "").trim().split(/\r?\n/).pop() || "";
      let parsed = null;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        parsed = { ok: true, text: String(stdout || "").trim() };
      }
      if (parsed?.rateLimited) {
        sendJson(res, 429, {
          ok: false,
          rateLimited: true,
          error: parsed.error || "голосовое api кончилось — напиши текстом",
        });
        return true;
      }
      if (parsed?.ok === false) {
        sendJson(res, 500, {
          ok: false,
          error: parsed.error || "не удалось расшифровать голосовое",
        });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        text: String(parsed?.text || "").trim(),
        provider: String(parsed?.provider || "groq"),
      });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || "ошибка расшифровки голоса" });
    } finally {
      await fs.promises.unlink(tmpFile).catch(() => {});
    }
    return true;
  }

  return false;
}
