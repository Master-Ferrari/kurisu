import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { DESKTOP_LATEST_VERSION, readJsonBody, sendJson } from "./helpers.mjs";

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
  if (force || !cached) {
    try {
      const r = await fetch("https://api.groq.com/openai/v1/models/whisper-large-v3", {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) {
        probeError = `groq api HTTP ${r.status}`;
      }
    } catch (err) {
      probeError = err?.message || "не удалось подключиться к groq";
    }
  }

  const audioLim = Math.max(1, Number(cached?.audioSecondsLimit || 7200));
  const rawAudioResetAt = Number(cached?.audioSecondsResetAt || 0);
  const audioExpired = rawAudioResetAt > 0 && now >= rawAudioResetAt;
  const audioRem = audioExpired
    ? audioLim
    : Math.max(0, Math.min(audioLim, cached?.audioSecondsRemaining !== undefined ? Number(cached.audioSecondsRemaining) : audioLim));
  const audioRemPct = Math.max(0, Math.min(100, Math.round((audioRem / audioLim) * 100)));

  const reqLim = Math.max(1, Number(cached?.requestsLimit || 2000));
  const rawReqResetAt = Number(cached?.requestsResetAt || 0);
  const reqExpired = rawReqResetAt > 0 && now >= rawReqResetAt;
  const reqRem = reqExpired
    ? reqLim
    : Math.max(0, Math.min(reqLim, cached?.requestsRemaining !== undefined ? Number(cached.requestsRemaining) : reqLim));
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
    ...(probeError ? { error: probeError } : cached?.error && cached.ok === false ? { error: String(cached.error) } : {}),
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

export function buildUnifiedDevicesList(d, b) {
  const rawOnline = Array.isArray(d?.devices) ? d.devices : [];
  const rawPaired = Array.isArray(b?.bindings) ? b.bindings : [];

  const activeDevices = rawOnline.map((x) => ({
    id: String(x.id || ""),
    bindingId: String(x.binding || ""),
    shortId: String(x.id || "").slice(0, 8),
    label: String(x.label || "").trim() || "ПК",
    folderName: x.shares?.[0]?.name || "",
  }));

  const pairedDevices = rawPaired.map((x) => ({
    id: String(x.id || ""),
    label: String(x.label || "").trim() || "ПК",
  }));

  const onlineByBinding = new Map();
  const matchedOnlineIds = new Set();
  for (const on of activeDevices) {
    if (on.bindingId) onlineByBinding.set(on.bindingId, on);
  }

  const devices = [];
  for (const p of pairedDevices) {
    let on = onlineByBinding.get(p.id) || null;
    if (!on) {
      on = activeDevices.find((x) => !x.bindingId && !matchedOnlineIds.has(x.id) && x.label === p.label) || null;
    }
    if (on) matchedOnlineIds.add(on.id);
    devices.push({
      bindingId: p.id,
      deviceId: on?.id || "",
      shortId: (on?.shortId || p.id.slice(0, 8)),
      label: (on?.label && on.label !== "ПК" ? on.label : p.label) || "ПК",
      online: Boolean(on),
      folderName: on?.folderName || "",
    });
  }

  for (const on of activeDevices) {
    if (matchedOnlineIds.has(on.id)) continue;
    if (on.bindingId && devices.some((x) => x.bindingId === on.bindingId)) continue;
    devices.push({
      bindingId: on.bindingId || on.id,
      deviceId: on.id,
      shortId: on.shortId,
      label: on.label || "ПК",
      online: true,
      folderName: on.folderName || "",
    });
  }

  devices.sort((a, bItem) => Number(bItem.online) - Number(a.online) || a.label.localeCompare(bItem.label));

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

export async function handleDeviceAndMetaRoutes({
  req,
  res,
  pathname,
  urlObj,
  owner,
  agentId,
  openclawConfig,
  gateway,
  adminService,
  agyBackend,
  storageArtifacts,
  pilot,
  pilotCache,
  modelsCacheRef,
  resolveOwnerUsername,
}) {
  // GET /app/api/me
  if (req.method === "GET" && pathname === "/app/api/me") {
    const force = urlObj.searchParams.get("refresh") === "1";
    const [snap, username] = await Promise.all([
      pilotCache.get(owner, { force }),
      resolveOwnerUsername(owner),
    ]);
    const { folder, activeDevices, pairedDevices, devices } = buildUnifiedDevicesList(snap.d, snap.b);
    sendJson(res, 200, {
      owner,
      username,
      agentId,
      role: agentId === "admin" ? "admin" : "user",
      agyEnabled: adminService.hasAgyAccess(owner),
      agyInstalled: agyBackend.isInstalled(),
      desktopLatestVersion: DESKTOP_LATEST_VERSION,
      folder,
      activeDevices,
      pairedDevices,
      devices,
      thinkingDefault: openclawConfig?.agents?.defaults?.thinkingDefault || "medium",
    });
    return true;
  }

  // GET /app/api/limits (Codex quota + AGY quota + Groq Whisper STT + 7-day personal usage; supports ?source=codex|agy|whisper|personal)
  if (req.method === "GET" && pathname === "/app/api/limits") {
    const refresh = urlObj.searchParams.get("refresh") === "1";
    const source = String(urlObj.searchParams.get("source") || "").trim().toLowerCase();
    const agyEnabled = adminService.hasAgyAccess(owner);

    const fetchCodex = async () => {
      const codexRaw = await gateway.request("usage.status", {}, 10_000).catch((err) => ({ _error: err?.message || "недоступно" }));
      if (codexRaw && !codexRaw._error && Array.isArray(codexRaw.providers)) {
        return {
          ok: true,
          updatedAt: Number(codexRaw.updatedAt || Date.now()),
          providers: codexRaw.providers.map((p) => ({
            provider: String(p.provider || ""),
            displayName: String(p.displayName || p.provider || "Codex"),
            plan: String(p.plan || ""),
            windows: Array.isArray(p.windows)
              ? p.windows.map((w) => {
                  const used = Math.max(0, Math.min(100, Math.round(Number(w.usedPercent ?? 0))));
                  return {
                    label: String(w.label || ""),
                    usedPercent: used,
                    remainingPercent: 100 - used,
                    resetAt: Number(w.resetAt || 0),
                  };
                })
              : [],
          })),
        };
      }
      return {
        ok: false,
        updatedAt: Date.now(),
        providers: [],
        error: String(codexRaw?._error || "не удалось получить лимиты codex"),
      };
    };

    const fetchAgy = async () => {
      if (!agyEnabled) {
        return { enabled: false, ok: false, updatedAt: Date.now(), items: [] };
      }
      const agyRes = await agyBackend.getUsage({ force: refresh }).catch((err) => ({ ok: false, error: err?.message || "недоступно", items: [] }));
      return {
        enabled: true,
        ok: Boolean(agyRes?.ok),
        updatedAt: Number(agyRes?.updatedAt || Date.now()),
        items: Array.isArray(agyRes?.items) ? agyRes.items : [],
        ...(agyRes?.error ? { error: agyRes.error } : {}),
      };
    };

    const fetchWhisper = async () => {
      return readGroqWhisperLimits({ force: refresh }).catch((err) => ({
        enabled: true,
        ok: false,
        provider: "groq",
        model: "whisper-large-v3",
        updatedAt: Date.now(),
        windows: [],
        error: err?.message || "не удалось получить лимиты whisper",
      }));
    };

    const fetchPersonal = async () => {
      const storageUsage = await Promise.resolve()
        .then(() => storageArtifacts.getUsage(owner))
        .catch(() => ({ usedBytes: 0, quotaBytes: 2 * 1024 * 1024 * 1024 }));
      const since7d = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const ocUsage = adminService.getOwnerUsage(owner, { sinceMs: since7d });
      const agyStats = agyEnabled
        ? agyBackend.getOwnerStats(owner, { sinceMs: since7d })
        : { sessionsCount: 0, messagesCount: 0, lastActiveAt: 0 };
      return {
        totalTokens: Number(ocUsage.totalTokens || 0),
        inputTokens: Number(ocUsage.inputTokens || 0),
        outputTokens: Number(ocUsage.outputTokens || 0),
        sessionsCount: Number(ocUsage.sessionsCount || 0),
        messagesCount: Number(ocUsage.messagesCount || 0),
        agySessionsCount: Number(agyStats.sessionsCount || 0),
        agyMessagesCount: Number(agyStats.messagesCount || 0),
        lastActiveAt: Math.max(Number(ocUsage.lastActiveAt || 0), Number(agyStats.lastActiveAt || 0)),
        storageUsedBytes: Number(storageUsage?.usedBytes || 0),
        storageQuotaBytes: Number(storageUsage?.quotaBytes || 2 * 1024 * 1024 * 1024),
      };
    };

    if (source === "codex") {
      sendJson(res, 200, { source: "codex", updatedAt: Date.now(), codex: await fetchCodex() });
      return true;
    }
    if (source === "agy") {
      sendJson(res, 200, { source: "agy", updatedAt: Date.now(), agy: await fetchAgy() });
      return true;
    }
    if (source === "whisper") {
      sendJson(res, 200, { source: "whisper", updatedAt: Date.now(), whisper: await fetchWhisper() });
      return true;
    }
    if (source === "personal") {
      sendJson(res, 200, { source: "personal", updatedAt: Date.now(), personal: await fetchPersonal() });
      return true;
    }

    const [codex, agy, whisper, personal] = await Promise.all([
      fetchCodex(),
      fetchAgy(),
      fetchWhisper(),
      fetchPersonal(),
    ]);

    sendJson(res, 200, {
      updatedAt: Date.now(),
      codex,
      agy,
      whisper,
      personal,
    });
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

  // GET /app/api/models
  if (req.method === "GET" && pathname === "/app/api/models") {
    const now = Date.now();
    if (!modelsCacheRef.models.length || now - modelsCacheRef.at > 60_000) {
      try {
        const resModels = await gateway.request("models.list", {});
        const raw = Array.isArray(resModels?.models) ? resModels.models : [];
        modelsCacheRef.at = now;
        modelsCacheRef.models = raw
          .filter((m) => m && m.id && !String(m.id).includes("-healthcare"))
          .map((m) => ({
            id: m.provider ? `${m.provider}/${m.id}` : String(m.id),
            shortId: String(m.id),
            name: String(m.name || m.id),
            provider: String(m.provider || ""),
            reasoning: Boolean(m.reasoning),
            thinkingOptions: Array.isArray(m.thinkingLevels)
              ? m.thinkingLevels.map((x) => (typeof x === "string" ? x : x?.id)).filter(Boolean)
              : m.reasoning
                ? ["low", "medium", "high", "xhigh", "max", "ultra"]
                : [],
          }));
      } catch {}
    }
    let allModels = [...modelsCacheRef.models];
    let agyAuthenticated = false;
    if (adminService.hasAgyAccess(owner)) {
      const agyRes = await agyBackend.listModels().catch(() => ({ models: [], authenticated: false }));
      agyAuthenticated = Boolean(agyRes.authenticated);
      allModels = [...allModels, ...(agyRes.models || [])];
    }
    sendJson(res, 200, {
      defaultModel: openclawConfig?.agents?.defaults?.model?.primary || "",
      agyAuthenticated,
      models: allModels,
    });
    return true;
  }

  // POST /app/api/stt (transcribe recorded voice message via kurisu-stt --json)
  if (req.method === "POST" && pathname === "/app/api/stt") {
    let buf;
    try {
      buf = await readRawBody(req, MAX_STT_BYTES);
    } catch (err) {
      sendJson(res, err?.status || 400, { ok: false, error: err?.message || "ошибка чтения аудио" });
      return true;
    }
    if (!buf || buf.length < 32) {
      sendJson(res, 400, { ok: false, error: "пустая голосовая запись" });
      return true;
    }
    const sttBin = process.env.AMADEUS_STT_BIN || path.join(os.homedir(), ".local", "bin", "kurisu-stt");
    const ext = extFromAudioMime(req.headers["content-type"]);
    const tmpFile = path.join(os.tmpdir(), `amadeus-stt-${crypto.randomBytes(6).toString("hex")}${ext}`);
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
        sendJson(res, 500, { ok: false, error: parsed.error || "не удалось расшифровать голосовое" });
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
