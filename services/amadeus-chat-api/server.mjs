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
import { createAdminService } from "./admin-service.mjs";
import { createAgyBackend } from "./agy-backend.mjs";
import { createDialogSearchService } from "./dialog-search.mjs";
import { GatewayClient } from "./gateway-client.mjs";
import { createLoginCodeStore } from "./login-codes.mjs";
import { createMediaStore, stripMediaDirectives } from "./media-store.mjs";
import { createPcWorkspaceProxy } from "./pc-workspace-proxy.mjs";
import { createProjectsStore } from "./projects.mjs";
import { handleAdminRoutes } from "./routes/admin.mjs";
import { handleAuthAndInternalRoutes } from "./routes/auth.mjs";
import { createPilotSnapshotCache, handleDeviceAndMetaRoutes } from "./routes/devices.mjs";
import { digest, extractEventText, pilotCall, sendJson, telegramSend, telegramSendFile } from "./routes/helpers.mjs";
import { handleInternalToolsRoutes } from "./routes/internal-tools.mjs";
import { handleProjectRoutes } from "./routes/projects.mjs";
import { handleSessionRoutes } from "./routes/sessions.mjs";
import { handleStorageAndMediaRoutes } from "./routes/storage.mjs";
import { handleInternalSubagentRoutes, handleSubagentRoutes } from "./routes/subagents.mjs";
import { createSelfChatStore } from "./self-chat.mjs";
import { StateStore } from "./state-store.mjs";
import { createStorageArtifactsService } from "./storage-artifacts.mjs";
import { createSubagentManager } from "./subagents.mjs";
import { recordMirroredMessage } from "./telegram-sync.mjs";
import { createTopicTitleResolver, readTelegramUsernameFromDb } from "./topic-titles.mjs";
import { isValidOwner, resolveAgentForOwner } from "./user-scope.mjs";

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

