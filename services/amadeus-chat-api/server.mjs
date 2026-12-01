import { spawn } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Prefer IPv4 so Telegram Bot API calls never stall on unreachable IPv6 routes
dns.setDefaultResultOrder("ipv4first");

import { createAccessRequestStore } from "./access-requests.mjs";
import { createAdminService, lookupTelegramIdByUsername } from "./admin-service.mjs";
import { createAgyBackend, isAgySessionKey } from "./agy-backend.mjs";
import { GatewayClient } from "./gateway-client.mjs";
import { createLoginCodeStore } from "./login-codes.mjs";
import { createMediaStore, stripMediaDirectives } from "./media-store.mjs";
import { createSelfChatStore, isSelfChatKey, isSelfChatKeyForOwner, selfChatKeyForOwner } from "./self-chat.mjs";
import { StateStore } from "./state-store.mjs";
import { createStorageArtifactsService } from "./storage-artifacts.mjs";
import { createTopicTitleResolver, readTelegramUsernameFromDb } from "./topic-titles.mjs";
import {
  classifySession,
  formatHistoryMessages,
  isSessionOwnedBy,
  isValidOwner,
  mintProjectSessionKey,
  resolveAgentForOwner,
  resolveTelegramTargetFromKey,
} from "./user-scope.mjs";
import { createVmDirectory, listVmDirectories, resolveVmPath } from "./vm-browser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

const PORT = Number(process.env.AMADEUS_CHAT_PORT || 24785);
const HOST = process.env.AMADEUS_CHAT_HOST || "127.0.0.1";
const OPENCLAW_CONFIG_PATH =
  process.env.OPENCLAW_CONFIG_PATH || "/home/nv1c56f5f39540/.openclaw/openclaw.json";
const INTERNAL_KEY_PATH =
  process.env.AMADEUS_CHAT_KEY_PATH || "/home/nv1c56f5f39540/.config/amadeus-chat-api.key";
const STATE_PATH =
  process.env.AMADEUS_CHAT_STATE_PATH || "/home/nv1c56f5f39540/.local/share/amadeus-chat-api/state.json";

function digest(str) {
  return crypto.createHash("sha256").update(str).digest();
}

function escapeTgHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function extractEventText(message) {
  if (!message) return "";
  if (typeof message === "string") return message;
  if (typeof message.text === "string") return message.text;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n")
      .trim();
  }
  return "";
}

async function telegramCall(botToken, method, payload, fetchImpl = globalThis.fetch) {
  if (!botToken) return null;
  const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  return res.ok && data.ok ? data.result : null;
}

async function telegramSend(botToken, payload, fetchImpl = globalThis.fetch) {
  return telegramCall(botToken, "sendMessage", payload, fetchImpl);
}

async function telegramSendFile(botToken, { chatId, threadId, replyToMessageId, entry }, fetchImpl = globalThis.fetch) {
  if (!botToken || !entry?.realPath) return null;
  try {
    const buf = await fsp.readFile(entry.realPath);
    const isPhoto = entry.kind === "image" && buf.length <= 9 * 1024 * 1024;
    const method = isPhoto ? "sendPhoto" : "sendDocument";
    const field = isPhoto ? "photo" : "document";
    const form = new FormData();
    form.set("chat_id", String(chatId));
    if (threadId) form.set("message_thread_id", String(threadId));
    if (replyToMessageId) form.set("reply_parameters", JSON.stringify({ message_id: replyToMessageId }));
    form.set(field, new Blob([buf], { type: entry.mime || "application/octet-stream" }), entry.name || "file");
    const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: "POST",
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json().catch(() => ({}));
    return res.ok && data.ok ? data.result : null;
  } catch {
    return null;
  }
}

