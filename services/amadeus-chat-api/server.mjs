import { createNodeRegistry } from "./node-registry.mjs";
import { createNodeLimitHistory } from "./node-limit-history.mjs";
import { createWorkspaceRegistry } from "./workspace-registry.mjs";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Prefer IPv4 so Telegram Bot API calls never stall on unreachable IPv6 routes
dns.setDefaultResultOrder("ipv4first");

import { createAccessRequestStore } from "./access-requests.mjs";
import { createAdminService, extractLegacyAcl } from "./admin-service.mjs";
import { createAgyEngine } from "./agy-engine.mjs";
import { createChatOrchestrator } from "./chat-orchestrator.mjs";
import { createClaudeEngine } from "./claude-engine.mjs";
import { createCodexEngine } from "./codex-engine.mjs";
import { createAmadeusDb } from "./db.mjs";
import { createEventBus } from "./event-bus.mjs";
import { runLegacyArchive } from "./legacy-archive.mjs";
import { createLegacyArchiveReader } from "./legacy-reader.mjs";
import { createLoginCodeStore } from "./login-codes.mjs";
import { createMediaStore, resolveDefaultStateDir } from "./media-store.mjs";
import { createChatSnapshots } from "./chat-snapshots.mjs";
import { createWebArtifacts } from "./web-artifacts.mjs";
import { createMcpAccess } from "./mcp-access.mjs";
import { createMcpAdmin } from "./mcp-admin.mjs";
import { createPcApprovals } from "./pc-approvals.mjs";
import { createPcWorkspaceProxy } from "./pc-workspace-proxy.mjs";
import { createPluginMcps } from "./plugin-mcp.mjs";
import { createClientsRegistry } from "./clients-registry.mjs";
import { createPluginsRegistry } from "./plugins-registry.mjs";
import { createProjectsStore } from "./projects.mjs";
import { createRoutingStore } from "./routing.mjs";
import { createConsoleSessions } from "./routes/console.mjs";
import { ownerFileRequest } from "./routes/owner-files.mjs";
import { handleAdminRoutes } from "./routes/admin.mjs";
import { handleAuthAndInternalRoutes } from "./routes/auth.mjs";
import { numberDevices } from "./public/modules/workspace.js";
import { buildUnifiedDevicesList, createPilotSnapshotCache, handleDeviceAndMetaRoutes } from "./routes/devices.mjs";
import { digest, pilotCall, sendJson } from "./routes/helpers.mjs";
import { handleClientRoutes } from "./routes/clients.mjs";
import { handleInternalToolsRoutes } from "./routes/internal-tools.mjs";
import { handlePluginRoutes } from "./routes/plugins.mjs";
import { handleProjectRoutes } from "./routes/projects.mjs";
import { handleSessionRoutes } from "./routes/sessions.mjs";
import { handleStorageAndMediaRoutes } from "./routes/storage.mjs";
import { DEFAULT_USER_BASE, resolveDefaultUserBase } from "./sandbox.mjs";
import { createSafeRestartController } from "./safe-restart.mjs";
import { createSelfChatStore } from "./self-chat.mjs";
import { createStorageArtifactsService } from "./storage-artifacts.mjs";
import { createTelegramBridge } from "./telegram-bridge.mjs";
import { createTelegramPoller } from "./telegram-poller.mjs";
import { createUserLimitsService } from "./user-limits.mjs";
import { isValidOwner } from "./user-scope.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { hub } from "./hub.mjs";
import { publicOrigin } from "./public-origin.mjs";
const BUNDLED_PUBLIC = path.join(__dirname, "public");

const PORT = Number(process.env.AMADEUS_CHAT_PORT || 24785);
const HOST = process.env.AMADEUS_CHAT_HOST || "127.0.0.1";
const INTERNAL_KEY_PATH =
  process.env.AMADEUS_CHAT_KEY_PATH || path.join(os.homedir(), ".config", "amadeus-chat-api.key");
const STATE_PATH =
  process.env.AMADEUS_CHAT_STATE_PATH ||
  path.join(os.homedir(), ".local", "share", "amadeus-chat-api", "state.json");
const AMADEUS_CONFIG_PATH =
  process.env.AMADEUS_CONFIG_PATH ||
  path.join(path.dirname(STATE_PATH), "amadeus-config.json");
const LEGACY_OPENCLAW_CONFIG_PATH =
  process.env.OPENCLAW_CONFIG_PATH || path.join(os.homedir(), ".openclaw", "openclaw.json");