function injectAssetCacheBust(html, tag) {
  return String(html)
    .replace(/((?:href|src)=["']\/app\/(?:framemono\/style\.css|styles\.css|kas1\.js|midi\.js|app\.js))(["'])/g, `$1?v=${tag}$2`)
    .replace(/import\(base \+ '\/admin\.js'\)/g, `import(base + '/admin.js?v=${tag}')`);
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
  subagentsPath = null,
  projectsPath = null,
  agyBrainDir = undefined,
  agyOpts = {},
  artifactsPath = null,
  loginCodeTtlMs = undefined,
  pilotCacheTtlMs = 3000,
  clock = Date.now,
  internalKey,
  pilot = pilotCall,
  stateStore = new StateStore(null),
  vmOpts = {},
  mediaOpts = {},
  fetchImpl = globalThis.fetch,
  resolveTopicTitles = createTopicTitleResolver(),
  distRoot = "/opt/kurisu-connect/dist",
}) {
  const expectedKeyDigest = digest(internalKey);
  const botToken = openclawConfig?.channels?.telegram?.accounts?.default?.botToken || "";
  const mediaStore = createMediaStore({ openclawDir, ...vmOpts, ...mediaOpts });
  const assetVersion = Date.now().toString(36);

  /** @type {Map<string, Set<http.ServerResponse>>} */
  const sseClients = new Map();
  /** @type {Map<string, {chatId: string, threadId?: number, replyToMessageId?: number}>} */
  const pendingMirrors = new Map();
  /** @type {Map<string, Set<string>>} sessionKey -> active runIds */
  const activeRuns = new Map();
  const modelsCacheRef = { at: 0, models: [] };
  const usernameCache = new Map();
  const codeCooldown = new Map();
  const pilotCache = createPilotSnapshotCache({ pilot, clock, ttlMs: pilotCacheTtlMs });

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
  const projectsStore = createProjectsStore({ filePath: projectsPath });
  let subagentManagerRef = null;
  let serverRef = null;

  let agyBackendRef = null;
  const pcWorkspaceProxy = createPcWorkspaceProxy({
    pilot,
    ...(agyOpts?.mountsRoot ? { mountsRoot: agyOpts.mountsRoot } : {}),
    isSessionReadOnly: (sessionKey) => {
      if (!sessionKey) return false;
      const meta = stateStore.getSession(sessionKey);
      if (meta && typeof meta.readOnly === "boolean") return meta.readOnly;
      const agyS = agyBackendRef?.getSession?.(sessionKey);
      return Boolean(agyS?.readOnly);
    },
  });

  const getPcBridgeUrl = () => {
    const addr = serverRef?.address?.();
    if (addr && typeof addr === "object" && addr.port) {
      return `http://127.0.0.1:${addr.port}/internal/pc-tools`;
    }
    return `http://${HOST}:${PORT}/internal/pc-tools`;
  };

  const agyBackend = createAgyBackend({
    ...(vmOpts.userBase ? { userBase: vmOpts.userBase } : {}),
    sessionsPath: agySessionsPath,
    pilotCall: pilot,
    pcProxy: pcWorkspaceProxy,
    getPcBridgeUrl,
    onBackgroundEvent: (ev) => {
      if (!ev || !ev.owner || !ev.sessionKey) return;
      if (ev.kind === "native_subagent") {
        subagentManagerRef?.recordNativeAgySubagent(ev);
        return;
      }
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
      } else if (ev.kind === "status") {
        broadcastToOwner(ev.owner, "status", { sessionKey: ev.sessionKey, runId: ev.runId, text: ev.text || "" });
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
  agyBackendRef = agyBackend;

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

  const subagentManager = createSubagentManager({
    filePath: subagentsPath,
    ...(agyBrainDir ? { brainDir: agyBrainDir } : {}),
    gateway,
    agyBackend,
    stateStore,
    adminService,
    mediaStore,
    storageArtifacts,
    broadcastToOwner,
    syncAgySessionArtifacts,
  });
  subagentManagerRef = subagentManager;

  const dialogSearch = createDialogSearchService({
    gateway,
    stateStore,
    agyBackend,
    selfChat,
    projectsStore,
    resolveTopicTitles,
  });

  function authenticateInternalKeyOnly(req) {
    const key = String(req.headers["x-amadeus-internal-key"] || "");
    if (!key || !crypto.timingSafeEqual(digest(key), expectedKeyDigest)) {
      throw Object.assign(new Error("Unauthorized internal caller"), { status: 403 });
    }
  }

  function authenticateApi(req) {
    authenticateInternalKeyOnly(req);
    const owner = String(req.headers["x-amadeus-owner"] || "");
    if (!isValidOwner(owner)) {
      throw Object.assign(new Error("Missing or invalid X-Amadeus-Owner"), { status: 401 });
    }
    return owner;
  }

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
    const sentIds = [];
    const sentFiles = [];
    let didSendText = false;
    if (cleanText && !mirror.sentKeys.has(dedupKey)) {
      mirror.sentKeys.add(dedupKey);
      didSendText = true;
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
        if (sent?.message_id) {
          sentIds.push(Number(sent.message_id));
          mirror.replyToMessageId = undefined;
        }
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
        if (sent?.message_id) {
          sentIds.push(Number(sent.message_id));
          mirror.replyToMessageId = undefined;
        }
        sentFiles.push({ name: entry.name || "", token: entry.token || "" });
      }
    }
    if (mirror.sessionKey && (didSendText || sentFiles.length)) {
      recordMirroredMessage(stateStore, mirror.sessionKey, owner, {
        role: "assistant",
        text: didSendText ? cleanText : "",
        files: sentFiles,
        tgMsgIds: sentIds,
        chatId: mirror.chatId,
        threadId: mirror.threadId,
      });
    }
  }

  async function mirrorFinalReply(runId, message, owner, agentId) {
    const mirror = pendingMirrors.get(runId);
    if (!mirror || !botToken) return;
    if (!mirror.sentKeys) mirror.sentKeys = new Set();

    const rawText = extractEventText(message);
    const { cleanText, paths: mediaPaths } = stripMediaDirectives(rawText);
    await mirrorOneAssistantPayload(mirror, cleanText, mediaPaths, owner, agentId);

    clearTimeout(mirror.cleanupTimer);
    mirror.cleanupTimer = setTimeout(() => pendingMirrors.delete(runId), 90_000);
    mirror.cleanupTimer.unref?.();

    if (mirror.sessionKey && !mirror.reconciling) {
      mirror.reconciling = true;
      setTimeout(async () => {
        try {
          const hist = await gateway.request("chat.history", { sessionKey: mirror.sessionKey, limit: 40 });
          const raw = Array.isArray(hist?.messages) ? hist.messages : [];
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
    if (subagentManager.handleGatewayEvent(evt)) return;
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
          set.startedAt = Date.now();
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
    } else if (evt.event === "agent") {
      if (p.stream === "tool") {
        broadcastToOwner(owner, "tool", {
          sessionKey: sk,
          runId: p.runId,
          data: p.data,
        });
        const d = p.data || {};
        const args = d.args || d.input || d.params || {};
        const tName = String(d.name || d.tool || "").trim();
        let statusText =
          (typeof d.summary === "string" && d.summary.trim()) ||
          (typeof d.title === "string" && d.title.trim()) ||
          (typeof d.label === "string" && d.label.trim()) ||
          (typeof d.toolSummary === "string" && d.toolSummary.trim()) ||
          "";
        if (!statusText && tName) {
          const low = tName.toLowerCase();
          if ((low === "read" || low === "amadeus_read" || low === "read_file") && (args.path || args.file_path)) {
            statusText = `чтение: ${path.basename(String(args.path || args.file_path))}`;
          } else if ((low === "write" || low === "edit" || low === "amadeus_write") && (args.path || args.file_path)) {
            statusText = `правка: ${path.basename(String(args.path || args.file_path))}`;
          } else if ((low === "exec" || low === "bash" || low === "amadeus_exec") && (args.command || args.cmd)) {
            statusText = `команда: ${String(args.command || args.cmd).split(/\r?\n/)[0].trim().slice(0, 56)}`;
          } else if ((low.includes("search") || low === "grep" || low === "web_search") && (args.query || args.pattern)) {
            statusText = `поиск: ${String(args.query || args.pattern).trim().slice(0, 56)}`;
          } else if (low === "amadeus_subagent") {
            statusText = `субагент: ${String(args.role || args.preset || "задача").slice(0, 48)}`;
          } else if (d.phase !== "end" && d.phase !== "result") {
            statusText = `выполняет: ${tName}`;
          }
        }
        if (statusText) {
          broadcastToOwner(owner, "status", {
            sessionKey: sk,
            runId: p.runId,
            text: statusText.slice(0, 80),
          });
        }
      } else if (p.stream === "thinking" || p.stream === "reasoning") {
        const d = p.data || {};
        const rawT = typeof d.text === "string" ? d.text : typeof d.delta === "string" ? d.delta : "";
        const boldM = rawT.match(/\*\*([^*\n]{3,64})\*\*/);
        const statusText = boldM ? boldM[1].trim() : "размышляет…";
        broadcastToOwner(owner, "status", {
          sessionKey: sk,
          runId: p.runId,
          text: statusText,
        });
      } else if (p.stream === "lifecycle" && p.data?.phase === "start") {
        broadcastToOwner(owner, "status", {
          sessionKey: sk,
          runId: p.runId,
          text: "думает…",
        });
      }
    }
  }

  const NO_STORE = "no-store, no-cache, must-revalidate";
  const staticFiles = {
    "/app": { file: "index.html", type: "text/html; charset=utf-8", cache: NO_STORE, html: true },
    "/app/": { file: "index.html", type: "text/html; charset=utf-8", cache: NO_STORE, html: true },
    "/app/styles.css": { file: "styles.css", type: "text/css; charset=utf-8", cache: NO_STORE },
    "/app/manifest.json": { file: "manifest.json", type: "application/manifest+json; charset=utf-8", cache: NO_STORE },
    "/app/sw.js": { file: "sw.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app/assets/apple-touch-icon.png": { file: "assets/apple-touch-icon.png", type: "image/png", cache: "public, max-age=86400" },
    "/app/assets/icon-192.png": { file: "assets/icon-192.png", type: "image/png", cache: "public, max-age=86400" },
    "/app/assets/icon-512.png": { file: "assets/icon-512.png", type: "image/png", cache: "public, max-age=86400" },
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
    "/app/framemono-guide.html": { file: "framemono-guide.html", type: "text/html; charset=utf-8", cache: NO_STORE },
    "/admin": { file: "admin.html", type: "text/html; charset=utf-8", cache: NO_STORE, html: true },
    "/admin/": { file: "admin.html", type: "text/html; charset=utf-8", cache: NO_STORE, html: true },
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

      if (req.method === "GET" && /^\/app\/modules\/[A-Za-z0-9._-]+\.js$/.test(pathname)) {
        const modFile = pathname.slice("/app/modules/".length);
        const full = path.join(PUBLIC_DIR, "modules", modFile);
        try {
          const content = await fsp.readFile(full);
          res.writeHead(200, {
            "Content-Type": "application/javascript; charset=utf-8",
            "Cache-Control": NO_STORE,
            "X-Content-Type-Options": "nosniff",
          });
          res.end(content);
        } catch {
          sendJson(res, 404, { error: "Module not found" });
        }
        return;
      }

      if (req.method === "GET" && staticFiles[pathname]) {
        const asset = staticFiles[pathname];
        const full = path.join(PUBLIC_DIR, asset.file);
        try {
          const raw = await fsp.readFile(full, asset.html ? "utf8" : undefined);
          const content = asset.html ? injectAssetCacheBust(raw, assetVersion) : raw;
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

      if (
        await handleAuthAndInternalRoutes({
          req,
          res,
          pathname,
          authenticateInternalKeyOnly,
          openclawConfig,
          openclawDir,
          adminService,
          loginCodes,
          accessRequests,
          codeCooldown,
          clock,
          botToken,
          fetchImpl,
          resolveOwnerUsername,
        })
      ) {
        return;
      }

      if (
        await handleInternalSubagentRoutes({
          req,
          res,
          pathname,
          authenticateInternalKeyOnly,
          openclawConfig,
          stateStore,
          subagentManager,
          resolveOwnerForEventKey,
        })
      ) {
        return;
      }

      if (
        await handleInternalToolsRoutes({
          req,
          res,
          pathname,
          authenticateInternalKeyOnly,
          openclawConfig,
          gateway,
          stateStore,
          adminService,
          agyBackend,
          storageArtifacts,
          mediaStore,
          dialogSearch,
          modelsCacheRef,
          pcWorkspaceProxy,
          botToken,
          fetchImpl,
          activeRuns,
          pendingMirrors,
          syncAgySessionArtifacts,
          resolveOwnerForEventKey,
          broadcastToOwner,
        })
      ) {
        return;
      }

      if (
        await handleAdminRoutes({
          req,
          res,
          pathname,
          authenticateInternalKeyOnly,
          authenticateApi,
          adminService,
          botToken,
          fetchImpl,
          resolveOwnerUsername,
        })
      ) {
        return;
      }

      if (!pathname.startsWith("/app/api/")) {
        return sendJson(res, 404, { error: "Not found" });
      }

      const owner = authenticateApi(req);
      const agentId = resolveAgentForOwner(owner, openclawConfig);

      if (
        await handleDeviceAndMetaRoutes({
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
        })
      ) {
        return;
      }

      if (
        await handleStorageAndMediaRoutes({
          req,
          res,
          pathname,
          urlObj,
          owner,
          agentId,
          vmOpts,
          adminService,
          agyBackend,
          stateStore,
          storageArtifacts,
          mediaStore,
          pcProxy: pcWorkspaceProxy,
          syncAgySessionArtifacts,
          distRoot,
        })
      ) {
        return;
      }

      if (
        await handleSubagentRoutes({
          req,
          res,
          pathname,
          urlObj,
          owner,
          agentId,
          stateStore,
          adminService,
          agyBackend,
          subagentManager,
          agyBrainDir,
        })
      ) {
        return;
      }

      if (
        await handleProjectRoutes({
          req,
          res,
          pathname,
          urlObj,
          owner,
          gateway,
          stateStore,
          agyBackend,
          projectsStore,
          dialogSearch,
          vmOpts,
          activeRuns,
          broadcastToOwner,
        })
      ) {
        return;
      }

      if (
        await handleSessionRoutes({
          req,
          res,
          pathname,
          urlObj,
          owner,
          agentId,
          gateway,
          stateStore,
          adminService,
          agyBackend,
          selfChat,
          storageArtifacts,
          mediaStore,
          vmOpts,
          botToken,
          fetchImpl,
          activeRuns,
          pendingMirrors,
          pilotCache,
          broadcastToOwner,
          resolveTopicTitles,
          syncAgySessionArtifacts,
          subagentManager,
          projectsStore,
          openclawConfig,
        })
      ) {
        return;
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

  serverRef = server;
  let didShutdown = false;
  const shutdown = (reason = "перезапуск сервера") => {
    if (didShutdown) return;
    didShutdown = true;
    try {
      agyBackend.shutdown?.(reason);
    } catch {}
  };
  server.on("close", () => {
    shutdown("перезапуск сервера");
  });
  return { server, handleGatewayEvent, shutdown };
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
  const { server, handleGatewayEvent, shutdown } = createChatApiServer({
    gateway,
    openclawConfig,
    openclawConfigPath: OPENCLAW_CONFIG_PATH,
    adminMetaPath: path.join(path.dirname(STATE_PATH), "admin-users.json"),
    adminTokensPath: path.join(path.dirname(STATE_PATH), "admin-tokens.json"),
    loginCodesPath: path.join(path.dirname(STATE_PATH), "login-codes.json"),
    accessRequestsPath: path.join(path.dirname(STATE_PATH), "access-requests.json"),
    agySessionsPath: path.join(path.dirname(STATE_PATH), "agy-sessions.json"),
    selfChatPath: path.join(path.dirname(STATE_PATH), "self-chat.json"),
    subagentsPath: path.join(path.dirname(STATE_PATH), "subagents.json"),
    projectsPath: path.join(path.dirname(STATE_PATH), "projects.json"),
    artifactsPath: path.join(path.dirname(STATE_PATH), "artifacts.json"),
    internalKey,
    stateStore,
  });
  handlerRef = handleGatewayEvent;
  gateway.start();

  let exiting = false;
  const handleSignal = (sig) => {
    if (exiting) return;
    exiting = true;
    console.log(`[amadeus-chat-api] received ${sig}, flushing active AGY turns and shutting down…`);
    shutdown("перезапуск сервера");
    try {
      server.close(() => process.exit(0));
    } catch {
      process.exit(0);
    }
    setTimeout(() => process.exit(0), 2000).unref?.();
  };
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
  process.on("SIGINT", () => handleSignal("SIGINT"));

  server.listen(PORT, HOST, () => {
    console.log(`[amadeus-chat-api] listening on http://${HOST}:${PORT}`);
  });
}