function pilotCall(payload, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const child = spawn("sudo", ["-n", "/opt/kurisu-connect/pilot-files"], {
      timeout: timeoutMs,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    child.once("error", reject);
    child.stdin.on("error", () => {});
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error(stderr.trim() || `pilot-files exit ${code}`));
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

async function readRawBody(req, maxBytes = 10 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error("Payload too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error("Payload too large"), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON"), { status: 400 });
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

export function createChatApiServer({
  gateway,
  openclawConfig,
  openclawConfigPath = null,
  openclawDir = process.env.OPENCLAW_STATE_DIR || "/home/nv1c56f5f39540/.openclaw",
  adminMetaPath = null,
  adminTokensPath = null,
  loginCodesPath = null,
  accessRequestsPath = null,
  agySessionsPath = null,
  selfChatPath = null,
  agyOpts = {},
  artifactsPath = null,
  loginCodeTtlMs = undefined,
  clock = Date.now,
  internalKey,
  pilot = pilotCall,
  stateStore = new StateStore(null),
  vmOpts = {},
  mediaOpts = {},
  fetchImpl = globalThis.fetch,
  resolveTopicTitles = createTopicTitleResolver(),
}) {
  const expectedKeyDigest = digest(internalKey);
  const botToken = openclawConfig?.channels?.telegram?.accounts?.default?.botToken || "";
  const mediaStore = createMediaStore({ openclawDir, ...vmOpts, ...mediaOpts });
  /** @type {Map<string, Set<http.ServerResponse>>} */
  const sseClients = new Map();
  /** @type {Map<string, {chatId: string, threadId?: number, replyToMessageId?: number}>} */
  const pendingMirrors = new Map();
  /** @type {Map<string, Set<string>>} sessionKey -> active runIds */
  const activeRuns = new Map();
  let modelsCache = { at: 0, models: [] };
  const usernameCache = new Map();

  async function resolveOwnerUsername(owner) {
    if (usernameCache.has(owner)) return usernameCache.get(owner);
    let handle = readTelegramUsernameFromDb(owner);
    if (!handle && botToken) {
      try {
        const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/getChat?chat_id=${encodeURIComponent(owner)}`, {
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        });
        const data = await res.json().catch(() => ({}));
        const chat = res.ok && data?.ok ? data.result : null;
        if (chat?.username) handle = "@" + String(chat.username).replace(/^@+/, "");
        else if (chat?.first_name) handle = String(chat.first_name).trim();
      } catch {}
    }
    if (handle) usernameCache.set(owner, handle);
    return handle || owner;
  }

  let storageArtifactsRef = null;
  const adminService = createAdminService({
    openclawConfig,
    openclawConfigPath,
    openclawDir,
    metaPath: adminMetaPath,
    tokensPath: adminTokensPath,
    resolveUsername: resolveOwnerUsername,
    getStorageUsage: (owner) => storageArtifactsRef?.getUsage(owner),
    gateway,
  });
  const storageArtifacts = createStorageArtifactsService({
    ...(vmOpts.userBase ? { userBase: vmOpts.userBase } : {}),
    artifactsPath,
    mediaStore,
    getQuotaBytes: (owner) => adminService.getStorageQuotaBytes(owner),
  });
  storageArtifactsRef = storageArtifacts;
  const loginCodes = createLoginCodeStore({
    filePath: loginCodesPath,
    ...(loginCodeTtlMs ? { ttlMs: loginCodeTtlMs } : {}),
    clock,
  });
  const accessRequests = createAccessRequestStore({
    filePath: accessRequestsPath,
    clock,
  });
  const selfChat = createSelfChatStore({ filePath: selfChatPath });
  const agyBackend = createAgyBackend({
    ...(vmOpts.userBase ? { userBase: vmOpts.userBase } : {}),
    sessionsPath: agySessionsPath,
    onBackgroundEvent: (ev) => {
      if (!ev || !ev.owner || !ev.sessionKey) return;
      if (ev.kind === "tool") {
        broadcastToOwner(ev.owner, "tool", { sessionKey: ev.sessionKey, runId: ev.runId, data: { name: ev.name, phase: "start" } });
      } else if (ev.kind === "delta") {
        broadcastToOwner(ev.owner, "chat", {
          sessionKey: ev.sessionKey,
          runId: ev.runId,
          state: "delta",
          message: { role: "assistant", content: [{ type: "text", text: ev.text || "" }] },
        });
      } else if (ev.kind === "steps") {
        broadcastToOwner(ev.owner, "steps", { sessionKey: ev.sessionKey, runId: ev.runId, steps: ev.steps || [] });
      } else if (ev.kind === "question") {
        broadcastToOwner(ev.owner, "question", { sessionKey: ev.sessionKey, runId: ev.runId, question: ev.question });
      } else if (ev.kind === "final") {
        const agId = resolveAgentForOwner(ev.owner, openclawConfig);
        syncAgySessionArtifacts(ev.owner, agId, ev.sessionKey).catch(() => {});
        broadcastToOwner(ev.owner, "chat", {
          sessionKey: ev.sessionKey,
          runId: ev.runId,
          state: "final",
          message: { role: "assistant", content: [{ type: "text", text: ev.text || "" }] },
        });
      }
    },
    ...agyOpts,
  });

  async function syncAgySessionArtifacts(owner, agentId, key) {
    const agySess = agyBackend.getSession(key);
    if (!agySess || agySess.owner !== String(owner)) return;
    const sessMeta = stateStore.getSession(key);
    const workspace = sessMeta?.workspace || agySess.workspace || { mode: "none" };
    const messages = agyBackend.getHistory(key, {
      resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, opts),
    });
    await storageArtifacts.syncFromHistoryMessages(owner, agentId, {
      sessionKey: key,
      sessionTitle: sessMeta?.title || agySess.title || "",
      workspace,
      messages,
    });
  }
  const codeCooldown = new Map(); // `${scope}:${owner}` -> lastSentMs

  function authenticateInternalKeyOnly(req) {
    const key = String(req.headers["x-amadeus-internal-key"] || "");
    if (!key || !crypto.timingSafeEqual(digest(key), expectedKeyDigest)) {
      throw Object.assign(new Error("Unauthorized internal caller"), { status: 403 });
    }
  }

  const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

  function broadcastToOwner(owner, eventName, payload) {
    const set = sseClients.get(owner);
    if (!set || set.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of set) {
      try {
        res.write(frame);
      } catch {
        set.delete(res);
      }
    }
  }

  function resolveOwnerForEventKey(sk) {
    const m = sk.match(/^agent:(?:main|admin|exec|admin_safe):(?:telegram|amadeus):direct:([1-9]\d{0,18})(?::|$)/);
    if (m) return m[1];
    return stateStore.getSession(sk)?.owner || null;
  }

  async function mirrorOneAssistantPayload(mirror, rawText, mediaPaths, owner, agentId) {
    const cleanText = String(rawText || "").trim();
    const dedupKey = cleanText ? crypto.createHash("sha256").update(cleanText).digest("hex").slice(0, 16) : "";
    if (cleanText && !mirror.sentKeys.has(dedupKey)) {
      mirror.sentKeys.add(dedupKey);
      const chunks = [];
      for (let i = 0; i < cleanText.length; i += 4000) {
        chunks.push(cleanText.slice(i, i + 4000));
      }
      for (const chunk of chunks) {
        const payload = {
          chat_id: mirror.chatId,
          text: chunk,
          ...(mirror.threadId ? { message_thread_id: mirror.threadId } : {}),
          ...(mirror.replyToMessageId ? { reply_parameters: { message_id: mirror.replyToMessageId } } : {}),
        };
        const sent = await telegramSend(botToken, payload, fetchImpl).catch(() => null);
        if (sent?.message_id) mirror.replyToMessageId = undefined;
      }
    }
    for (const p of mediaPaths || []) {
      const reg = mediaStore.registerFile(owner, agentId, p);
      const entry = reg ? mediaStore.getForOwner(reg.token, owner) : null;
      if (entry && !mirror.sentKeys.has("file:" + entry.token)) {
        mirror.sentKeys.add("file:" + entry.token);
        const sent = await telegramSendFile(
          botToken,
          { chatId: mirror.chatId, threadId: mirror.threadId, replyToMessageId: mirror.replyToMessageId, entry },
          fetchImpl
        );
        if (sent?.message_id) mirror.replyToMessageId = undefined;
      }
    }
  }

  async function mirrorFinalReply(runId, message, owner, agentId) {
    const mirror = pendingMirrors.get(runId);
    if (!mirror || !botToken) return;
    if (!mirror.sentKeys) mirror.sentKeys = new Set();

    // Deliver the final event message immediately
    const rawText = extractEventText(message);
    const { cleanText, paths: mediaPaths } = stripMediaDirectives(rawText);
    await mirrorOneAssistantPayload(mirror, cleanText, mediaPaths, owner, agentId);

    // Keep mirror alive briefly to catch multi-bubble intermediate/follow-up messages in the same turn
    clearTimeout(mirror.cleanupTimer);
    mirror.cleanupTimer = setTimeout(() => pendingMirrors.delete(runId), 90_000);
    mirror.cleanupTimer.unref?.();

    // Reconcile any intermediate assistant text bubbles from this turn that OpenClaw didn't emit in `final`
    if (mirror.sessionKey && !mirror.reconciling) {
      mirror.reconciling = true;
      setTimeout(async () => {
        try {
          const hist = await gateway.request("chat.history", { sessionKey: mirror.sessionKey, limit: 40 });
          const raw = Array.isArray(hist?.messages) ? hist.messages : [];
          // Find the last user message at or after mirror.sentAt - 5000
          let startIdx = -1;
          for (let i = raw.length - 1; i >= 0; i--) {
            if (raw[i]?.role === "user" && Number(raw[i]?.timestamp || 0) >= mirror.sentAt - 5000) {
              startIdx = i + 1;
              break;
            }
          }
          if (startIdx >= 0) {
            for (let i = startIdx; i < raw.length; i++) {
              const m = raw[i];
              if (!m || m.role !== "assistant") continue;
              const txt = extractEventText(m);
              const parsed = stripMediaDirectives(txt);
              const deliveryUrls = Array.isArray(m.openclawDelivery?.mediaUrls) ? m.openclawDelivery.mediaUrls : [];
              await mirrorOneAssistantPayload(mirror, parsed.cleanText, [...parsed.paths, ...deliveryUrls], owner, agentId);
            }
          }
        } catch {
        } finally {
          mirror.reconciling = false;
        }
      }, 400).unref?.();
    }
  }

  function handleGatewayEvent(evt) {
    const p = evt?.payload;
    if (!p || typeof p !== "object") return;
    const sk = p.sessionKey;
    if (typeof sk !== "string") return;
    const owner = resolveOwnerForEventKey(sk);
    if (!owner) return;

    if (evt.event === "chat") {
      if (p.state === "delta" && p.runId) {
        let set = activeRuns.get(sk);
        if (!set) {
          set = new Set();
          activeRuns.set(sk, set);
        }
        set.add(p.runId);
      } else if (p.state === "final" || p.state === "error" || p.state === "aborted") {
        if (p.runId) {
          activeRuns.get(sk)?.delete(p.runId);
          if (activeRuns.get(sk)?.size === 0) activeRuns.delete(sk);
        } else {
          activeRuns.delete(sk);
        }
      }
      if (p.state === "final") {
        const agId = sk.startsWith("agent:admin:") ? "admin" : "main";
        if (p.runId && pendingMirrors.has(p.runId)) {
          mirrorFinalReply(p.runId, p.message, owner, agId).catch(() => {});
        }
        // Index any media/artifact refs from final reply immediately
        const rawTxt = extractEventText(p.message);
        const { paths: mPaths } = stripMediaDirectives(rawTxt);
        const sessMeta = stateStore.getSession(sk);
        for (const mp of mPaths) {
          const reg = mediaStore.registerFile(owner, agId, mp);
          const entry = reg ? mediaStore.getForOwner(reg.token, owner) : null;
          if (entry?.realPath) {
            storageArtifacts
              .recordCloudArtifact(owner, agId, {
                absPath: entry.realPath,
                name: entry.name,
                mime: entry.mime,
                size: entry.size,
                sessionKey: sk,
                sessionTitle: sessMeta?.title || "",
                origin: "assistant",
                copyIntoStorage: true,
              })
              .catch(() => {});
          }
        }
        if (sessMeta?.workspace?.mode === "pc" && rawTxt) {
          storageArtifacts
            .syncFromHistoryMessages(owner, agId, {
              sessionKey: sk,
              sessionTitle: sessMeta.title || "",
              workspace: sessMeta.workspace,
              messages: [{ role: "assistant", text: rawTxt, timestamp: Date.now() }],
            })
            .catch(() => {});
        }
      } else if ((p.state === "error" || p.state === "aborted") && p.runId) {
        pendingMirrors.delete(p.runId);
      }
      broadcastToOwner(owner, "chat", {
        sessionKey: sk,
        runId: p.runId,
        state: p.state,
        message: p.message,
        errorMessage: p.errorMessage,
      });
    } else if (evt.event === "agent" && p.stream === "tool") {
      broadcastToOwner(owner, "tool", {
        sessionKey: sk,
        runId: p.runId,
        data: p.data,
      });
    }
  }

  function authenticateApi(req) {
    const key = String(req.headers["x-amadeus-internal-key"] || "");
    if (!key || !crypto.timingSafeEqual(digest(key), expectedKeyDigest)) {
      throw Object.assign(new Error("Unauthorized internal caller"), { status: 403 });
    }
    const owner = String(req.headers["x-amadeus-owner"] || "");
    if (!isValidOwner(owner)) {
      throw Object.assign(new Error("Missing or invalid X-Amadeus-Owner"), { status: 401 });
    }
    return owner;
  }

  const NO_STORE = "no-store, no-cache, must-revalidate";
  const staticFiles = {
    "/app": { file: "index.html", type: "text/html; charset=utf-8", cache: NO_STORE },
    "/app/": { file: "index.html", type: "text/html; charset=utf-8", cache: NO_STORE },
    "/app/styles.css": { file: "styles.css", type: "text/css; charset=utf-8", cache: NO_STORE },
    "/app/app.js": { file: "app.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app/kas1.js": { file: "kas1.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app/midi.js": { file: "midi.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app/framemono/index.js": { file: "framemono/index.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app/framemono/grid.js": { file: "framemono/grid.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app/framemono/font-coverage.js": { file: "framemono/font-coverage.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app/framemono/style.css": { file: "framemono/style.css", type: "text/css; charset=utf-8", cache: NO_STORE },
    "/app/framemono/fonts/PTMono-Regular.ttf": { file: "framemono/fonts/PTMono-Regular.ttf", type: "font/ttf", cache: "public, max-age=86400" },
    "/app/assets/kurisu.kasc": { file: "assets/kurisu.kasc", type: "application/octet-stream", cache: "public, max-age=86400" },
    "/app/assets/hacking-to-the-gate.mid": { file: "assets/hacking-to-the-gate.mid", type: "audio/midi", cache: "public, max-age=86400" },
    "/admin": { file: "admin.html", type: "text/html; charset=utf-8", cache: NO_STORE },
    "/admin/": { file: "admin.html", type: "text/html; charset=utf-8", cache: NO_STORE },
    "/admin/admin.js": { file: "admin.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/admin/styles.css": { file: "styles.css", type: "text/css; charset=utf-8", cache: NO_STORE },
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;

    try {
      if (pathname === "/health") {
        return sendJson(res, 200, { ok: true, gatewayReady: Boolean(gateway?.ready) });
      }

      if (req.method === "GET" && /^\/app\/framemono\/fonts\/[A-Za-z0-9._-]+\.(?:ttf|woff2)$/.test(pathname)) {
        const fontFile = pathname.slice("/app/framemono/fonts/".length);
        const full = path.join(PUBLIC_DIR, "framemono", "fonts", fontFile);
        try {
          const content = await fsp.readFile(full);
          res.writeHead(200, {
            "Content-Type": fontFile.endsWith(".woff2") ? "font/woff2" : "font/ttf",
            "Cache-Control": "public, max-age=86400",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(content);
        } catch {
          sendJson(res, 404, { error: "Font not found" });
        }
        return;
      }

      if (req.method === "GET" && staticFiles[pathname]) {
        const asset = staticFiles[pathname];
        const full = path.join(PUBLIC_DIR, asset.file);
        try {
          const content = await fsp.readFile(full);
          res.writeHead(200, {
            "Content-Type": asset.type,
            "Cache-Control": asset.cache,
            "X-Content-Type-Options": "nosniff",
          });
          res.end(content);
        } catch {
          sendJson(res, 404, { error: "Asset not found" });
        }
        return;
      }

      // Internal relay sync: live Telegram allowFrom list (protected by internal key only)
      if (req.method === "GET" && pathname === "/internal/allowed-users") {
        authenticateInternalKeyOnly(req);
        const raw = openclawConfig?.channels?.telegram?.allowFrom || openclawConfig?.channels?.telegram?.accounts?.default?.allowFrom || [];
        return sendJson(res, 200, { users: [...new Set(raw.map(String).filter(isValidOwner))] });
      }

      // Internal 24h desktop login codes (for macOS DMG & code-based auth)
      if (req.method === "POST" && pathname === "/internal/login-code/issue") {
        authenticateInternalKeyOnly(req);
        const body = await readJsonBody(req);
        const issued = loginCodes.issue(body.owner, body.topic);
        return sendJson(res, 200, { ok: true, ...issued });
      }

      if (req.method === "POST" && pathname === "/internal/login-code/redeem") {
        authenticateInternalKeyOnly(req);
        const body = await readJsonBody(req);
        const redeemed = loginCodes.redeem(body.code);
        return sendJson(res, 200, redeemed);
      }

      // Unified Amadeus login via Telegram DM code (accepts @username, username, t.me/username, or numeric ID)
      if (req.method === "POST" && pathname === "/app/auth/request-code") {
        authenticateInternalKeyOnly(req);
        const body = await readJsonBody(req);
        const info = await adminService.resolveTargetIdentity(body.target);
        if (info.parsed.kind === "invalid") {
          return sendJson(res, 400, { ok: false, error: info.parsed.error });
        }
        if (!info.allowed) {
          return sendJson(res, 404, {
            ok: false,
            code: "NOT_FOUND",
            canRequestAccess: true,
            target: info.display,
            error: `Логин ${info.display} не найден в базе пользователей`,
          });
        }
        const now = clock();
        const ck = `app:${info.id}`;
        const prev = codeCooldown.get(ck) || 0;
        if (now - prev < 10_000) {
          return sendJson(res, 200, {
            ok: true,
            owner: info.id,
            display: info.username || info.display,
            reused: true,
            message: "Код уже отправлен в Telegram — проверь сообщения от бота",
          });
        }
        const issued = loginCodes.issue(info.id, 0);
        if (botToken) {
          const sent = await telegramSend(
            botToken,
            {
              chat_id: info.id,
              text: `🔑 <b>Код для входа в Amadeus:</b> <code>${issued.code}</code>`,
              parse_mode: "HTML",
            },
            fetchImpl
          ).catch(() => null);
          if (!sent) {
            return sendJson(res, 502, {
              ok: false,
              error: "Бот не смог написать тебе в ЛС. Открой @KurisuMakise17Bot в Telegram, нажми /start и попробуй снова.",
            });
          }
        }
        codeCooldown.set(ck, now);
        return sendJson(res, 200, {
          ok: true,
          owner: info.id,
          display: info.username || info.display,
        });
      }

      // Unified access request (notifies all admins in Telegram DM with Approve/Deny inline buttons)
      if (req.method === "POST" && (pathname === "/app/auth/request-access" || pathname === "/admin/auth/request-access")) {
        authenticateInternalKeyOnly(req);
        const scope = pathname.startsWith("/admin/") ? "admin" : "app";
        const body = await readJsonBody(req);
        const info = await adminService.resolveTargetIdentity(body.target);
        if (info.parsed.kind === "invalid") {
          return sendJson(res, 400, { ok: false, error: info.parsed.error });
        }
        if (scope === "app" && info.allowed) {
          return sendJson(res, 200, {
            ok: true,
            alreadyAllowed: true,
            message: "Доступ уже есть — можешь сразу запросить код входа!",
          });
        }
        if (scope === "admin" && info.admin) {
          return sendJson(res, 200, {
            ok: true,
            alreadyAllowed: true,
            message: "Права администратора уже есть — можешь сразу запросить код входа!",
          });
        }
        const displayFull =
          info.username && info.id
            ? `${info.username} (ID: ${info.id})`
            : info.id
              ? `ID: ${info.id}`
              : `${info.username || info.display} (ID пока неизвестен — ещё не писал боту)`;
        const { request: accReq, reused } = accessRequests.createOrReuse({
          scope,
          rawTarget: String(body.target || "").trim(),
          username: info.username,
          telegramId: info.id,
          display: displayFull,
        });
        if (!reused && botToken) {
          const admins = adminService.getAdminOwners();
          const scopeLabel = scope === "admin" ? "Kurisu Admin (права администратора)" : "Amadeus";
          const text =
            `🔔 <b>Запрос доступа в ${escapeTgHtml(scopeLabel)}</b>\n` +
            `Пользователь: <code>${escapeTgHtml(displayFull)}</code>`;
          const replyMarkup = {
            inline_keyboard: [
              [
                { text: "✅ Одобрить", callback_data: `amadeus:acc:approve:${accReq.id}` },
                { text: "❌ Отклонить", callback_data: `amadeus:acc:deny:${accReq.id}` },
              ],
            ],
          };
          const sentMsgs = [];
          for (const adminId of admins) {
            const sent = await telegramSend(
              botToken,
              {
                chat_id: adminId,
                text,
                parse_mode: "HTML",
                reply_markup: replyMarkup,
              },
              fetchImpl
            ).catch(() => null);
            if (sent?.message_id) {
              sentMsgs.push({ chatId: String(adminId), messageId: sent.message_id });
            }
          }
          accessRequests.setAdminMessages(accReq.id, sentMsgs);
        }
        const hint = info.id
          ? "Запрос отправлен админам. Как только одобрят, бот напишет тебе в Telegram."
          : "Запрос отправлен админам. Напиши /start боту @KurisuMakise17Bot в Telegram, чтобы тебя можно было сразу одобрить и прислать код!";
        return sendJson(res, 200, {
          ok: true,
          id: accReq.id,
          alreadyPending: reused,
          hasTelegramId: Boolean(info.id),
          message: reused ? "Запрос уже отправлен админам — ожидай решения." : hint,
        });
      }

      // Internal callback endpoint: admin clicked Approve / Deny in Telegram DM
      if (req.method === "POST" && pathname === "/internal/access-request/resolve") {
        authenticateInternalKeyOnly(req);
        const body = await readJsonBody(req);
        const reqId = String(body.id || "").trim();
        const decision = String(body.decision || "").trim();
        const actorOwner = String(body.actorOwner || "").trim();
        if (!adminService.isAdmin(actorOwner)) {
          return sendJson(res, 403, { ok: false, error: "Требуются права администратора" });
        }
        if (decision !== "approve" && decision !== "deny") {
          return sendJson(res, 400, { ok: false, error: "Invalid decision" });
        }
        const accReq = accessRequests.get(reqId);
        if (!accReq) {
          return sendJson(res, 404, { ok: false, error: "Запрос не найден или устарел" });
        }
        if (accReq.status !== "pending") {
          return sendJson(res, 200, {
            ok: true,
            alreadyResolved: true,
            status: accReq.status,
          });
        }
        const actorLabel = await resolveOwnerUsername(actorOwner);
        const scopeLabel = accReq.scope === "admin" ? "Kurisu Admin" : "Amadeus";

        if (decision === "deny") {
          accessRequests.markResolved(accReq.id, { status: "denied", resolvedBy: actorOwner });
          if (botToken && Array.isArray(accReq.adminMessages)) {
            const finalText =
              `❌ <b>Запрос доступа в ${escapeTgHtml(scopeLabel)} отклонён</b>\n` +
              `Пользователь: <code>${escapeTgHtml(accReq.display)}</code>\n` +
              `Решение: ${escapeTgHtml(actorLabel)}`;
            for (const m of accReq.adminMessages) {
              await telegramCall(
                botToken,
                "editMessageText",
                {
                  chat_id: m.chatId,
                  message_id: m.messageId,
                  text: finalText,
                  parse_mode: "HTML",
                  reply_markup: { inline_keyboard: [] },
                },
                fetchImpl
              ).catch(() => {});
            }
          }
          return sendJson(res, 200, { ok: true, status: "denied" });
        }

        // Approve flow: find numeric Telegram ID (re-check SQLite in case user sent /start while waiting)
        let targetId = accReq.telegramId;
        if (!targetId && accReq.username) {
          targetId = lookupTelegramIdByUsername(openclawDir, accReq.username) || "";
        }
        if (!targetId) {
          return sendJson(res, 409, {
            ok: false,
            needsStart: true,
            error: `ID для ${accReq.username || accReq.rawTarget} пока не найден — пользователь ещё не писал /start боту @KurisuMakise17Bot. Как только напишет, нажми «Одобрить» ещё раз или добавь его ID вручную в Kurisu Admin.`,
          });
        }

        await adminService.addOrUpdateUser(actorOwner, {
          id: targetId,
          username: accReq.username || "",
          allowed: true,
          ...(accReq.scope === "admin" ? { admin: true } : {}),
        });
        accessRequests.markResolved(accReq.id, {
          status: "approved",
          resolvedBy: actorOwner,
          telegramId: targetId,
        });

        if (botToken) {
          const finalDisplay = accReq.username ? `${accReq.username} (ID: ${targetId})` : `ID: ${targetId}`;
          const finalText =
            `✅ <b>Доступ в ${escapeTgHtml(scopeLabel)} одобрен</b>\n` +
            `Пользователь: <code>${escapeTgHtml(finalDisplay)}</code>\n` +
            `Одобрил: ${escapeTgHtml(actorLabel)}`;
          for (const m of accReq.adminMessages || []) {
            await telegramCall(
              botToken,
              "editMessageText",
              {
                chat_id: m.chatId,
                message_id: m.messageId,
                text: finalText,
                parse_mode: "HTML",
                reply_markup: { inline_keyboard: [] },
              },
              fetchImpl
            ).catch(() => {});
          }
          const userMsg =
            accReq.scope === "admin"
              ? "✅ Права администратора Kurisu Admin одобрены! Вернись на сайт и запроси код для входа."
              : "✅ Доступ в Amadeus одобрен! Вернись в приложение и запроси код для входа.";
          await telegramSend(botToken, { chat_id: targetId, text: userMsg }, fetchImpl).catch(() => {});
        }
        return sendJson(res, 200, { ok: true, status: "approved", owner: targetId });
      }

      // Admin login via personal admin token/password
      if (req.method === "POST" && pathname === "/admin/auth/login-token") {
        authenticateInternalKeyOnly(req);
        const body = await readJsonBody(req);
        const verifiedOwner = adminService.verifyAdminToken(body.token);
        return sendJson(res, 200, { ok: true, owner: verifiedOwner });
      }

      // Admin login via one-time Telegram code (internal key checked; admin verified inside adminService)
      if (req.method === "POST" && pathname === "/admin/auth/request-code") {
        authenticateInternalKeyOnly(req);
        const body = await readJsonBody(req);
        const info = await adminService.resolveTargetIdentity(body.target);
        if (info.parsed.kind === "invalid") {
          return sendJson(res, 400, { ok: false, error: info.parsed.error });
        }
        if (!info.allowed) {
          return sendJson(res, 404, {
            ok: false,
            code: "NOT_FOUND",
            canRequestAccess: true,
            target: info.display,
            error: `Логин ${info.display} не найден в базе`,
          });
        }
        if (!info.admin) {
          return sendJson(res, 403, {
            ok: false,
            code: "NOT_ADMIN",
            canRequestAccess: true,
            target: info.display,
            error: `У ${info.display} нет прав администратора Kurisu`,
          });
        }
        const { owner: targetOwner, code } = adminService.createLoginChallengeForOwner(info.id);
        if (botToken) {
          const sent = await telegramSend(
            botToken,
            {
              chat_id: targetOwner,
              text: `🔐 <b>Код входа в Kurisu Admin:</b> <code>${code}</code>`,
              parse_mode: "HTML",
            },
            fetchImpl
          ).catch(() => null);
          if (!sent) {
            return sendJson(res, 502, {
              ok: false,
              error: "Бот не смог написать тебе в ЛС. Открой @KurisuMakise17Bot в Telegram, нажми /start и попробуй снова.",
            });
          }
        }
        return sendJson(res, 200, { ok: true, owner: targetOwner, display: info.username || info.display });
      }

      if (req.method === "POST" && pathname === "/admin/auth/verify-code") {
        authenticateInternalKeyOnly(req);
        const body = await readJsonBody(req);
        const info = await adminService.resolveTargetIdentity(body.target);
        const verifiedOwner = info.id
          ? adminService.verifyLoginChallengeForOwner(info.id, body.code)
          : adminService.verifyLoginChallenge(body.target, body.code);
        return sendJson(res, 200, { ok: true, owner: verifiedOwner });
      }

      // Admin protected API routes (/admin/api/*)
      if (pathname.startsWith("/admin/api/")) {
        const owner = authenticateApi(req);
        if (!adminService.isAdmin(owner)) {
          return sendJson(res, 403, { error: "Требуются права администратора" });
        }
        if (req.method === "GET" && pathname === "/admin/api/check") {
          const username = await resolveOwnerUsername(owner);
          return sendJson(res, 200, { ok: true, owner, username, admin: true });
        }
        if (req.method === "GET" && pathname === "/admin/api/users") {
          const [data, username] = await Promise.all([adminService.listUsers(), resolveOwnerUsername(owner)]);
          return sendJson(res, 200, { me: { owner, username }, ...data });
        }
        if (req.method === "POST" && pathname === "/admin/api/users/upsert") {
          const body = await readJsonBody(req);
          const data = await adminService.addOrUpdateUser(owner, body);
          return sendJson(res, 200, { ok: true, ...data });
        }
        if (req.method === "POST" && pathname === "/admin/api/users/remove") {
          const body = await readJsonBody(req);
          const data = await adminService.removeUser(owner, body.id);
          return sendJson(res, 200, { ok: true, ...data });
        }
        if (req.method === "POST" && pathname === "/admin/api/tokens/issue") {
          const body = await readJsonBody(req);
          const issued = adminService.issueAdminToken(body.id || owner);
          return sendJson(res, 200, { ok: true, ...issued });
        }
        return sendJson(res, 404, { error: "Unknown admin route" });
      }

      if (!pathname.startsWith("/app/api/")) {
        return sendJson(res, 404, { error: "Not found" });
      }

      const owner = authenticateApi(req);
      const agentId = resolveAgentForOwner(owner, openclawConfig);

      // GET /app/api/me
      if (req.method === "GET" && pathname === "/app/api/me") {
        let folder = null;
        let pairedDevices = [];
        let activeDevices = [];
        const [d, b, username] = await Promise.all([
          pilot({ action: "devices", user: owner }, 2500).catch(() => null),
          pilot({ action: "bindings", user: owner }, 2500).catch(() => null),
          resolveOwnerUsername(owner),
        ]);
        if (Array.isArray(d?.devices)) {
          activeDevices = d.devices.map((x) => ({
            id: String(x.id || ""),
            shortId: String(x.id || "").slice(0, 8),
            label: String(x.label || "").trim() || "ПК",
            folderName: x.shares?.[0]?.name || "",
          }));
        }
        const active = d?.devices?.[0];
        if (active) {
          folder = {
            connected: true,
            name: active.shares?.[0]?.name || "project",
            deviceShortId: String(active.id || "").slice(0, 8),
            deviceLabel: String(active.label || "").trim(),
          };
        }
        if (Array.isArray(b?.bindings)) {
          pairedDevices = b.bindings.map((x) => ({
            id: String(x.id || ""),
            label: String(x.label || "").trim() || "ПК",
          }));
        }
        return sendJson(res, 200, {
          owner,
          username,
          agentId,
          role: agentId === "admin" ? "admin" : "user",
          agyEnabled: adminService.hasAgyAccess(owner),
          agyInstalled: agyBackend.isInstalled(),
          folder: folder || { connected: false },
          activeDevices,
          pairedDevices,
          thinkingDefault: openclawConfig?.agents?.defaults?.thinkingDefault || "medium",
        });
      }

      // GET /app/api/limits (Codex quota + AGY quota + personal usage summary)
      if (req.method === "GET" && pathname === "/app/api/limits") {
        const refresh = urlObj.searchParams.get("refresh") === "1";
        const agyEnabled = adminService.hasAgyAccess(owner);
        const [codexRaw, agyRes, storageUsage] = await Promise.all([
          gateway.request("usage.status", {}, 10_000).catch((err) => ({ _error: err?.message || "Недоступно" })),
          agyEnabled
            ? agyBackend.getUsage({ force: refresh })
            : Promise.resolve({ ok: false, items: [], updatedAt: Date.now() }),
          Promise.resolve()
            .then(() => storageArtifacts.getUsage(owner))
            .catch(() => ({ usedBytes: 0, quotaBytes: 2 * 1024 * 1024 * 1024 })),
        ]);
        const since7d = Date.now() - 7 * 24 * 60 * 60 * 1000;
        const ocUsage = adminService.getOwnerUsage(owner, { sinceMs: since7d });
        const agyStats = agyEnabled
          ? agyBackend.getOwnerStats(owner, { sinceMs: since7d })
          : { sessionsCount: 0, messagesCount: 0, lastActiveAt: 0 };

        let codex = { ok: false, updatedAt: Date.now(), providers: [], error: "" };
        if (codexRaw && !codexRaw._error && Array.isArray(codexRaw.providers)) {
          codex = {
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
        } else {
          codex.error = String(codexRaw?._error || "Не удалось получить лимиты Codex");
        }

        return sendJson(res, 200, {
          updatedAt: Date.now(),
          codex,
          agy: {
            enabled: agyEnabled,
            ok: Boolean(agyRes?.ok),
            updatedAt: Number(agyRes?.updatedAt || Date.now()),
            items: Array.isArray(agyRes?.items) ? agyRes.items : [],
            ...(agyRes?.error ? { error: agyRes.error } : {}),
          },
          personal: {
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
          },
        });
      }

      // GET /app/api/devices/pending (check awaiting PC pairing requests for authenticated owner)
      if (req.method === "GET" && pathname === "/app/api/devices/pending") {
        try {
          const r = await pilot({ action: "pending", user: owner }, 25000);
          return sendJson(res, 200, { requests: Array.isArray(r?.requests) ? r.requests : [] });
        } catch {
          return sendJson(res, 200, { requests: [] });
        }
      }

      // POST /app/api/devices/approve
      if (req.method === "POST" && pathname === "/app/api/devices/approve") {
        const body = await readJsonBody(req);
        const id = String(body.id || "");
        const topic = Number(body.topic ?? 0);
        if (!id || !Number.isSafeInteger(topic) || topic < 0) {
          return sendJson(res, 400, { error: "Invalid pairing request id/topic" });
        }
        const r = await pilot({ action: "approve", user: owner, id, topic });
        if (r?.error) return sendJson(res, 400, { error: r.error });
        return sendJson(res, 200, { ok: true, binding: r?.binding });
      }

      // POST /app/api/devices/deny
      if (req.method === "POST" && pathname === "/app/api/devices/deny") {
        const body = await readJsonBody(req);
        const id = String(body.id || "");
        const topic = Number(body.topic ?? 0);
        if (!id || !Number.isSafeInteger(topic) || topic < 0) {
          return sendJson(res, 400, { error: "Invalid pairing request id/topic" });
        }
        const r = await pilot({ action: "deny", user: owner, id, topic });
        if (r?.error) return sendJson(res, 400, { error: r.error });
        return sendJson(res, 200, { ok: true });
      }

      // GET /app/api/models (list available OpenClaw models + reasoning levels)
      if (req.method === "GET" && pathname === "/app/api/models") {
        const now = Date.now();
        if (!modelsCache.models.length || now - modelsCache.at > 60_000) {
          try {
            const resModels = await gateway.request("models.list", {});
            const raw = Array.isArray(resModels?.models) ? resModels.models : [];
            modelsCache = {
              at: now,
              models: raw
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
                })),
            };
          } catch {}
        }
        let allModels = [...modelsCache.models];
        let agyAuthenticated = false;
        if (adminService.hasAgyAccess(owner)) {
          const agyRes = await agyBackend.listModels().catch(() => ({ models: [], authenticated: false }));
          agyAuthenticated = Boolean(agyRes.authenticated);
          allModels = [...allModels, ...(agyRes.models || [])];
        }
        return sendJson(res, 200, {
          defaultModel: openclawConfig?.agents?.defaults?.model?.primary || "",
          agyAuthenticated,
          models: allModels,
        });
      }

      // GET /app/api/sessions
      if (req.method === "GET" && pathname === "/app/api/sessions") {
        const result = await gateway.request("sessions.list", {
          limit: 250,
          includeLastMessage: true,
        });
        const all = Array.isArray(result?.sessions) ? result.sessions : [];
        const titleHints = resolveTopicTitles(owner);
        const ownedMap = new Map();
        for (const s of all) {
          const k = s.key || s.sessionKey;
          if (isSessionOwnedBy(k, owner, stateStore)) {
            const enriched = { ...s, hasActiveRun: Boolean(s.hasActiveRun) || (activeRuns.get(k)?.size || 0) > 0 };
            ownedMap.set(k, classifySession(enriched, stateStore, titleHints));
          }
        }
        // Include freshly created/forked sessions tracked in stateStore even before first turn
        for (const k of stateStore.listOwnedKeys(owner)) {
          if (!ownedMap.has(k) && !isAgySessionKey(k)) {
            ownedMap.set(k, classifySession({ key: k, agentId, hasActiveRun: (activeRuns.get(k)?.size || 0) > 0 }, stateStore, titleHints));
          }
        }
        // Include AGY sessions owned by this user
        for (const agySess of agyBackend.listSessionsForOwner(owner, stateStore)) {
          ownedMap.set(agySess.key, agySess);
        }
        const owned = [...ownedMap.values()].sort(
          (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.updatedAt || 0) - (a.updatedAt || 0)
        );
        return sendJson(res, 200, { sessions: owned });
      }

      // POST /app/api/sessions/patch (rename, pin/unpin, model, thinkingLevel)
      if (req.method === "POST" && pathname === "/app/api/sessions/patch") {
        const body = await readJsonBody(req);
        const key = String(body.sessionKey || "");
        if (!isSessionOwnedBy(key, owner, stateStore)) {
          return sendJson(res, 403, { error: "Session does not belong to this user" });
        }
        const localPatch = { owner };
        const gwPatch = { key };
        let hasGwPatch = false;

        if (typeof body.title === "string") {
          const cleanTitle = body.title.trim().slice(0, 80);
          if (!cleanTitle) return sendJson(res, 400, { error: "Название чата не может быть пустым" });
          localPatch.title = cleanTitle;
          gwPatch.label = cleanTitle;
          hasGwPatch = true;
        }
        if (typeof body.pinned === "boolean") {
          localPatch.pinned = body.pinned;
          gwPatch.pinned = body.pinned;
          hasGwPatch = true;
        }
        if (typeof body.autoApprove === "boolean") {
          localPatch.autoApprove = body.autoApprove;
        }
        if (typeof body.model === "string" && body.model.trim()) {
          const cleanModel = body.model.trim().slice(0, 120);
          localPatch.model = cleanModel;
          gwPatch.model = cleanModel;
          hasGwPatch = true;
        }
        if (typeof body.thinkingLevel === "string" && VALID_THINKING_LEVELS.has(body.thinkingLevel)) {
          localPatch.thinkingLevel = body.thinkingLevel;
          gwPatch.thinkingLevel = body.thinkingLevel;
          hasGwPatch = true;
        }

        stateStore.upsertSession(key, localPatch);
        if (isAgySessionKey(key)) {
          const updated = agyBackend.patchSession(key, localPatch);
          if (!updated) return sendJson(res, 404, { error: "AGY session not found" });
          return sendJson(res, 200, {
            ok: true,
            session: agyBackend.formatSessionSummary(updated, stateStore),
          });
        }
        if (hasGwPatch) {
          await gateway.request("sessions.patch", gwPatch).catch(() => {});
        }
        if (localPatch.title && botToken) {
          const tgTarget = resolveTelegramTargetFromKey(key);
          if (tgTarget?.threadId) {
            telegramCall(
              botToken,
              "editForumTopic",
              { chat_id: tgTarget.chatId, message_thread_id: tgTarget.threadId, name: localPatch.title },
              fetchImpl
            ).catch(() => {});
          }
        }
        return sendJson(res, 200, {
          ok: true,
          session: classifySession({ key, agentId }, stateStore, resolveTopicTitles(owner)),
        });
      }

      // POST /app/api/sessions/read (mark dialog as read)
      if (req.method === "POST" && pathname === "/app/api/sessions/read") {
        const body = await readJsonBody(req);
        const key = String(body.sessionKey || "");
        if (isSelfChatKeyForOwner(key, owner)) {
          return sendJson(res, 200, { ok: true, lastReadAt: Date.now() });
        }
        if (!isSessionOwnedBy(key, owner, stateStore)) {
          return sendJson(res, 403, { error: "Session does not belong to this user" });
        }
        const readTs = Date.now();
        stateStore.upsertSession(key, { owner, lastReadAt: readTs });
        if (isAgySessionKey(key)) agyBackend.patchSession(key, { lastReadAt: readTs });
        return sendJson(res, 200, { ok: true });
      }

      // POST /app/api/sessions/delete (delete dialog from OpenClaw/AGY & local state)
      if (req.method === "POST" && pathname === "/app/api/sessions/delete") {
        const body = await readJsonBody(req);
        const key = String(body.sessionKey || "");
        if (!isSessionOwnedBy(key, owner, stateStore)) {
          return sendJson(res, 403, { error: "Session does not belong to this user" });
        }
        activeRuns.delete(key);
        if (isAgySessionKey(key)) {
          agyBackend.deleteSession(key);
        } else {
          await gateway.request("sessions.delete", { key }).catch(() => {});
        }
        stateStore.deleteSession(key);
        return sendJson(res, 200, { ok: true });
      }

      // POST /app/api/sessions (create new dialog — OpenClaw/Telegram OR AGY engine)
      if (req.method === "POST" && pathname === "/app/api/sessions") {
        const body = await readJsonBody(req);
        const engine = body.engine === "agy" ? "agy" : "openclaw";
        const title =
          typeof body.title === "string" && body.title.trim()
            ? body.title.trim().slice(0, 80)
            : engine === "agy"
              ? "Новый диалог AGY"
              : "Новый диалог";
        if (engine === "agy") {
          if (!adminService.hasAgyAccess(owner)) {
            return sendJson(res, 403, { error: "Доступ к AGY не включён для этого аккаунта" });
          }
          const created = agyBackend.createSession(owner, {
            title,
            model: typeof body.model === "string" ? body.model : "",
            thinkingLevel: typeof body.thinkingLevel === "string" ? body.thinkingLevel : "high",
          });
          stateStore.upsertSession(created.key, {
            owner,
            title: created.title,
            model: created.model,
            thinkingLevel: created.thinkingLevel,
            autoApprove: true,
            workspace: { mode: "none" },
          });
          return sendJson(res, 200, {
            telegramCreated: false,
            session: agyBackend.formatSessionSummary(created, stateStore),
          });
        }
        const wantTelegram = body.telegram !== false && Boolean(botToken);
        let key = "";
        let telegramCreated = false;
        if (wantTelegram) {
          const topic = await telegramCall(
            botToken,
            "createForumTopic",
            { chat_id: owner, name: title },
            fetchImpl
          ).catch(() => null);
          const tid = topic?.message_thread_id;
          if (Number.isSafeInteger(Number(tid)) && Number(tid) > 0) {
            key = `agent:${agentId}:telegram:direct:${owner}:thread:${owner}:${Number(tid)}`;
            telegramCreated = true;
          }
        }
        if (!key) {
          key = mintProjectSessionKey(agentId, owner);
        }
        stateStore.upsertSession(key, {
          owner,
          title,
          workspace: { mode: "none" },
        });
        await gateway.request("sessions.patch", { key, label: title }).catch(() => {});
        return sendJson(res, 200, {
          telegramCreated,
          session: classifySession({ key, agentId, updatedAt: Date.now(), createdAt: Date.now() }, stateStore),
        });
      }

      // POST /app/api/sessions/fork (native OpenClaw sessions.fork from a specific entryId)
      if (req.method === "POST" && pathname === "/app/api/sessions/fork") {
        const body = await readJsonBody(req);
        const sourceKey = String(body.sessionKey || "");
        const entryId = String(body.entryId || "").trim();
        if (!isSessionOwnedBy(sourceKey, owner, stateStore)) {
          return sendJson(res, 403, { error: "Source session does not belong to this user" });
        }
        if (!entryId) {
          return sendJson(res, 400, { error: "entryId is required to fork" });
        }
        const srcMeta = stateStore.getSession(sourceKey);
        const forkRes = await gateway.request("sessions.fork", {
          sessionKey: sourceKey,
          entryId,
        });
        const newKey = forkRes?.sessionKey;
        if (!newKey) {
          return sendJson(res, 502, { error: "Gateway fork did not return a sessionKey" });
        }
        const title =
          typeof body.title === "string" && body.title.trim()
            ? body.title.trim().slice(0, 80)
            : `Форк: ${srcMeta?.title || "диалог"}`;
        stateStore.upsertSession(newKey, {
          owner,
          title,
          forkedFrom: sourceKey,
          workspace: srcMeta?.workspace || { mode: "none" },
        });
        await gateway.request("sessions.patch", { key: newKey, label: title }).catch(() => {});
        return sendJson(res, 200, {
          session: classifySession({ key: newKey, agentId, updatedAt: Date.now(), createdAt: Date.now() }, stateStore),
          editorText: forkRes?.editorText || "",
        });
      }

      // POST /app/api/sessions/rewind ("скачок в прошлое" — rewind in-place inside the same chat)
      if (req.method === "POST" && pathname === "/app/api/sessions/rewind") {
        const body = await readJsonBody(req);
        const key = String(body.sessionKey || "");
        const entryId = String(body.entryId || "").trim();
        if (!isSessionOwnedBy(key, owner, stateStore)) {
          return sendJson(res, 403, { error: "Session does not belong to this user" });
        }
        if (!entryId) {
          return sendJson(res, 400, { error: "entryId is required to rewind" });
        }
        const rwRes = await gateway.request("sessions.rewind", {
          sessionKey: key,
          entryId,
        });
        return sendJson(res, 200, {
          ok: true,
          sessionKey: key,
          editorText: rwRes?.editorText || "",
        });
      }

      // POST /app/api/sessions/workspace (bind none / pc / vm folder to a specific chat)
      if (req.method === "POST" && pathname === "/app/api/sessions/workspace") {
        const body = await readJsonBody(req);
        const key = String(body.sessionKey || "");
        if (!isSessionOwnedBy(key, owner, stateStore)) {
          return sendJson(res, 403, { error: "Session does not belong to this user" });
        }
        const mode = body.mode;
        let workspace = { mode: "none" };
        if (mode === "pc") {
          const localPath = typeof body.localPath === "string" ? body.localPath.trim() : "";
          const name = typeof body.name === "string" ? body.name.trim() : path.basename(localPath || "project");
          if (!localPath) return sendJson(res, 400, { error: "localPath is required for mode=pc" });
          workspace = { mode: "pc", localPath, name };
        } else if (mode === "vm") {
          const rootId = typeof body.rootId === "string" ? body.rootId : "";
          const relPath = typeof body.relPath === "string" ? body.relPath : ".";
          const resolved = await resolveVmPath(owner, rootId, relPath, vmOpts);
          workspace = {
            mode: "vm",
            rootId: resolved.root.id,
            relPath: resolved.relPath,
            absPath: resolved.absPath,
            name: resolved.relPath === "." ? resolved.root.label : path.basename(resolved.absPath),
          };
        } else if (mode !== "none") {
          return sendJson(res, 400, { error: "Invalid workspace mode" });
        }
        const saved = stateStore.upsertSession(key, { owner, workspace });
        if (isAgySessionKey(key)) agyBackend.patchSession(key, { workspace });
        return sendJson(res, 200, { ok: true, workspace: saved.workspace });
      }

      // GET /app/api/vm/dirs?root=...&path=...
      if (req.method === "GET" && pathname === "/app/api/vm/dirs") {
        const rootId = urlObj.searchParams.get("root") || "";
        const relPath = urlObj.searchParams.get("path") || ".";
        const data = await listVmDirectories(owner, rootId, relPath, vmOpts);
        return sendJson(res, 200, data);
      }

      // POST /app/api/vm/mkdir
      if (req.method === "POST" && pathname === "/app/api/vm/mkdir") {
        const body = await readJsonBody(req);
        const created = await createVmDirectory(owner, body.rootId || "", body.parentRel || ".", body.name, vmOpts);
        return sendJson(res, 200, { ok: true, created });
      }

      // GET /app/api/artifacts
      if (req.method === "GET" && pathname === "/app/api/artifacts") {
        if (adminService.hasAgyAccess(owner)) {
          const agyList = agyBackend.listSessionsForOwner(owner, stateStore);
          for (const s of agyList) {
            await syncAgySessionArtifacts(owner, agentId, s.key).catch(() => {});
          }
        }
        const data = await storageArtifacts.listArtifacts(owner, agentId);
        return sendJson(res, 200, data);
      }

      // GET /app/api/artifact-text?path=... (read a text/markdown file safely via mediaStore jail)
      if (req.method === "GET" && pathname === "/app/api/artifact-text") {
        const rawPath = urlObj.searchParams.get("path") || "";
        const reg = mediaStore.registerFile(owner, agentId, rawPath);
        if (!reg) return sendJson(res, 404, { error: "Файл не найден или недоступен" });
        const entry = mediaStore.getForOwner(reg.token, owner);
        if (!entry) return sendJson(res, 404, { error: "Файл недоступен" });
        if (entry.size > 512 * 1024) return sendJson(res, 413, { error: "Файл слишком большой для предпросмотра (> 512 КБ)" });
        const content = await fsp.readFile(entry.realPath, "utf8");
        return sendJson(res, 200, {
          ok: true,
          name: entry.name,
          size: entry.size,
          url: reg.url,
          downloadUrl: reg.downloadUrl,
          content,
        });
      }

      // POST /app/api/artifacts/delete (cloud artifacts only)
      if (req.method === "POST" && pathname === "/app/api/artifacts/delete") {
        const body = await readJsonBody(req);
        const result = await storageArtifacts.deleteCloudArtifact(owner, body.id);
        return sendJson(res, 200, result);
      }

      // GET /app/api/storage/list?path=...
      if (req.method === "GET" && pathname === "/app/api/storage/list") {
        const relPath = urlObj.searchParams.get("path") || ".";
        const data = await storageArtifacts.listStorageDirectory(owner, agentId, relPath);
        return sendJson(res, 200, data);
      }

      // POST /app/api/storage/mkdir
      if (req.method === "POST" && pathname === "/app/api/storage/mkdir") {
        const body = await readJsonBody(req);
        const data = await storageArtifacts.createStorageDir(owner, body.parentRel || ".", body.name);
        return sendJson(res, 200, data);
      }

      // POST /app/api/storage/delete
      if (req.method === "POST" && pathname === "/app/api/storage/delete") {
        const body = await readJsonBody(req);
        const data = await storageArtifacts.deleteStorageEntry(owner, body.relPath);
        return sendJson(res, 200, data);
      }

      // Chunked upload endpoints (supports large files past Cloudflare's 100MB single-request cap)
      if (req.method === "POST" && pathname === "/app/api/storage/upload/init") {
        const body = await readJsonBody(req);
        const data = await storageArtifacts.initUpload(owner, body);
        return sendJson(res, 200, data);
      }

      if (req.method === "POST" && pathname === "/app/api/storage/upload/chunk") {
        const uploadId = urlObj.searchParams.get("uploadId") || "";
        const buf = await readRawBody(req, 10 * 1024 * 1024);
        const data = await storageArtifacts.appendUploadChunk(owner, uploadId, buf);
        return sendJson(res, 200, data);
      }

      if (req.method === "POST" && pathname === "/app/api/storage/upload/finish") {
        const body = await readJsonBody(req);
        const data = await storageArtifacts.finishUpload(owner, agentId, body.uploadId, {
          sessionKey: body.sessionKey || "",
          sessionTitle: body.sessionTitle || "",
          recordArtifact: body.recordArtifact !== false,
        });
        return sendJson(res, 200, data);
      }

      // GET /app/api/media/:token (owner-scoped secure media & file download/preview with Range support for video)
      if (req.method === "GET" && pathname.startsWith("/app/api/media/")) {
        const token = pathname.slice("/app/api/media/".length).replace(/[^a-f0-9]/gi, "");
        const entry = mediaStore.getForOwner(token, owner);
        if (!entry) {
          return sendJson(res, 404, { error: "Файл не найден или недоступен" });
        }
        let stat;
        try {
          stat = await fsp.stat(entry.realPath);
        } catch {
          return sendJson(res, 404, { error: "Файл удалён с диска" });
        }
        const inlineAllowed = entry.kind === "image" || entry.kind === "video" || entry.kind === "audio";
        const forceDownload = urlObj.searchParams.get("download") === "1" || !inlineAllowed;
        const safeAscii = entry.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
        const encodedName = encodeURIComponent(entry.name);
        const disposition = `${forceDownload ? "attachment" : "inline"}; filename="${safeAscii}"; filename*=UTF-8''${encodedName}`;
        const rangeHeader = !forceDownload ? String(req.headers.range || "") : "";
        const mRange = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
        if (mRange && stat.size > 0) {
          let start = mRange[1] ? Number(mRange[1]) : 0;
          let end = mRange[2] ? Number(mRange[2]) : stat.size - 1;
          if (!mRange[1] && mRange[2]) {
            start = Math.max(0, stat.size - Number(mRange[2]));
            end = stat.size - 1;
          }
          if (start >= stat.size || start > end) {
            res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
            res.end();
            return;
          }
          end = Math.min(stat.size - 1, end);
          res.writeHead(206, {
            "Content-Type": entry.mime,
            "Content-Range": `bytes ${start}-${end}/${stat.size}`,
            "Accept-Ranges": "bytes",
            "Content-Length": String(end - start + 1),
            "Content-Disposition": disposition,
            "Cache-Control": "private, max-age=3600",
            "X-Content-Type-Options": "nosniff",
          });
          const stream = fs.createReadStream(entry.realPath, { start, end });
          stream.on("error", () => { try { res.destroy(); } catch {} });
          stream.pipe(res);
          return;
        }
        res.writeHead(200, {
          "Content-Type": entry.mime,
          "Content-Length": String(stat.size),
          "Accept-Ranges": "bytes",
          "Content-Disposition": disposition,
          "Cache-Control": "private, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        });
        const stream = fs.createReadStream(entry.realPath);
        stream.on("error", () => {
          try {
            res.destroy();
          } catch {}
        });
        stream.pipe(res);
        return;
      }

      // GET /app/api/sessions/history?key=...
      if (req.method === "GET" && pathname === "/app/api/sessions/history") {
        const key = urlObj.searchParams.get("key") || "";
        if (isSelfChatKey(key)) {
          if (!isSelfChatKeyForOwner(key, owner)) {
            return sendJson(res, 403, { error: "Session does not belong to this user" });
          }
          const messages = selfChat.getHistory(owner, {
            resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, opts),
          });
          return sendJson(res, 200, {
            sessionKey: key,
            hasActiveRun: false,
            workspace: { mode: "none" },
            messages,
          });
        }
        if (!isSessionOwnedBy(key, owner, stateStore)) {
          return sendJson(res, 403, { error: "Session does not belong to this user" });
        }
        if (isAgySessionKey(key)) {
          const agySess = agyBackend.getSession(key);
          if (!agySess || agySess.owner !== owner) {
            return sendJson(res, 404, { error: "AGY session not found" });
          }
          const sessMeta = stateStore.getSession(key);
          const workspace = sessMeta?.workspace || agySess.workspace || { mode: "none" };
          const messages = agyBackend.getHistory(key, {
            resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, opts),
          });
          storageArtifacts
            .syncFromHistoryMessages(owner, agentId, {
              sessionKey: key,
              sessionTitle: sessMeta?.title || agySess.title || "",
              workspace,
              messages,
            })
            .catch(() => {});
          return sendJson(res, 200, {
            sessionKey: key,
            hasActiveRun: agyBackend.hasActiveRun(key),
            workspace,
            pendingQuestion: agySess.pendingQuestion || null,
            steps: agySess.steps || [],
            messages,
          });
        }
        const limit = Math.min(Math.max(Number(urlObj.searchParams.get("limit") || 600), 1), 1200);
        const hist = await gateway.request("chat.history", { sessionKey: key, limit });
        const managedRecords = mediaStore.readSessionManagedRecords(key);
        const messages = formatHistoryMessages(hist?.messages, {
          resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, opts),
          managedRecords,
        });
        const sessMeta = stateStore.getSession(key);
        const workspace = sessMeta?.workspace || { mode: "none" };
        storageArtifacts
          .syncFromHistoryMessages(owner, agentId, {
            sessionKey: key,
            sessionTitle: sessMeta?.title || "",
            workspace,
            messages,
          })
          .catch(() => {});
        return sendJson(res, 200, {
          sessionKey: key,
          hasActiveRun: (activeRuns.get(key)?.size || 0) > 0,
          workspace,
          messages,
        });
      }

      // POST /app/api/selfchat/delete
      if (req.method === "POST" && pathname === "/app/api/selfchat/delete") {
        const body = await readJsonBody(req);
        const entryId = String(body.entryId || "").trim();
        if (!entryId) return sendJson(res, 400, { error: "entryId is required" });
        const deleted = selfChat.deleteMessage(owner, entryId);
        if (deleted) {
          broadcastToOwner(owner, "selfchat", {
            sessionKey: selfChatKeyForOwner(owner),
            action: "delete",
            entryId,
          });
        }
        return sendJson(res, 200, { ok: true, deleted });
      }

      // POST /app/api/sessions/send
      if (req.method === "POST" && pathname === "/app/api/sessions/send") {
        const body = await readJsonBody(req);
        const key = String(body.sessionKey || "");
        const rawMessage = typeof body.message === "string" ? body.message.trim() : "";
        const attachedFiles = storageArtifacts.resolveUploadedFilesForSend(owner, body.attachments);
        if (isSelfChatKey(key)) {
          if (!isSelfChatKeyForOwner(key, owner)) {
            return sendJson(res, 403, { error: "Session does not belong to this user" });
          }
          if (!rawMessage && !attachedFiles.length) {
            return sendJson(res, 400, { error: "Message cannot be empty" });
          }
          for (const f of attachedFiles) {
            await storageArtifacts.recordCloudArtifact(owner, agentId, {
              absPath: f.absPath,
              name: f.name,
              mime: f.mime,
              size: f.size,
              sessionKey: key,
              sessionTitle: "Самочат",
              origin: "user",
              copyIntoStorage: false,
            });
          }
          const msg = selfChat.appendMessage(owner, {
            text: rawMessage,
            filePaths: attachedFiles,
            resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, opts),
          });
          broadcastToOwner(owner, "selfchat", {
            sessionKey: key,
            action: "append",
            message: msg,
          });
          return sendJson(res, 200, { ok: true, engine: "self", message: msg });
        }
        const thinking = VALID_THINKING_LEVELS.has(body.thinking)
          ? body.thinking
          : undefined;
        const wantMirror = Boolean(body.deliver) && key.includes(":telegram:direct:");
        if (!isSessionOwnedBy(key, owner, stateStore)) {
          return sendJson(res, 403, { error: "Session does not belong to this user" });
        }
        if (!rawMessage && !attachedFiles.length) {
          return sendJson(res, 400, { error: "Message cannot be empty" });
        }

        // Route AGY dialogs directly to local agy CLI backend (NDJSON streaming over Amadeus SSE)
        if (isAgySessionKey(key)) {
          if (!adminService.hasAgyAccess(owner)) {
            return sendJson(res, 403, { error: "Доступ к AGY не включён для этого аккаунта" });
          }
          const sessMeta = stateStore.getSession(key);
          const agySess = agyBackend.getSession(key);
          if (!agySess || agySess.owner !== owner) {
            return sendJson(res, 404, { error: "AGY session not found" });
          }
          const sessTitle = sessMeta?.title || agySess.title || String(body.sessionTitle || "");
          for (const f of attachedFiles) {
            await storageArtifacts.recordCloudArtifact(owner, agentId, {
              absPath: f.absPath,
              name: f.name,
              mime: f.mime,
              size: f.size,
              sessionKey: key,
              sessionTitle: sessTitle,
              origin: "user",
              copyIntoStorage: false,
            });
          }
          const seenTools = new Set();
          const result = agyBackend.sendTurn({
            sessionKey: key,
            owner,
            text: rawMessage,
            attachments: attachedFiles,
            model: sessMeta?.model || agySess.model,
            thinkingLevel: thinking || sessMeta?.thinkingLevel || agySess.thinkingLevel || "high",
            workspace: sessMeta?.workspace || agySess.workspace || { mode: "none" },
            autoApprove: sessMeta?.autoApprove !== undefined ? Boolean(sessMeta.autoApprove) : Boolean(agySess.autoApprove ?? true),
            onDelta: ({ runId, text, tools }) => {
              for (const t of tools || []) {
                if (!seenTools.has(t)) {
                  seenTools.add(t);
                  broadcastToOwner(owner, "tool", { sessionKey: key, runId, data: { name: t, phase: "start" } });
                }
              }
              broadcastToOwner(owner, "chat", {
                sessionKey: key,
                runId,
                state: "delta",
                message: { role: "assistant", content: [{ type: "text", text }] },
              });
            },
            onSteps: ({ runId, steps }) => {
              broadcastToOwner(owner, "steps", { sessionKey: key, runId, steps });
            },
            onQuestion: ({ runId, question }) => {
              broadcastToOwner(owner, "question", { sessionKey: key, runId, question });
            },
            onFinal: ({ runId, text, aborted }) => {
              syncAgySessionArtifacts(owner, agentId, key).catch(() => {});
              broadcastToOwner(owner, "chat", {
                sessionKey: key,
                runId,
                state: aborted ? "aborted" : "final",
                message: { role: "assistant", content: [{ type: "text", text }] },
              });
            },
            onError: ({ runId, error }) => {
              broadcastToOwner(owner, "chat", {
                sessionKey: key,
                runId,
                state: "error",
                errorMessage: error,
              });
            },
          });
          return sendJson(res, 200, { ok: true, runId: result.runId, status: "accepted", engine: "agy" });
        }

        // Prepare OpenClaw native attachments (images <= 6MB, other files <= 20MB) + path hints for large files
        const openclawAttachments = [];
        const largeFileNotes = [];
        const sessMeta = stateStore.getSession(key);
        const sessTitle = sessMeta?.title || String(body.sessionTitle || "");
        for (const f of attachedFiles) {
          await storageArtifacts.recordCloudArtifact(owner, agentId, {
            absPath: f.absPath,
            name: f.name,
            mime: f.mime,
            size: f.size,
            sessionKey: key,
            sessionTitle: sessTitle,
            origin: "user",
            copyIntoStorage: false,
          });
          const canSendInline =
            (f.kind === "image" && f.size <= 6 * 1024 * 1024) ||
            (f.kind !== "image" && f.size <= 20 * 1024 * 1024);
          if (canSendInline) {
            try {
              const buf = await fsp.readFile(f.absPath);
              openclawAttachments.push({
                fileName: f.name,
                mimeType: f.mime,
                content: buf.toString("base64"),
              });
            } catch {
              largeFileNotes.push(`[Прикреплён артефакт: ${f.name} -> ${f.absPath}]`);
            }
          } else {
            const mb = (f.size / (1024 * 1024)).toFixed(1);
            largeFileNotes.push(`[Прикреплён артефакт: ${f.name} (${mb} MB) -> ${f.absPath}]`);
          }
        }

        // Attach concise per-chat workspace context when bound (stripped in UI history display)
        const ws = sessMeta?.workspace;
        const userBody = [rawMessage, ...largeFileNotes].filter(Boolean).join("\n\n") || "Прикреплены файлы.";
        let outgoing = userBody;
        if (ws?.mode === "vm" && ws.absPath) {
          outgoing = `[Amadeus workspace: VM dir ${ws.absPath}]\n\n${userBody}`;
        } else if (ws?.mode === "pc" && ws.name) {
          const pathHint = ws.localPath ? ` (${ws.localPath})` : "";
          outgoing = `[Amadeus workspace: PC folder "${ws.name}"${pathHint} via amadeus_* tools; clickable Explorer/artifact links supported via markdown link to explorer://rel/path or full local path]\n\n${userBody}`;
        }

        // If mirroring to Telegram topic: post clean silent blockquote + any attached files <= 50MB
        let mirrorInfo = null;
        if (wantMirror && botToken) {
          const tgTarget = resolveTelegramTargetFromKey(key);
          if (tgTarget) {
            const bigNames = attachedFiles
              .filter((f) => f.size > 49 * 1024 * 1024)
              .map((f) => `📎 ${f.name} (${(f.size / (1024 * 1024)).toFixed(1)} MB — в Amadeus)`);
            const quoteSrc = [rawMessage, ...bigNames].filter(Boolean).join("\n") || attachedFiles.map((f) => `📎 ${f.name}`).join("\n");
            const quoteText = quoteSrc.length > 3500 ? quoteSrc.slice(0, 3500) + "…" : quoteSrc;
            const echo = await telegramSend(
              botToken,
              {
                chat_id: tgTarget.chatId,
                ...(tgTarget.threadId ? { message_thread_id: tgTarget.threadId } : {}),
                text: `<b>💻 Из Amadeus:</b>\n<blockquote>${escapeTgHtml(quoteText)}</blockquote>`,
                parse_mode: "HTML",
                disable_notification: true,
              },
              fetchImpl
            ).catch(() => null);
            let replyToId = echo?.message_id;
            for (const f of attachedFiles) {
              if (f.size <= 49 * 1024 * 1024) {
                const reg = mediaStore.registerFile(owner, agentId, f.absPath, { filename: f.name, mime: f.mime });
                const entry = reg ? mediaStore.getForOwner(reg.token, owner) : null;
                if (entry) {
                  await telegramSendFile(
                    botToken,
                    { chatId: tgTarget.chatId, threadId: tgTarget.threadId, replyToMessageId: replyToId, entry },
                    fetchImpl
                  ).catch(() => null);
                }
              }
            }
            mirrorInfo = {
              sessionKey: key,
              chatId: tgTarget.chatId,
              threadId: tgTarget.threadId,
              replyToMessageId: replyToId,
              sentAt: Date.now(),
              sentKeys: new Set(),
            };
          }
        }

        const runId = crypto.randomUUID();
        const resp = await gateway.request(
          "chat.send",
          {
            sessionKey: key,
            message: outgoing,
            ...(openclawAttachments.length ? { attachments: openclawAttachments } : {}),
            ...(thinking ? { thinking } : {}),
            deliver: false, // We deliver mirrored final reply ourselves via reply_to_message_id on the quote
            idempotencyKey: runId,
          },
          60000
        );
        const finalRunId = resp?.runId || runId;
        let runSet = activeRuns.get(key);
        if (!runSet) {
          runSet = new Set();
          activeRuns.set(key, runSet);
        }
        runSet.add(finalRunId);
        setTimeout(() => {
          activeRuns.get(key)?.delete(finalRunId);
          if (activeRuns.get(key)?.size === 0) activeRuns.delete(key);
        }, 15 * 60 * 1000).unref?.();
        if (mirrorInfo) {
          pendingMirrors.set(finalRunId, mirrorInfo);
          setTimeout(() => pendingMirrors.delete(finalRunId), 15 * 60 * 1000).unref?.();
        }
        return sendJson(res, 200, { ok: true, runId: finalRunId, status: resp?.status, mirrored: Boolean(mirrorInfo) });
      }

      // POST /app/api/sessions/abort
      if (req.method === "POST" && pathname === "/app/api/sessions/abort") {
        const body = await readJsonBody(req);
        const key = String(body.sessionKey || "");
        if (!isSessionOwnedBy(key, owner, stateStore)) {
          return sendJson(res, 403, { error: "Session does not belong to this user" });
        }
        if (isAgySessionKey(key)) {
          agyBackend.abortTurn(key);
          return sendJson(res, 200, { ok: true });
        }
        if (body.runId) {
          pendingMirrors.delete(String(body.runId));
          activeRuns.get(key)?.delete(String(body.runId));
          if (activeRuns.get(key)?.size === 0) activeRuns.delete(key);
        } else {
          activeRuns.delete(key);
        }
        await gateway.request("chat.abort", {
          sessionKey: key,
          ...(body.runId ? { runId: String(body.runId) } : {}),
        });
        return sendJson(res, 200, { ok: true });
      }

      // GET /app/api/events (SSE stream scoped strictly to owner)
      if (req.method === "GET" && pathname === "/app/api/events") {
        req.setTimeout(0);
        res.setTimeout(0);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ owner, ts: Date.now() })}\n\n`);
        let set = sseClients.get(owner);
        if (!set) {
          set = new Set();
          sseClients.set(owner, set);
        }
        set.add(res);
        const keepalive = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {
            clearInterval(keepalive);
          }
        }, 20000);
        req.on("close", () => {
          clearInterval(keepalive);
          set.delete(res);
          if (set.size === 0) sseClients.delete(owner);
        });
        return;
      }

      return sendJson(res, 404, { error: "Unknown API route" });
    } catch (err) {
      const status = err?.status || 500;
      sendJson(res, status, { error: status < 500 ? err.message : `Server error: ${err.message}` });
    }
  });

  server.on("close", () => {
    try {
      agyBackend.shutdown?.();
    } catch {}
  });
  return { server, handleGatewayEvent };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const openclawConfig = JSON.parse(fs.readFileSync(OPENCLAW_CONFIG_PATH, "utf8"));
  const gatewayToken = openclawConfig?.gateway?.auth?.token;
  if (!gatewayToken) throw new Error("Missing gateway.auth.token in openclaw.json");
  const internalKey = fs.readFileSync(INTERNAL_KEY_PATH, "utf8").trim();
  if (internalKey.length < 32) throw new Error("chat-api.key must be at least 32 characters");

  const stateStore = new StateStore(STATE_PATH);
  let handlerRef = null;
  const gateway = new GatewayClient({
    url: `ws://127.0.0.1:${openclawConfig?.gateway?.port || 18789}`,
    token: gatewayToken,
    onEvent: (evt) => handlerRef?.(evt),
  });
  const { server, handleGatewayEvent } = createChatApiServer({
    gateway,
    openclawConfig,
    openclawConfigPath: OPENCLAW_CONFIG_PATH,
    adminMetaPath: path.join(path.dirname(STATE_PATH), "admin-users.json"),
    adminTokensPath: path.join(path.dirname(STATE_PATH), "admin-tokens.json"),
    loginCodesPath: path.join(path.dirname(STATE_PATH), "login-codes.json"),
    accessRequestsPath: path.join(path.dirname(STATE_PATH), "access-requests.json"),
    agySessionsPath: path.join(path.dirname(STATE_PATH), "agy-sessions.json"),
    selfChatPath: path.join(path.dirname(STATE_PATH), "self-chat.json"),
    artifactsPath: path.join(path.dirname(STATE_PATH), "artifacts.json"),
    internalKey,
    stateStore,
  });
  handlerRef = handleGatewayEvent;
  gateway.start();

  server.listen(PORT, HOST, () => {
    console.log(`[amadeus-chat-api] listening on http://${HOST}:${PORT}`);
  });
}