export function loadOrMigrateAmadeusConfig({
  configPath = AMADEUS_CONFIG_PATH,
  legacyConfigPath = LEGACY_OPENCLAW_CONFIG_PATH,
} = {}) {
  if (configPath && fs.existsSync(configPath)) {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) || {};
    return { config, initialAcl: null, migrated: false };
  }
  if (legacyConfigPath && fs.existsSync(legacyConfigPath)) {
    const legacy = JSON.parse(fs.readFileSync(legacyConfigPath, "utf8")) || {};
    const botToken = String(legacy?.channels?.telegram?.accounts?.default?.botToken || "").trim();
    const config = {
      version: 1,
      telegram: { botToken },
      migratedAt: Date.now(),
    };
    if (configPath) {
      fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
      const tmp = `${configPath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, configPath);
    }
    return { config, initialAcl: extractLegacyAcl(legacy), migrated: true };
  }
  return {
    config: { version: 1, telegram: { botToken: String(process.env.AMADEUS_TELEGRAM_BOT_TOKEN || "").trim() } },
    initialAcl: null,
    migrated: false,
  };
}

function injectAssetCacheBust(html, tag) {
  return String(html)
    .replace(
      /((?:href|src)=["']\/app\/(?:framemono\/style\.css|styles\.css|kas1\.js|midi\.js|app\.js))(["'])/g,
      `$1?v=${tag}$2`
    )
    .replace(/import\(base \+ '\/admin\.js'\)/g, `import(base + '/admin.js?v=${tag}')`);
}

export function createChatApiServer({
  amadeusConfig = null,
  botToken: explicitBotToken = "",
  initialAcl = null,
  openclawConfig = null,
  stateDir = "",
  openclawDir = "",
  dbPath = null,
  legacyArchiveDbPath = null,
  adminMetaPath = null,
  adminTokensPath = null,
  loginCodesPath = null,
  accessRequestsPath = null,
  selfChatPath = null,
  projectsPath = null,
  routingPath = null,
  pluginsDir = null,
  clientsDir = null,
  artifactsPath = null,
  loginCodeTtlMs = undefined,
  pilotCacheTtlMs = 3000,
  clock = Date.now,
  internalKey,
  pilot = pilotCall,
  vmOpts = {},
  mediaOpts = {},
  nodeConfig = null,
  baseOwner = null,
  codexEngine: customCodexEngine = null,
  agyEngine: customAgyEngine = null,
  claudeEngine: customClaudeEngine = null,
  mountsRoot = undefined,
  fetchImpl = globalThis.fetch,
  distRoot = "/opt/kurisu-connect/dist",
  enableTelegramPoller = process.env.AMADEUS_TG_POLLER === "1",
  transcribeAudio = undefined,
  pollerOpts = {},
  onSafeRestart = null,
  onSafeRestartCancel = null,
  safeRestartOpts = {},
}) {
  const expectedKeyDigest = digest(internalKey);
  const botToken = String(
    explicitBotToken ||
      process.env.AMADEUS_TELEGRAM_BOT_TOKEN ||
      amadeusConfig?.telegram?.botToken ||
      openclawConfig?.channels?.telegram?.accounts?.default?.botToken ||
      ""
  ).trim();
  const userBase = vmOpts.userBase || resolveDefaultUserBase();
  const effectiveVmOpts = { ...vmOpts, userBase };
  const effectiveStateDir = stateDir || openclawDir || resolveDefaultStateDir();
  const mediaStore = createMediaStore({ stateDir: effectiveStateDir, ...effectiveVmOpts, ...mediaOpts });
  const assetVersion = Date.now().toString(36);

  const effectiveDbPath =
    dbPath || path.join(os.tmpdir(), `amadeus-v3-${process.pid}-${Date.now()}.db`);
  const db = createAmadeusDb({ dbPath: effectiveDbPath });
  const legacyReader = createLegacyArchiveReader({
    archiveDbPath: legacyArchiveDbPath || path.join(path.dirname(effectiveDbPath), "amadeus-legacy-archive.db"),
    userBase,
  });
  const eventBus = createEventBus();

  const usernameCache = new Map();
  const codeCooldown = new Map();
  const pilotCache = createPilotSnapshotCache({ pilot, clock, ttlMs: pilotCacheTtlMs });
  const listLiveDevices = async owner => {
    const { d } = await pilotCache.get(owner, { force: true });
    return d?.consoleDevices || d?.devices || [];
  };

  async function resolveOwnerUsername(owner) {
    if (usernameCache.has(owner)) return usernameCache.get(owner);
    const tgUser = db.getTgUser(owner);
    let handle = tgUser?.username || tgUser?.firstName || "";
    if (!handle && botToken) {
      try {
        const res = await fetchImpl(
          `https://api.telegram.org/bot${botToken}/getChat?chat_id=${encodeURIComponent(owner)}`,
          { redirect: "error", signal: AbortSignal.timeout(8000) }
        );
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
  let userLimitsRef = null;
  let workspaces = null;
  const adminService = createAdminService({
    baseOwner,
    canManageBase: actor => !baseOwner || nodes.access.canManage(actor, "nd1"),
    ownsNode: actor => Boolean(nodes.access.owns(actor) || workspaces?.access?.owns?.(actor)),
    getNodeCounts: () => nodes.enrollment?.counts?.() || new Map(),
    contactUsername: id => db.getTgUser(id)?.username,
    onUserGranted: (id, opts) => {
      nodes?.access?.applyDefaultsForUser?.(id, opts);
      workspaces?.access?.applyDefaultsForUser?.(id);
    },
    initialAcl: initialAcl || openclawConfig,
    metaPath: adminMetaPath,
    tokensPath: adminTokensPath,
    resolveUsername: resolveOwnerUsername,
    lookupUsernameOwner: (handle) => db.findOwnerByTgUsername(handle),
    getAllUsage: () => db.getAllOwnersUsageStats(),
    getOwnerUsageSince: (owner, sinceMs) => db.getOwnerUsageStatsSince(owner, sinceMs),
    getStorageUsage: (owner) => storageArtifactsRef?.getUsage(owner),
    getLimitsSnapshot: (owner) => userLimitsRef?.getSnapshot(owner),
  });
  workspaces = createWorkspaceRegistry({ adminService, db: db.rawDb });
  workspaces.onLinkChange((wsId) => {
    for (const uid of adminService.getAllowList()) {
      if (workspaces.access?.hasGrant?.(uid, wsId)) {
        eventBus.broadcast(uid, "devices", { wsId });
      }
    }
  });
  const consoles = createConsoleSessions({ mountsRoot, listDevices: listLiveDevices, workspaces });

  const userLimits = createUserLimitsService({
    db,
    adminService,
    clock,
  });
  userLimitsRef = userLimits;

  const storageArtifacts = createStorageArtifactsService({
    userBase,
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
  const routing = createRoutingStore({ filePath: routingPath, clock });
  const pluginsRegistry = createPluginsRegistry({
    pluginsDir,
    clock,
  });
  const clientsRegistry = createClientsRegistry({
    clientsDir,
    clock,
  });

  let orchestratorRef = null;
  const pcApprovals = createPcApprovals({
    getRun: key => orchestratorRef?.getActiveRun(key),
    isAutoApproved: key => Boolean(key && db.getSession(key)?.autoApprove),
    notify: owner => eventBus.broadcast(owner, "pc-approval", {}),
  });
  const pluginMcps = createPluginMcps({
    db, eventBus, clock,
    getClientId: key => orchestratorRef?.getActiveRun(key)?.clientId,
  });
  const pcWorkspaceProxy = createPcWorkspaceProxy({
    pluginMcps,
    pcApprovals,
    pilot,
    workspaces,
    ...(mountsRoot ? { mountsRoot } : {}),
    getSessionWorkspace: (key, owner) => db.getSession(key, owner)?.workspace,
    isSessionReadOnly: (sessionKey) => {
      if (!sessionKey) return false;
      return Boolean(db.getSession(sessionKey)?.readOnly);
    },
    isSessionAutoApproved: (sessionKey) => {
      if (!sessionKey) return false;
      return Boolean(db.getSession(sessionKey)?.autoApprove);
    },
    onFileDiff: (sessionKey, diffEntry) => orchestratorRef?.recordFileDiff?.(sessionKey, diffEntry),
    isSessionActive: (sessionKey) => Boolean(orchestratorRef?.hasActiveSessionContext?.(sessionKey)),
  });

  const mcpAccess = createMcpAccess({
    db, pcWorkspaceProxy, pluginMcps, pcApprovals, eventBus,
    getRun: key => orchestratorRef?.getActiveRun(key),
    pauseWatchdog: key => orchestratorRef?.pauseWatchdog?.(key),
    resumeWatchdog: key => orchestratorRef?.resumeWatchdog?.(key),
    onMcpDecision: (...args) => orchestratorRef?.recordMcpDecision?.(...args),
  });
  const mcpAdmin = createMcpAdmin({ eventBus, clock });

  const telegramBridge = createTelegramBridge({
    db,
    getBotToken: () => botToken,
    mediaStore,
    fetchImpl,
  });

  const createUnavailableEngine = (name) => ({
    name,
    isAvailable: () => false,
    listModels: async () => [],
    getRateLimits: async () => ({ ok: false, error: "движок недоступен локально" }),
  });

  const codexEngine =
    customCodexEngine ||
    (process.env.AMADEUS_CORE_ONLY === "1" && createUnavailableEngine("codex")) ||
    createCodexEngine({
      userBase,
      onSessionTitle: (...args) => orchestratorRef?.handleEngineTitle("codex", ...args),
      onSubagentEvent: (evt) => orchestratorRef?.handleEngineSubagentEvent?.(evt),
    });
  const agyEngine =
    customAgyEngine ||
    (process.env.AMADEUS_CORE_ONLY === "1" && createUnavailableEngine("agy")) ||
    createAgyEngine({
      userBase,
      onSessionTitle: (...args) => orchestratorRef?.handleEngineTitle("agy", ...args),
      onBackgroundTurn: (bg) => orchestratorRef?.handleBackgroundTurn(bg),
      onBackgroundUsage: (...args) => orchestratorRef?.handleBackgroundUsage(...args),
    });
  const claudeEngine =
    customClaudeEngine ||
    (process.env.AMADEUS_CORE_ONLY === "1" && createUnavailableEngine("claude")) ||
    createClaudeEngine({
      userBase,
      onSessionTitle: (...args) => orchestratorRef?.handleEngineTitle("claude", ...args),
      onSubagentEvent: (evt) => orchestratorRef?.handleEngineSubagentEvent?.(evt),
    });

  const nodes = createNodeRegistry({ codexEngine, agyEngine, claudeEngine, adminService, db: db.rawDb, config: nodeConfig, baseOwner,
    onTitle: (session, title) => orchestratorRef?.handleSuggestedTitle(session.owner, session.key, title),
  });
  const nodeLimitHistory = createNodeLimitHistory({
    db: db.rawDb,
    nodes,
    listNodeUsageLedger: (nodeId, sinceMs, untilMs) => db.listNodeUsageLedgerSince(nodeId, sinceMs, untilMs),
    clock,
  });
  if (!customCodexEngine && !customAgyEngine && !customClaudeEngine) {
    nodeLimitHistory.startScheduler();
  }
  let serverRef = null;
  function getLocalPcApiUrl() {
    const addr = serverRef?.address?.();
    const p = typeof addr === "object" && addr?.port ? addr.port : PORT;
    return `http://127.0.0.1:${p}/internal/pc-tools`;
  }

  const chatOrchestrator = createChatOrchestrator({
    db,
    legacyReader,
    projectsStore,
    nodes,
    workspaces,
    codexEngine,
    agyEngine,
    claudeEngine,
    eventBus,
    telegramBridge,
    mediaStore,
    storageArtifacts,
    pcWorkspaceProxy,
    mcpAccess,
    async getNumberedDevices(owner) {
      const { d, b } = await pilotCache.get(owner);
      if (!Array.isArray(b?.bindings)) return [];
      const { devices, pairedDevices } = buildUnifiedDevicesList(d, b);
      return numberDevices(devices, pairedDevices);
    },
    adminService,
    userLimits,
    get pcApiUrl() {
      return getLocalPcApiUrl();
    },
    userBase,
  });
  orchestratorRef = chatOrchestrator;

  const telegramPoller = createTelegramPoller({
    db,
    legacyReader,
    telegramBridge,
    chatOrchestrator,
    nodes,
    codexEngine,
    agyEngine,
    claudeEngine,
    adminService,
    userLimits,
    routing,
    nodeLimitHistory,
    projectsStore,
    loginCodes,
    accessRequests,
    eventBus,
    pilot,
    userBase,
    distRoot,
    getBotToken: () => botToken,
    resolveOwnerUsername,
    fetchImpl,
    ...(transcribeAudio ? { transcribeAudio } : {}),
    ...pollerOpts,
  });
  if (enableTelegramPoller) {
    telegramPoller.start();
  }

  const safeRestart = createSafeRestartController({
    chatOrchestrator,
    telegramPoller,
    clock,
    onExecuteRestart: (info) => {
      if (typeof onSafeRestart === "function") {
        onSafeRestart(info);
      }
    },
    onCancel: (info) => {
      if (typeof onSafeRestartCancel === "function") {
        onSafeRestartCancel(info);
      }
    },
    ...safeRestartOpts,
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

  const NO_STORE = "no-store, no-cache, must-revalidate";
  const pagesDbRoot = path.join(path.dirname(dbPath || STATE_PATH), "page-dbs");
  const pagesAssetsRoot = path.join(path.dirname(dbPath || STATE_PATH), "page-assets");
  const pageAssetSignSecret = internalKey
    ? crypto.createHmac("sha256", internalKey).update("amadeus-page-assets-v1").digest()
    : crypto.randomBytes(32);
  const webArtifacts = createWebArtifacts(db.rawDb, {
    pagesDbRoot,
    pagesAssetsRoot,
    assetSignSecret: pageAssetSignSecret,
    resolveOwnerUsername,
    lookupUsernameOwner: (handle) => db.findOwnerByTgUsername(handle),
    resolveTargetIdentity: (target) => adminService.resolveTargetIdentity(target),
    eventBus,
    clock,
  });
  const chatSnapshots = createChatSnapshots({ db, mediaStore, assetVersion, clock });
  const staticFiles = {
    "/app/api/console/view": { file: "console/index.html", type: "text/html; charset=utf-8", cache: NO_STORE },
    "/app/api/console/style.css": { file: "console/style.css", type: "text/css; charset=utf-8", cache: NO_STORE },
    "/app/api/console/xterm.css": { file: "console/vendor/xterm.css", type: "text/css; charset=utf-8", cache: NO_STORE },
    "/app/api/console/xterm.js": { file: "console/vendor/xterm.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app/api/console/fit.js": { file: "console/vendor/addon-fit.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app": { file: "index.html", type: "text/html; charset=utf-8", cache: NO_STORE, html: true },
    "/app/": { file: "index.html", type: "text/html; charset=utf-8", cache: NO_STORE, html: true },
    "/app/styles.css": { file: "styles.css", type: "text/css; charset=utf-8", cache: NO_STORE },
    "/app/manifest.json": { file: "manifest.json", type: "application/manifest+json; charset=utf-8", cache: NO_STORE },
    "/app/sw.js": { file: "sw.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app/assets/apple-touch-icon.png": { file: "assets/apple-touch-icon.png", type: "image/png", cache: "public, max-age=86400" },
    "/app/assets/icon-192.png": { file: "assets/icon-192.png", type: "image/png", cache: "public, max-age=86400" },
    "/app/assets/icon-512.png": { file: "assets/icon-512.png", type: "image/png", cache: "public, max-age=86400" },
    "/app/app.js": { file: "app.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app/snapshot.js": { file: "snapshot.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app/kas1.js": { file: "kas1.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
    "/app/midi.js": { file: "midi.js", type: "application/javascript; charset=utf-8", cache: NO_STORE },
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
    const PUBLIC_DIR = hub.webRoot() || BUNDLED_PUBLIC;

    try {
      if (req.method === "POST" && pathname.startsWith("/app/node/v4/")) {
        authenticateInternalKeyOnly(req);
        return await nodes.enrollment.http(req, res, pathname);
      }
      if (req.method === "POST" && pathname.startsWith("/app/workspace/v1/")) {
        authenticateInternalKeyOnly(req);
        return await workspaces.enrollment.http(req, res, pathname);
      }
      if (pathname === "/health") {
        return sendJson(res, 200, {
          ok: true,
          version: "4.0.0",
          codexAvailable: codexEngine.isAvailable(),
          agyAvailable: agyEngine.isAvailable(),
          claudeAvailable: claudeEngine.isAvailable(),
        });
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

      if (req.method === "GET" && /^\/app\/framemono\/[A-Za-z0-9._-]+\.js$/.test(pathname)) {
        const fmFile = pathname.slice("/app/framemono/".length);
        const full = path.join(PUBLIC_DIR, "framemono", fmFile);
        try {
          const content = await fsp.readFile(full);
          res.writeHead(200, {
            "Content-Type": "application/javascript; charset=utf-8",
            "Cache-Control": NO_STORE,
            "X-Content-Type-Options": "nosniff",
          });
          res.end(content);
        } catch {
          sendJson(res, 404, { error: "FrameMono module not found" });
        }
        return;
      }

      if (req.method === "GET" && /^\/app\/modules\/[A-Za-z0-9._-]+\.js$/.test(pathname)) {
        const modFile = pathname.slice("/app/modules/".length);
        if (modFile === "desktop-release.js" && hub.desktop()) {
          res.writeHead(200, {
            "Content-Type": "application/javascript; charset=utf-8",
            "Cache-Control": NO_STORE,
            "X-Content-Type-Options": "nosniff",
          });
          res.end(`export const DESKTOP_LATEST_VERSION = ${JSON.stringify(hub.desktop())};\n`);
          return;
        }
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

      if (req.method === "GET" && /^\/app\/sdk\/[A-Za-z0-9._-]+\.(?:js|css|json)$/.test(pathname)) {
        const sdkFile = pathname.slice("/app/sdk/".length);
        const full = path.join(PUBLIC_DIR, "sdk", sdkFile);
        const ctype = sdkFile.endsWith(".css")
          ? "text/css; charset=utf-8"
          : sdkFile.endsWith(".json")
            ? "application/json; charset=utf-8"
            : "application/javascript; charset=utf-8";
        try {
          const content = await fsp.readFile(full);
          res.writeHead(200, {
            "Content-Type": ctype,
            "Cache-Control": NO_STORE,
            "X-Content-Type-Options": "nosniff",
          });
          res.end(content);
        } catch {
          sendJson(res, 404, { error: "SDK asset not found" });
        }
        return;
      }

      if (req.method === "GET" && staticFiles[pathname]) {
        const asset = staticFiles[pathname];
        const full = path.join(PUBLIC_DIR, asset.file);
        try {
          const raw = await fsp.readFile(full, asset.html ? "utf8" : undefined);
          const html = asset.file === "admin.html" && process.env.AMADEUS_CORE_ONLY === "1"
            ? raw.replace("<head>", '<head><meta name="core-only" content="1">') : raw;
          const content = asset.html ? injectAssetCacheBust(html, assetVersion + "-" + path.basename(PUBLIC_DIR)) : raw;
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
          adminService,
          loginCodes,
          accessRequests,
          codeCooldown,
          clock,
          botToken,
          fetchImpl,
          resolveOwnerUsername,
          lookupUsernameOwner: (handle) => db.findOwnerByTgUsername(handle),
        })
      ) {
        return;
      }

      if (
        await handleInternalToolsRoutes({
          webArtifacts,
          chatSnapshots,
          mcpAccess,
          mcpAdmin,
          pilotCache,
          req,
          res,
          pathname,
          authenticateInternalKeyOnly,
          db,
          legacyReader,
          chatOrchestrator,
          nodes,
          codexEngine,
          agyEngine,
          claudeEngine,
          adminService,
          userLimits,
          routing,
          nodeLimitHistory,
          projectsStore,
          pluginsRegistry,
          clientsRegistry,
          resolveOwnerUsername,
          telegramBridge,
          pcWorkspaceProxy,
          botToken,
          fetchImpl,
          eventBus,
          safeRestart,
        })
      ) {
        return;
      }

      const notifyCoreAdmin = async (text) => {
        if (process.env.AMADEUS_CORE_ONLY !== "1") return false;
        const tok = String(botToken || "").trim();
        const chatId = String(process.env.AMADEUS_ADMIN_ID || "").trim();
        if (!tok || !chatId) return false;
        try {
          const resp = await fetchImpl(`https://api.telegram.org/bot${tok}/sendMessage`, {
            method: "POST",
            redirect: "error",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
            signal: AbortSignal.timeout(10000),
          });
          const data = await resp.json().catch(() => null);
          return Boolean(resp.ok && data?.ok);
        } catch {
          return false;
        }
      };

      if (
        await handleAdminRoutes({
          nodes,
          workspaces,
          db,
          req,
          res,
          pathname,
          authenticateInternalKeyOnly,
          authenticateApi,
          adminService,
          accessRequests,
          chatOrchestrator,
          nodeLimitHistory,
          routing,
          safeRestart,
          notifyCoreAdmin,
          botToken,
          fetchImpl,
          resolveOwnerUsername,
        })
      ) {
        return;
      }

      if (await chatSnapshots.serve(req, res, pathname, urlObj)) return;
      if (await webArtifacts.serve(req, res, pathname, urlObj)) return;
      if (!pathname.startsWith("/app/api/") && !pathname.startsWith("/app/clients/")) {
        return sendJson(res, 404, { error: "Not found" });
      }

      const owner = authenticateApi(req);
      if (req.method === "GET" && pathname === "/app/api/hub/catalog")
        return sendJson(res, 200, { release: hub.release(), packages: hub.catalog() });
      if (req.method === "GET" && /^\/app\/api\/hub\/[a-f0-9]{64}$/.test(pathname)) {
        const file = await hub.artifact(path.basename(pathname));
        if (!file) return sendJson(res, 404, { error: "unknown package" });
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": "attachment" });
        fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
        return;
      }
      if (
        await handleClientRoutes({
          req,
          res,
          pathname,
          urlObj,
          owner,
          clientsRegistry,
          adminService,
          resolveOwnerUsername,
          eventBus,
          assetVersion,
        })
      ) {
        return;
      }
      if (pathname === "/app/api/web-artifacts/assets/upload") {
        await webArtifacts.uploadAssetHttp(req, res, owner, urlObj);
        return;
      }
      if (pathname === "/app/api/web-artifacts") {
        await webArtifacts.api(req, res, owner);
        return;
      }
      if (pathname === "/app/api/snapshots" || pathname.startsWith("/app/api/snapshots/")) {
        const snapAgentId = adminService.getRights(owner).agentId;
        await chatSnapshots.api(req, res, owner, { agentId: snapAgentId, pathname, urlObj, eventBus });
        return;
      }
      if (req.method === "POST" && pathname === "/app/api/owner-files") {
        return await ownerFileRequest(req, res, owner, listLiveDevices, mountsRoot);
      }
      if (pathname.startsWith("/app/api/console/")) {
        if (!adminService.getRights(owner).exec) return sendJson(res, 403, { error: "нет права на выполнение команд" });
        await consoles.handle(req, res, owner, pathname.slice("/app/api/console/".length));
        return;
      }
      const agentId = adminService.getRights(owner).agentId;

      if (
        await handleDeviceAndMetaRoutes({
          req,
          res,
          pathname,
          urlObj,
          owner,
          agentId,
          db,
          nodes,
          workspaces,
          codexEngine,
          agyEngine,
          claudeEngine,
          adminService,
          userLimits,
          storageArtifacts,
          pilot,
          pilotCache,
          pcApprovals,
          mcpAdmin,
          eventBus,
          chatOrchestrator,
          nodeLimitHistory,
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
          adminService,
          vmOpts: effectiveVmOpts,
          db,
          storageArtifacts,
          mediaStore,
          pcProxy: pcWorkspaceProxy,
          workspaces,
          distRoot,
        })
      ) {
        return;
      }

      if (
        await handlePluginRoutes({
          distRoot,
          eventBus,
          pluginMcps,
          dbRoot: pluginsDir && path.join(pluginsDir, "databases"),
          mediaRoot: pluginsDir && path.join(pluginsDir, "media"),
          req,
          res,
          pathname,
          urlObj,
          owner,
          adminService,
          pluginsRegistry,
          resolveOwnerUsername,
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
          db,
          legacyReader,
          selfChat,
          chatOrchestrator,
          projectsStore,
          workspaces,
          adminService,
          vmOpts: effectiveVmOpts,
          eventBus,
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
          db,
          legacyReader,
          chatOrchestrator,
          telegramBridge,
          nodes,
          workspaces,
          codexEngine,
          agyEngine,
          claudeEngine,
          adminService,
          userLimits,
          routing,
          nodeLimitHistory,
          selfChat,
          projectsStore,
          mediaStore,
          chatSnapshots,
          pilotCache,
          vmOpts: effectiveVmOpts,
          eventBus,
        })
      ) {
        return;
      }

      // GET /app/api/events?afterSeq=... (resumable owner-scoped SSE stream)
      if (req.method === "GET" && pathname === "/app/api/events") {
        req.setTimeout(0);
        res.setTimeout(0);
        const afterSeq = Number(urlObj.searchParams.get("afterSeq") || 0);
        eventBus.attachClient(owner, req, res, { afterSeq });
        return;
      }

      return sendJson(res, 404, { error: "Unknown API route" });
    } catch (err) {
      const status = err?.status || 500;
      sendJson(res, status, {
        error: status < 500 ? err.message : `Server error: ${err.message}`,
      });
    }
  });

  serverRef = server;
  const activeMcpSockets = new Set();
  server.on("upgrade", async (req, socket, head) => {
    const rejectUpgrade = (status, errorText) => {
      try {
        const body = JSON.stringify({ ok: false, error: errorText });
        socket.end(
          `HTTP/1.1 ${status} Error\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
        );
      } catch {
        socket.destroy();
      }
    };
    try {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      if (
        req.method !== "GET" ||
        urlObj.pathname !== "/internal/pc-mcp" ||
        String(req.headers.upgrade || "").toLowerCase() !== "amadeus-mcp"
      ) {
        return rejectUpgrade(404, "Unknown upgrade endpoint");
      }
      const scope = pcWorkspaceProxy.verifyAuthHeader(req.headers.authorization);
      if (!scope || scope.purpose !== "pc-mcp") {
        return rejectUpgrade(403, "Unauthorized MCP token");
      }
      if (scope.bindingId?.startsWith("plugin:")) {
        activeMcpSockets.add(socket);
        socket.once("close", () => activeMcpSockets.delete(socket));
        pluginMcps.serve(scope, socket, head);
        return;
      }
      const opened = await pcWorkspaceProxy.openUserMcpSocket(scope);
      if (!opened.ok) {
        return rejectUpgrade(opened.status || 502, opened.error || "MCP unavailable");
      }
      const upstream = opened.socket;
      if (socket.destroyed) {
        upstream.destroy();
        return;
      }
      activeMcpSockets.add(socket);
      activeMcpSockets.add(upstream);
      const cleanup = () => {
        activeMcpSockets.delete(socket);
        activeMcpSockets.delete(upstream);
        if (!socket.destroyed) socket.destroy();
        if (!upstream.destroyed) upstream.destroy();
      };
      socket.setTimeout(0);
      upstream.setTimeout(0);
      socket.once("error", cleanup);
      socket.once("close", cleanup);
      upstream.once("error", cleanup);
      upstream.once("close", cleanup);

      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: amadeus-mcp\r\n\r\n");
      if (opened.extraHead && opened.extraHead.length) {
        socket.write(opened.extraHead);
      }
      if (head && head.length) {
        upstream.write(head);
      }
      socket.pipe(upstream);
      upstream.pipe(socket);
    } catch (err) {
      rejectUpgrade(500, err?.message || "MCP bridge error");
    }
  });
  server.once("listening", () => {
    chatOrchestrator.queuedTurns.resume();
    chatOrchestrator.chatWaits.resume();
    chatOrchestrator.chatEvents.resume();
  });
  let didShutdown = false;
  const shutdown = () => {
    if (didShutdown) return;
    didShutdown = true;
    for (const s of activeMcpSockets) {
      try { s.destroy(); } catch {}
    }
    activeMcpSockets.clear();
    pluginMcps.shutdown();
    mcpAdmin.shutdown();
    consoles.shutdown();
    safeRestart.dispose();
    telegramPoller.stop?.();
    nodeLimitHistory.stopScheduler?.();
    chatOrchestrator.chatEvents.stop();
    chatOrchestrator.chatWaits.stop();
    chatOrchestrator.queuedTurns.stop();
    nodes.close();
    workspaces.close();
    codexEngine.shutdownAll?.();
    agyEngine.shutdownAll?.();
    claudeEngine.shutdownAll?.();
    legacyReader.close();
    db.close();
  };
  server.on("close", shutdown);

  return { server, nodes, workspaces, nodeLimitHistory, routing, db, eventBus, chatOrchestrator, userLimits, pluginsRegistry, clientsRegistry, pcWorkspaceProxy, mcpAdmin, telegramPoller, safeRestart, shutdown };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const internalKey = fs.readFileSync(INTERNAL_KEY_PATH, "utf8").trim();
  if (internalKey.length < 32) throw new Error("chat-api.key must be at least 32 characters");

  const dataDir = path.dirname(STATE_PATH);
  const coreOnly = process.env.AMADEUS_CORE_ONLY === "1";
  const owner = process.env.AMADEUS_ADMIN_ID;
  if (coreOnly && !/^[1-9]\d{0,18}$/.test(owner || "")) throw new Error("invalid AMADEUS_ADMIN_ID");
  const { config: amadeusConfig, initialAcl, migrated } = coreOnly ? {
    config: {}, initialAcl: { allowed: [owner], rights: { [owner]: { admin: true } } },
  } : loadOrMigrateAmadeusConfig({
    configPath: AMADEUS_CONFIG_PATH,
    legacyConfigPath: LEGACY_OPENCLAW_CONFIG_PATH,
  });
  if (migrated) {
    console.log(`[amadeus-v4] migrated config to ${AMADEUS_CONFIG_PATH}`);
  }
  const legacyArchiveDbPath = path.join(dataDir, "amadeus-legacy-archive.db");
  if (!coreOnly && !fs.existsSync(legacyArchiveDbPath)) {
    try {
      const archiveRes = runLegacyArchive({ dataDir, archiveDbPath: legacyArchiveDbPath });
      if (!archiveRes.skipped) {
        console.log("[amadeus-v4] archived legacy v2 chats:", JSON.stringify(archiveRes.stats));
      }
    } catch (err) {
      console.error("[amadeus-v4] legacy archive warning:", err?.message || err);
    }
  }

  let triggerSafeRestartExit = () => {};
  let handleSafeRestartCancel = () => {};
  const { server, shutdown, nodes, workspaces, safeRestart, chatOrchestrator } = createChatApiServer({
    baseOwner: coreOnly ? null : (process.env.AMADEUS_BASE_NODE_OWNER || null),
    nodeConfig: process.env.AMADEUS_NODES && fs.existsSync(process.env.AMADEUS_NODES)
      ? JSON.parse(fs.readFileSync(process.env.AMADEUS_NODES, "utf8"))
      : null,
    amadeusConfig,
    initialAcl,
    dbPath: path.join(dataDir, "amadeus.db"),
    legacyArchiveDbPath,
    adminMetaPath: path.join(dataDir, "admin-users.json"),
    adminTokensPath: path.join(dataDir, "admin-tokens.json"),
    loginCodesPath: path.join(dataDir, "login-codes.json"),
    accessRequestsPath: path.join(dataDir, "access-requests.json"),
    selfChatPath: path.join(dataDir, "self-chat.json"),
    projectsPath: path.join(dataDir, "projects.json"),
    routingPath: path.join(dataDir, "routing.json"),
    pluginsDir: path.join(dataDir, "plugins"),
    clientsDir: path.join(dataDir, "clients"),
    artifactsPath: path.join(dataDir, "artifacts.json"),
    internalKey,
    onSafeRestart: (info) => triggerSafeRestartExit(info),
    onSafeRestartCancel: (info) => handleSafeRestartCancel(info),
  });

  const isCoreRestarting = () => {
    const st = safeRestart?.getState?.()?.state;
    return Boolean(st && st !== "idle");
  };

  nodes.updates.configure({
    getHubRelease: () => (isCoreRestarting() ? null : hub.nodeRelease()),
    getUpdateMode: () => hub.updateMode(),
    isNodeAutoUpdateEnabled: (id) => nodes.access?.autoUpdateEnabled?.(id) ?? true,
    abortNodeRuns: (id) => chatOrchestrator.abortNodeRuns(id),
    pendingQueuedForNode: (id) => chatOrchestrator.pendingQueuedCountForNode(id),
    minSupportedVersion: 100,
  });
  nodes.onLinkChange(() => {
    void nodes.updates.syncFromHub();
  });

  workspaces.updates.configure({
    getHubRelease: () => (isCoreRestarting() ? null : hub.workspaceRelease?.()),
    getHubNodeVersion: () => hub.workspaceVersion?.(),
    getUpdateMode: () => hub.updateMode?.() || "normal",
    isNodeAutoUpdateEnabled: (id) => workspaces.access?.autoUpdateEnabled?.(id) ?? true,
    abortNodeRuns: (id) => workspaces.abortActive(id),
  });
  workspaces.onLinkChange(() => {
    void workspaces.updates.syncFromHub();
  });

  const coreBotToken = coreOnly ? String(process.env.AMADEUS_TELEGRAM_BOT_TOKEN || "").trim() : "";
  const coreOrigin = coreOnly ? publicOrigin() : "";
  const sendCoreAlert = async (text) => {
    if (!coreOnly || !coreBotToken || !owner) return false;
    try {
      const resp = await fetch(`https://api.telegram.org/bot${coreBotToken}/sendMessage`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: owner, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10000),
      });
      const data = await resp.json().catch(() => null);
      return Boolean(resp.ok && data?.ok);
    } catch {
      return false;
    }
  };
  let autoUpdateTriggered = 0;
  let autoUpdatePending = false;
  handleSafeRestartCancel = (info) => {
    if (coreOnly && String(info?.reason || "").startsWith("core-")) {
      hub.cancelCoreUpdate();
    }
  };
  hub.setUpdateListener(async ({ channel, updateMode, coreNeedsUpdate, currentCoreVersion, availableCoreVersion, alreadyNotified }) => {
    if (coreOnly && coreNeedsUpdate && availableCoreVersion) {
      let sent = Boolean(alreadyNotified);
      if (!alreadyNotified) {
        sent = await sendCoreAlert([
          `Amadeus Core update available (${channel}): v${currentCoreVersion} -> v${availableCoreVersion}.`,
          "",
          `Admin panel: ${coreOrigin}/app/admin/`,
        ].join("\n"));
      }
      if (!autoUpdatePending && autoUpdateTriggered < availableCoreVersion) {
        autoUpdatePending = true;
        try {
          const prep = await hub.prepareCoreUpdate();
          const res = safeRestart?.request({
            mode: updateMode || "normal",
            reason: `core-auto-update-v${prep.targetVersion}`,
          });
          if (res?.ok !== false) {
            autoUpdateTriggered = availableCoreVersion;
            await sendCoreAlert([
              `Amadeus Core update scheduled (${updateMode || "normal"}): v${prep.currentVersion} -> v${prep.targetVersion}.`,
              "",
              `Admin panel: ${coreOrigin}/app/admin/`,
            ].join("\n"));
          }
        } catch (err) {
          console.error("[amadeus-core] auto-update failed:", err?.message || err);
        } finally {
          autoUpdatePending = false;
        }
      }
      return sent;
    }
    // Core is up to date -> distribute updates to Nodes and Workspaces (Web and Client are already active on Hub).
    void nodes.updates.syncFromHub();
    void workspaces.updates.syncFromHub();
    return false;
  });
  hub.start();
  let exiting = false;
  const handleSignal = (sig) => {
    if (exiting) return;
    exiting = true;
    console.log(`[amadeus-v4] received ${sig}, shutting down cleanly…`);
    shutdown();
    try {
      server.close(() => process.exit(0));
    } catch {
      process.exit(0);
    }
    setTimeout(() => process.exit(0), 2000).unref?.();
  };
  triggerSafeRestartExit = ({ mode, reason, abortedCount } = {}) => {
    if (coreOnly) {
      hub.requestRestartMarker();
    }
    const modeLabel = mode || "fast";
    const extra = [reason, abortedCount ? `aborted=${abortedCount}` : ""].filter(Boolean).join(", ");
    console.log(`[amadeus-v4] safe-restart (${modeLabel})${extra ? ` [${extra}]` : ""}, exiting for supervisor restart…`);
    handleSignal("SAFE_RESTART");
  };
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
  process.on("SIGINT", () => handleSignal("SIGINT"));

  server.listen(PORT, HOST, () => {
    console.log(`[amadeus-v4] listening on http://${HOST}:${PORT}`);
  });
}
