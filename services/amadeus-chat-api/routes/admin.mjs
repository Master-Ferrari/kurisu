import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sendTestEmail } from "../email-sender.mjs";
import { hub } from "../hub.mjs";
import { getClientIp } from "../rate-limiter.mjs";
import { normalizeRestartMode } from "../safe-restart.mjs";
import {
  allowedOrigins,
  isLanEnabled,
  isLanNodesEnabled,
  isPrivateOrLocalHost,
  isValidDomain,
  lanOrigin,
  normalizeLanAddress,
  normalizeOrigin,
  publicOrigin,
} from "../public-origin.mjs";
import { disconnectOwnerRelayDevices } from "./auth.mjs";
import {
  readJsonBody,
  resolveAccessRequest,
  sendAccessApproval,
  sendJson,
  telegramSend,
  updateAccessRequestAdminMessages,
} from "./helpers.mjs";

const BOT_TOKEN_RE = /^[0-9]{5,15}:[A-Za-z0-9_-]{20,}$/;
const MAX_DOMAINS = 20;

function maskBotToken(token) {
  const s = String(token || "").trim();
  const idx = s.indexOf(":");
  if (idx < 1) return "";
  return `${s.slice(0, idx)}:***`;
}

function corePaths() {
  const dataDir = process.env.AMADEUS_CORE_DATA_DIR || "/data";
  return {
    settingsPath: process.env.AMADEUS_CORE_SETTINGS_PATH || path.join(dataDir, "core-settings.json"),
    tokenPath: process.env.AMADEUS_TELEGRAM_TOKEN_PATH || path.join(dataDir, "telegram.token"),
    logPath: process.env.AMADEUS_CORE_LOG_PATH || path.join(dataDir, "core.log"),
  };
}

function isRfc1918ClassB172(addr) {
  const m = /^172\.(\d+)\.\d+\.\d+$/.exec(addr);
  if (!m) return false;
  const b = Number(m[1]);
  return b >= 16 && b <= 31;
}

function detectLanIps() {
  const out = [];
  const seen = new Set();
  const hostLanIp = String(process.env.AMADEUS_HOST_LAN_IP || "").trim();
  const hasHostLanIp = Boolean(hostLanIp && isPrivateOrLocalHost(hostLanIp));
  if (hasHostLanIp) {
    seen.add(hostLanIp);
    out.push(hostLanIp);
  }
  const coreOnly = process.env.AMADEUS_CORE_ONLY === "1";
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces || {})) {
    if (!Array.isArray(entries)) continue;
    for (const info of entries) {
      if (!info || info.internal) continue;
      if (info.family !== "IPv4" && info.family !== 4) continue;
      const addr = String(info.address || "").trim();
      if (!addr || addr.startsWith("127.") || addr.startsWith("169.254.")) continue;
      if (!isPrivateOrLocalHost(addr)) continue;
      if (coreOnly && !hasHostLanIp && isRfc1918ClassB172(addr)) continue;
      if (!seen.has(addr)) {
        seen.add(addr);
        out.push(addr);
      }
    }
  }
  return out;
}

function readCoreSettings(botTokenEnv) {
  const supported = process.env.AMADEUS_CORE_ONLY === "1";
  const { settingsPath, tokenPath } = corePaths();
  let saved = {};
  if (supported && fs.existsSync(settingsPath)) {
    try { saved = JSON.parse(fs.readFileSync(settingsPath, "utf8")) || {}; } catch {}
  }

  const domains = [];
  const seenDomains = new Set();
  const pushDomain = (raw) => {
    const d = String(raw || "").trim().toLowerCase();
    if (!d || !isValidDomain(d) || seenDomains.has(d)) return;
    seenDomains.add(d);
    domains.push(d);
  };

  if (Array.isArray(saved.domains)) {
    for (const item of saved.domains) pushDomain(item);
  } else if (typeof saved.domain === "string" && saved.domain.trim()) {
    pushDomain(saved.domain);
  } else {
    const pubRaw = String(process.env.AMADEUS_PUBLIC_URL || "").trim();
    if (pubRaw) {
      try {
        const u = new URL(pubRaw);
        if (u.protocol === "https:" && !u.port) pushDomain(u.hostname);
      } catch {}
    } else if (!supported) {
      try {
        const u = new URL(publicOrigin());
        if (u.protocol === "https:" && !u.port) pushDomain(u.hostname);
      } catch {}
    }
    const extra = String(process.env.AMADEUS_EXTRA_ORIGINS || "");
    for (const part of extra.split(",")) {
      const item = part.trim();
      if (!item) continue;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(item)) {
        try {
          const u = new URL(item);
          if (u.protocol === "https:" && !u.port) pushDomain(u.hostname);
        } catch {}
      } else {
        pushDomain(item);
      }
    }
  }

  const listenPort = Number(process.env.AMADEUS_LISTEN_PORT) || 24881;
  const lanEnabled = typeof saved.lanEnabled === "boolean" ? saved.lanEnabled : isLanEnabled();
  let lanAddress = "";
  if (typeof saved.lanAddress === "string") {
    const rawLan = saved.lanAddress.trim();
    if (rawLan) {
      try { lanAddress = normalizeLanAddress(rawLan, { defaultPort: listenPort }); } catch { lanAddress = ""; }
    }
  } else {
    lanAddress = lanOrigin();
  }
  const lanNodes = lanEnabled
    ? (typeof saved.lanNodes === "boolean" ? saved.lanNodes : isLanNodesEnabled())
    : false;
  const detectedLanIps = detectLanIps();

  const addresses = domains.map((d, i) => ({
    kind: "https",
    origin: `https://${d}`,
    primary: i === 0,
  }));
  if (lanEnabled) {
    const activeLan =
      lanAddress ||
      (detectedLanIps[0] ? `http://${detectedLanIps[0]}:${listenPort}` : `http://localhost:${listenPort}`);
    addresses.push({
      kind: "lan",
      origin: activeLan,
      primary: domains.length === 0,
    });
  }

  const poll = typeof saved.poll === "boolean" ? saved.poll : process.env.AMADEUS_TG_POLLER === "1";
  let token = String(botTokenEnv || "").trim();
  if (supported && fs.existsSync(tokenPath)) {
    try { token = fs.readFileSync(tokenPath, "utf8").trim(); } catch {}
  }
  return {
    supported,
    domains,
    domain: domains[0] || "",
    lanEnabled,
    lanAddress,
    lanNodes,
    listenPort,
    detectedLanIps,
    addresses,
    adminId: String(process.env.AMADEUS_ADMIN_ID || ""),
    poll,
    botConfigured: Boolean(token),
    botMasked: maskBotToken(token),
  };
}

function computeUserInviteOrigins(botTokenEnv) {
  const core = readCoreSettings(botTokenEnv);
  const lanAllowed = core.supported ? core.lanEnabled : isLanEnabled();
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    if (!raw) return;
    try {
      const u = new URL(raw);
      if (u.protocol === "https:") {
        if (!seen.has(u.origin)) {
          seen.add(u.origin);
          out.push(u.origin);
        }
      } else if (u.protocol === "http:" && lanAllowed && isPrivateOrLocalHost(u.hostname)) {
        if (!seen.has(u.origin)) {
          seen.add(u.origin);
          out.push(u.origin);
        }
      }
    } catch {}
  };
  for (const a of core.addresses) push(a.origin);
  for (const orig of allowedOrigins()) push(orig);
  if (lanAllowed) {
    push(lanOrigin());
    for (const ip of core.detectedLanIps || []) {
      push(`http://${ip}:${core.listenPort}`);
    }
  }
  return { availableOrigins: out, lanEnabled: lanAllowed };
}

function resolveUserInviteOrigin(requestedOrigin, availableOrigins, lanAllowed) {
  const raw = String(requestedOrigin ?? "").trim();
  if (!raw) {
    if (availableOrigins.length > 0) return availableOrigins[0];
    return publicOrigin();
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    ? raw
    : isPrivateOrLocalHost(raw.split(":")[0])
      ? `http://${raw}`
      : `https://${raw}`;
  let norm;
  try {
    norm = normalizeOrigin(withScheme, { allowLocalHttp: lanAllowed });
  } catch {
    throw Object.assign(
      new Error("неверный адрес приглашения · укажи https://домен или локальный http://IP:порт"),
      { status: 400 }
    );
  }
  const u = new URL(norm);
  if (u.protocol === "http:") {
    if (!lanAllowed) {
      throw Object.assign(new Error("локальный http-доступ отключён в настройках core"), { status: 400 });
    }
    if (!isPrivateOrLocalHost(u.hostname)) {
      throw Object.assign(new Error("для внешнего подключения нужен https"), { status: 400 });
    }
  }
  return norm;
}

function enforceAdminAuthLimit(rateLimiter, res, key, opts) {
  if (!rateLimiter) return true;
  const chk = rateLimiter.consume(key, opts);
  if (chk.allowed) return true;
  res.setHeader("Retry-After", String(chk.retryAfterSec));
  sendJson(res, 429, {
    ok: false,
    retryAfterSec: chk.retryAfterSec,
    error: `слишком много попыток — подожди ${chk.retryAfterSec} сек`,
  });
  return false;
}

export async function handleAdminRoutes({
  nodes,
  workspaces = null,
  db = null,
  req,
  res,
  pathname,
  authenticateInternalKeyOnly,
  authenticateApi,
  adminService,
  authAccounts = null,
  authSessions = null,
  emailSettings = null,
  rateLimiter = null,
  loginCodes = null,
  accessRequests = null,
  chatOrchestrator = null,
  nodeLimitHistory = null,
  routing = null,
  safeRestart = null,
  notifyCoreAdmin = null,
  botToken,
  getBotUsername = () => "",
  fetchImpl,
  resolveOwnerUsername,
}) {
  const clientIp = getClientIp(req);
  const userAgent = String(req.headers["x-amadeus-user-agent"] || req.headers["user-agent"] || "");

  async function resolveAdminTarget(rawTarget) {
    const raw = String(rawTarget || "").trim();
    const byHandle = authAccounts?.findUserIdByHandle?.(raw);
    if (byHandle) {
      const handle = authAccounts.getHandle(byHandle);
      const allowed = adminService.getAllowList().includes(byHandle);
      return {
        ok: true,
        id: byHandle,
        allowed,
        admin: allowed && adminService.isAdmin(byHandle),
        display: handle ? `@${handle}` : raw,
      };
    }
    const info = await adminService.resolveTargetIdentity(raw);
    if (info.parsed.kind === "invalid") {
      return { ok: false, error: info.parsed.error };
    }
    let resolvedId = info.id;
    if (resolvedId) {
      const mapped = authAccounts?.findUserIdByTelegramId?.(resolvedId);
      if (mapped) resolvedId = mapped;
    }
    const allowed = Boolean(resolvedId && adminService.getAllowList().includes(resolvedId));
    const handle = resolvedId ? authAccounts?.getHandle?.(resolvedId) || "" : "";
    return {
      ok: true,
      id: resolvedId,
      allowed,
      admin: Boolean(resolvedId && allowed && adminService.isAdmin(resolvedId)),
      display: handle ? `@${handle}` : info.username || info.display,
    };
  }

  if (req.method === "POST" && pathname === "/admin/auth/login-token") {
    authenticateInternalKeyOnly(req);
    if (!enforceAdminAuthLimit(rateLimiter, res, `adm-tok:${clientIp}`, { limit: 10, windowMs: 5 * 60_000 })) {
      return true;
    }
    const body = await readJsonBody(req);
    const verifiedOwner = adminService.verifyAdminToken(body.token);
    const sess = authSessions
      ? authSessions.createSession({
          userId: verifiedOwner,
          scope: "admin",
          method: "token",
          userAgent,
          ip: clientIp,
        })
      : null;
    sendJson(res, 200, {
      ok: true,
      owner: verifiedOwner,
      ...(sess ? { sessionId: sess.sessionId } : {}),
    });
    return true;
  }

  if (req.method === "POST" && pathname === "/admin/auth/request-code") {
    authenticateInternalKeyOnly(req);
    if (!enforceAdminAuthLimit(rateLimiter, res, `adm-req:${clientIp}`, { limit: 10, windowMs: 5 * 60_000 })) {
      return true;
    }
    if (!botToken) {
      sendJson(res, 503, {
        ok: false,
        error: "Telegram-бот не настроен на этом Core — войди через аутентификатор, почту или токен",
      });
      return true;
    }
    const body = await readJsonBody(req);
    const info = await resolveAdminTarget(body.target);
    if (!info.ok) {
      sendJson(res, 400, { ok: false, error: info.error });
      return true;
    }
    if (!info.allowed || !info.id) {
      sendJson(res, 404, {
        ok: false,
        code: "NOT_FOUND",
        canRequestAccess: true,
        target: info.display,
        error: `пользователь ${info.display} не найден`,
      });
      return true;
    }
    if (!info.admin && !nodes.access.owns(info.id) && !workspaces?.access?.owns?.(info.id)) {
      sendJson(res, 403, {
        ok: false,
        code: "NOT_ADMIN",
        canRequestAccess: true,
        target: info.display,
        error: "нет доступа к панели управления",
      });
      return true;
    }
    const tgChatId = authAccounts ? authAccounts.getTelegramIdForUser(info.id) : info.id;
    if (!tgChatId) {
      sendJson(res, 400, {
        ok: false,
        error: "к этому аккаунту не привязан Telegram — войди через аутентификатор или почту",
      });
      return true;
    }
    const { code, reused } = adminService.createLoginChallengeForOwner(info.id, { cooldownMs: 30_000 });
    if (reused) {
      sendJson(res, 200, {
        ok: true,
        reused: true,
        display: info.display,
        message: "код уже отправлен в Telegram — проверь сообщения от бота",
      });
      return true;
    }
    const sent = await telegramSend(
      botToken,
      { chat_id: tgChatId, text: `🔐 <b>Вход в панель Kurisu</b> <code>${code}</code>`, parse_mode: "HTML" },
      fetchImpl
    ).catch(() => null);
    if (!sent) {
      const cleanBot = String(getBotUsername() || "").trim().replace(/^@+/, "");
      const botHint = cleanBot ? `@${cleanBot}` : "боту Core";
      sendJson(res, 502, {
        ok: false,
        error: `бот не смог написать в ЛС — открой ${botHint} в Telegram, нажми /start и попробуй снова`,
      });
      return true;
    }
    sendJson(res, 200, { ok: true, display: info.display });
    return true;
  }

  if (req.method === "POST" && pathname === "/admin/auth/verify-code") {
    authenticateInternalKeyOnly(req);
    if (!enforceAdminAuthLimit(rateLimiter, res, `adm-ver:${clientIp}`, { limit: 12, windowMs: 5 * 60_000 })) {
      return true;
    }
    const body = await readJsonBody(req);
    const info = await resolveAdminTarget(body.target);
    const verifiedOwner = info.ok && info.id
      ? adminService.verifyLoginChallengeForOwner(info.id, body.code)
      : adminService.verifyLoginChallenge(body.target, body.code);
    const sess = authSessions
      ? authSessions.createSession({
          userId: verifiedOwner,
          scope: "admin",
          method: "telegram",
          userAgent,
          ip: clientIp,
        })
      : null;
    sendJson(res, 200, {
      ok: true,
      owner: verifiedOwner,
      ...(sess ? { sessionId: sess.sessionId } : {}),
    });
    return true;
  }

  if (pathname.startsWith("/admin/api/")) {
    const owner = authenticateApi(req);
    const admin = adminService.isAdmin(owner);
    const nodeOwner = nodes.access.owns(owner);
    const ownsWorkspace = Boolean(workspaces?.access?.owns?.(owner));
    if (req.method === "GET" && (pathname === "/admin/api/check" || pathname === "/admin/api/me") && (admin || nodeOwner || ownsWorkspace)) {
      const username = await resolveOwnerUsername(owner);
      sendJson(res, 200, {
        ok: true,
        owner,
        username,
        admin,
        isAdmin: admin,
        nodeOwner,
        ownsNode: nodeOwner,
        ownsWorkspace,
      });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/workspace-access" && (admin || ownsWorkspace)) {
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        sendJson(res, 415, { error: "нужен json" });
        return true;
      }
      if (!workspaces?.access) {
        sendJson(res, 503, { error: "реестр сред недоступен" });
        return true;
      }
      const request = await readJsonBody(req, 2048);
      const result = workspaces.access.panel(owner, request || {});
      const hubWsVer =
        hub.workspaceVersion?.() ??
        hub.release?.()?.workspace ??
        hub.status?.()?.coreUpdate?.workspaceVersion ??
        null;
      if (Number.isSafeInteger(hubWsVer) && hubWsVer > 0) {
        const attachHubVer = (w) => {
          if (w?.updateStatus && w.updateStatus.hubVersion == null) {
            w.updateStatus.hubVersion = hubWsVer;
          }
        };
        if (result?.workspace) attachHubVer(result.workspace);
        if (Array.isArray(result?.workspaces)) result.workspaces.forEach(attachHubVer);
      }
      sendJson(res, 200, result);
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/node-access" && (admin || nodeOwner)) {
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        sendJson(res, 415, { error: "нужен json" });
        return true;
      }
      const request = await readJsonBody(req, 2048);
      if (request?.action === "limits-history") {
        const nodeId = typeof request.id === "string" ? request.id : "";
        if (!nodeId || !nodes.access.canManage(owner, nodeId)) {
          sendJson(res, 403, { error: "управление нодой недоступно" });
          return true;
        }
        if (nodeLimitHistory && request.refresh) {
          await Promise.race([
            nodeLimitHistory.sampleNode(nodeId, { force: true }).catch(() => {}),
            new Promise((r) => setTimeout(r, 3500)),
          ]);
        }
        sendJson(res, 200, { limitHistory: nodeLimitHistory ? nodeLimitHistory.getHistory(nodeId) : null });
        return true;
      }
      const result = nodes.access.panel(owner, request || {});
      const hubNodeVer = hub.release?.()?.node ?? hub.status?.()?.coreUpdate?.nodeVersion ?? null;
      if (Number.isSafeInteger(hubNodeVer) && hubNodeVer > 0) {
        const attachHubVer = (n) => {
          if (n?.updateStatus && n.updateStatus.hubVersion == null) {
            n.updateStatus.hubVersion = hubNodeVer;
          }
        };
        if (result?.node) attachHubVer(result.node);
        if (Array.isArray(result?.nodes)) result.nodes.forEach(attachHubVer);
      }
      if (nodeLimitHistory && request?.action === "get" && typeof request.id === "string") {
        result.limitHistory = nodeLimitHistory.getHistory(request.id);
      }
      sendJson(res, 200, result);
      return true;
    }
    if (!admin) {
      sendJson(res, 403, { error: "требуются права администратора" });
      return true;
    }
    if (pathname === "/admin/api/hub" && ["GET", "POST"].includes(req.method)) {
      if (req.method === "POST") {
        if (req.headers["content-type"]?.split(";")[0] !== "application/json")
          return sendJson(res, 415, { error: "expected json" }), true;
        hub.configure(await readJsonBody(req, 2048));
        void nodes.updates?.syncFromHub?.();
        void workspaces?.updates?.syncFromHub?.();
      }
      sendJson(res, 200, {
        ...hub.status(),
        safeRestart: safeRestart ? safeRestart.status() : null,
      });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/core/update") {
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        sendJson(res, 415, { error: "expected json" });
        return true;
      }
      const body = (await readJsonBody(req, 2048)) || {};
      const action = body.action || "apply";
      if (action === "check") {
        await hub.refresh();
        sendJson(res, 200, {
          ...hub.status(),
          safeRestart: safeRestart ? safeRestart.status() : null,
        });
        return true;
      }
      if (action === "apply") {
        const mode = normalizeRestartMode(body.mode ?? hub.updateMode());
        if (!mode) {
          sendJson(res, 400, { error: "invalid restart mode — expected normal, fast, or hard" });
          return true;
        }
        const prep = await hub.prepareCoreUpdate();
        const restart = safeRestart
          ? safeRestart.request({ mode, reason: `core-update-v${prep.targetVersion}` })
          : null;
        if (restart?.ok === false) {
          sendJson(res, restart.status || 400, restart);
          return true;
        }
        if (typeof notifyCoreAdmin === "function" && (!prep.alreadyStaged || restart?.escalated)) {
          const origin = publicOrigin();
          await notifyCoreAdmin([
            `Amadeus Core update started (${mode}): v${prep.currentVersion} -> v${prep.targetVersion}.`,
            "",
            `Admin panel: ${origin}/app/admin/`,
          ].join("\n")).catch(() => {});
        }
        sendJson(res, 200, {
          ok: true,
          ...prep,
          restart,
          hub: hub.status(),
        });
        return true;
      }
      if (action === "cancel") {
        hub.cancelCoreUpdate();
        const restart = safeRestart ? safeRestart.cancel() : null;
        sendJson(res, restart?.ok === false ? 409 : 200, {
          ok: restart?.ok !== false,
          restart,
          hub: hub.status(),
        });
        return true;
      }
      sendJson(res, 400, { error: "invalid action" });
      return true;
    }
    if ((req.method === "POST" || req.method === "GET") && pathname === "/admin/api/backup/db") {
      if (req.method === "GET") {
        const sfm = String(req.headers["sec-fetch-mode"] || "").toLowerCase();
        const sfs = String(req.headers["sec-fetch-site"] || "").toLowerCase();
        if (sfm === "navigate" || sfs === "cross-site" || sfs === "same-site") {
          sendJson(res, 403, { error: "прямая навигация к резервной копии запрещена" });
          return true;
        }
      }
      if (!db || typeof db.createBackupSnapshot !== "function") {
        sendJson(res, 503, { error: "database backup unavailable" });
        return true;
      }
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-db-backup-"));
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      };
      try {
        const snapPath = path.join(tmpDir, "amadeus.db");
        db.createBackupSnapshot(snapPath);
        const st = fs.statSync(snapPath);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        res.writeHead(200, {
          "Content-Type": "application/vnd.sqlite3",
          "Content-Disposition": `attachment; filename="amadeus-backup-${stamp}.db"`,
          "Content-Length": String(st.size),
          "Cache-Control": "no-store",
        });
        res.once("close", cleanup);
        res.once("finish", cleanup);
        const stream = fs.createReadStream(snapPath);
        stream.on("error", () => {
          cleanup();
          try { res.destroy(); } catch {}
        });
        stream.pipe(res);
      } catch (err) {
        cleanup();
        throw err;
      }
      return true;
    }
    if (pathname === "/admin/api/core/email" && ["GET", "POST"].includes(req.method)) {
      if (!emailSettings) {
        sendJson(res, 503, { error: "почтовый модуль недоступен" });
        return true;
      }
      if (req.method === "GET") {
        sendJson(res, 200, { ok: true, email: emailSettings.getMasked() });
        return true;
      }
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        sendJson(res, 415, { error: "нужен json" });
        return true;
      }
      const body = (await readJsonBody(req, 16384)) || {};
      const email = emailSettings.updateConfig(body.email || body);
      sendJson(res, 200, { ok: true, email });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/core/email/test") {
      if (!emailSettings) {
        sendJson(res, 503, { error: "почтовый модуль недоступен" });
        return true;
      }
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        sendJson(res, 415, { error: "нужен json" });
        return true;
      }
      const body = (await readJsonBody(req, 8192)) || {};
      const cfg = body.email && typeof body.email === "object"
        ? emailSettings.updateConfig(body.email) && emailSettings.getConfig()
        : emailSettings.getConfig();
      if (!emailSettings.isConfigured()) {
        sendJson(res, 400, { error: "сначала заполни и сохрани настройки почты" });
        return true;
      }
      const to = String(body.to || "").trim();
      if (!to) {
        sendJson(res, 400, { error: "укажи адрес получателя тестового письма" });
        return true;
      }
      await sendTestEmail(cfg, { to, coreOrigin: publicOrigin() }, { fetchImpl });
      sendJson(res, 200, { ok: true, message: `тестовое письмо отправлено на ${to}` });
      return true;
    }
    if (pathname === "/admin/api/core/settings" && ["GET", "POST"].includes(req.method)) {
      if (req.method === "GET") {
        sendJson(res, 200, {
          ...readCoreSettings(botToken),
          coreId: authAccounts?.coreId || "",
          botUsername: getBotUsername() || "",
          email: emailSettings ? emailSettings.getMasked() : { mode: "disabled", configured: false },
          hub: hub.status(),
          safeRestart: safeRestart ? safeRestart.status() : null,
        });
        return true;
      }
      if (process.env.AMADEUS_CORE_ONLY !== "1") {
        sendJson(res, 400, { error: "core settings are only available in managed Core containers" });
        return true;
      }
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        sendJson(res, 415, { error: "expected json" });
        return true;
      }
      const body = (await readJsonBody(req, 8192)) || {};
      const current = readCoreSettings(botToken);
      const { settingsPath, tokenPath } = corePaths();
      let nextDomains = [...current.domains];
      let nextLanEnabled = current.lanEnabled;
      let nextLanAddress = current.lanAddress;
      let nextLanNodes = current.lanNodes;
      let nextPoll = current.poll;
      let changed = false;

      if (body.domains !== undefined) {
        if (!Array.isArray(body.domains)) {
          sendJson(res, 400, { error: "неверный список доменов core" });
          return true;
        }
        const parsed = [];
        const seen = new Set();
        for (const item of body.domains) {
          if (typeof item !== "string") {
            sendJson(res, 400, { error: "неверный домен core · укажи только хост, например core.example.org" });
            return true;
          }
          const d = item.trim().toLowerCase();
          if (!d) continue;
          if (!isValidDomain(d)) {
            sendJson(res, 400, { error: `неверный домен core: ${d} · укажи только хост, например core.example.org` });
            return true;
          }
          if (!seen.has(d)) {
            seen.add(d);
            parsed.push(d);
          }
        }
        if (parsed.length > MAX_DOMAINS) {
          sendJson(res, 400, { error: `слишком много доменов core · максимум ${MAX_DOMAINS}` });
          return true;
        }
        if (JSON.stringify(parsed) !== JSON.stringify(current.domains)) changed = true;
        nextDomains = parsed;
      } else if (body.domain !== undefined) {
        const d = String(body.domain || "").trim().toLowerCase();
        if (d) {
          if (!isValidDomain(d)) {
            sendJson(res, 400, { error: "неверный домен core · укажи только хост, например core.example.org" });
            return true;
          }
          nextDomains = [d];
        } else {
          nextDomains = [];
        }
        if (JSON.stringify(nextDomains) !== JSON.stringify(current.domains)) changed = true;
      }

      if (body.lanEnabled !== undefined) {
        if (typeof body.lanEnabled !== "boolean") {
          sendJson(res, 400, { error: "invalid lanEnabled value" });
          return true;
        }
        if (body.lanEnabled !== current.lanEnabled) changed = true;
        nextLanEnabled = body.lanEnabled;
      }

      if (body.lanAddress !== undefined) {
        if (typeof body.lanAddress !== "string") {
          sendJson(res, 400, { error: "invalid lanAddress value" });
          return true;
        }
        const rawLan = body.lanAddress.trim();
        let normLan = "";
        if (rawLan) {
          try {
            normLan = normalizeLanAddress(rawLan, { defaultPort: current.listenPort });
          } catch {
            sendJson(res, 400, {
              error: "неверный локальный адрес · разрешены только локальные и приватные адреса, например http://192.168.1.50:24881",
            });
            return true;
          }
        }
        if (normLan !== current.lanAddress) changed = true;
        nextLanAddress = normLan;
      }

      if (body.lanNodes !== undefined) {
        if (typeof body.lanNodes !== "boolean") {
          sendJson(res, 400, { error: "invalid lanNodes value" });
          return true;
        }
        if (body.lanNodes !== current.lanNodes) changed = true;
        nextLanNodes = body.lanNodes;
      }

      if (!nextLanEnabled && nextLanNodes) {
        nextLanNodes = false;
        if (current.lanNodes) changed = true;
      }

      if (body.poll !== undefined) {
        if (typeof body.poll !== "boolean") {
          sendJson(res, 400, { error: "invalid poll value" });
          return true;
        }
        if (body.poll !== current.poll) changed = true;
        nextPoll = body.poll;
      }

      if (nextDomains.length === 0 && !nextLanEnabled) {
        sendJson(res, 400, { error: "нужен хотя бы один домен или включённый локальный доступ" });
        return true;
      }

      let tokenChanged = false;
      if (body.botToken !== undefined) {
        const tok = String(body.botToken || "").trim();
        if (tok) {
          if (!BOT_TOKEN_RE.test(tok)) {
            sendJson(res, 400, { error: "неверный формат токена бота · формат <digits>:<secret>" });
            return true;
          }
          fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
          fs.writeFileSync(tokenPath + ".tmp", tok, { mode: 0o600 });
          fs.renameSync(tokenPath + ".tmp", tokenPath);
          tokenChanged = true;
          changed = true;
        }
      }

      fs.mkdirSync(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        settingsPath + ".tmp",
        JSON.stringify({
          domains: nextDomains,
          domain: nextDomains[0] || "",
          lanEnabled: nextLanEnabled,
          lanAddress: nextLanAddress,
          lanNodes: nextLanNodes,
          poll: nextPoll,
        }),
        { mode: 0o600 }
      );
      fs.renameSync(settingsPath + ".tmp", settingsPath);

      let restart = null;
      if (changed) {
        hub.requestRestartMarker();
        restart = safeRestart ? safeRestart.request({ mode: "fast", reason: "core-settings" }) : null;
      }
      const updated = readCoreSettings(botToken);
      sendJson(res, 200, {
        ok: true,
        ...updated,
        tokenChanged,
        restarting: changed,
        restart,
      });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/core/check-domain") {
      if (process.env.AMADEUS_CORE_ONLY !== "1") {
        sendJson(res, 400, { error: "core settings are only available in managed Core containers" });
        return true;
      }
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        sendJson(res, 415, { error: "expected json" });
        return true;
      }
      const body = (await readJsonBody(req, 4096)) || {};
      const current = readCoreSettings(botToken);
      let list = [];
      if (body.domains !== undefined) {
        if (!Array.isArray(body.domains)) {
          sendJson(res, 400, { error: "неверный список доменов core" });
          return true;
        }
        const seen = new Set();
        for (const item of body.domains) {
          if (typeof item !== "string") {
            sendJson(res, 400, { error: "неверный домен core" });
            return true;
          }
          const d = item.trim().toLowerCase();
          if (!d) continue;
          if (!isValidDomain(d)) {
            sendJson(res, 400, { error: `неверный домен core: ${d}` });
            return true;
          }
          if (!seen.has(d)) {
            seen.add(d);
            list.push(d);
          }
        }
        if (list.length > MAX_DOMAINS) {
          sendJson(res, 400, { error: `слишком много доменов core · максимум ${MAX_DOMAINS}` });
          return true;
        }
      } else if (body.domain !== undefined) {
        const d = String(body.domain || "").trim().toLowerCase();
        if (!d || !isValidDomain(d)) {
          sendJson(res, 400, { error: "неверный домен core" });
          return true;
        }
        list = [d];
      } else {
        list = [...current.domains];
      }
      if (!list.length) {
        sendJson(res, 400, { error: "нет доменов для проверки" });
        return true;
      }
      const results = await Promise.all(
        list.map(async (domain) => {
          try {
            const resp = await fetchImpl(`https://${domain}/app/`, {
              method: "GET",
              redirect: "manual",
              signal: AbortSignal.timeout(5000),
            });
            const status = resp.status;
            resp.body?.cancel?.().catch(() => {});
            return {
              domain,
              reachable: status >= 200 && status < 400,
              status,
              error: "",
            };
          } catch (err) {
            return {
              domain,
              reachable: false,
              status: 0,
              error: err?.cause?.code || err?.name || "unreachable",
            };
          }
        })
      );
      const first = results[0];
      sendJson(res, 200, {
        ok: true,
        domain: first.domain,
        reachable: first.reachable,
        status: first.status,
        error: first.error,
        results,
      });
      return true;
    }
    if (req.method === "POST" && (pathname === "/admin/api/core/restart" || pathname === "/admin/api/core/restart/cancel")) {
      if (process.env.AMADEUS_CORE_ONLY !== "1") {
        sendJson(res, 400, { error: "core restart is only available in managed Core containers" });
        return true;
      }
      const body = req.headers["content-type"]?.split(";")[0] === "application/json"
        ? ((await readJsonBody(req, 2048)) || {})
        : {};
      if (pathname === "/admin/api/core/restart/cancel" || body.action === "cancel") {
        const prevReason = String(safeRestart?.status?.()?.reason || "");
        if (prevReason.startsWith("core-")) {
          hub.cancelCoreUpdate();
        }
        const restart = safeRestart ? safeRestart.cancel() : null;
        sendJson(res, restart?.ok === false ? 409 : 200, {
          ok: restart?.ok !== false,
          restart,
          hub: hub.status(),
        });
        return true;
      }
      const mode = normalizeRestartMode(body.mode ?? hub.updateMode());
      if (!mode) {
        sendJson(res, 400, { error: "invalid restart mode — expected normal, fast, or hard" });
        return true;
      }
      hub.requestRestartMarker();
      const restart = safeRestart ? safeRestart.request({ mode, reason: "admin-restart" }) : null;
      sendJson(res, restart?.ok === false ? (restart.status || 400) : 200, {
        ok: restart?.ok !== false,
        restart,
        hub: hub.status(),
      });
      return true;
    }
    if (req.method === "GET" && pathname === "/admin/api/core/logs") {
      if (process.env.AMADEUS_CORE_ONLY !== "1") {
        sendJson(res, 400, { error: "core logs are only available in managed Core containers" });
        return true;
      }
      const { logPath } = corePaths();
      let text = "";
      if (fs.existsSync(logPath)) {
        try {
          const raw = fs.readFileSync(logPath, "utf8");
          text = raw.split(/\r?\n/).slice(-150).join("\n");
        } catch {}
      }
      sendJson(res, 200, { ok: true, text });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/nodes") {
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        sendJson(res, 415, { error: "нужен json" });
        return true;
      }
      const body = (await readJsonBody(req, 2048)) || {};
      sendJson(
        res,
        200,
        nodes.enrollment.admin({
          owner: body.owner,
          action: body.action,
          id: body.id,
          ...(body.origin !== undefined ? { origin: body.origin } : {}),
        })
      );
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/workspace-enrollment") {
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        sendJson(res, 415, { error: "нужен json" });
        return true;
      }
      if (!workspaces?.enrollment) {
        sendJson(res, 503, { error: "реестр сред недоступен" });
        return true;
      }
      const body = (await readJsonBody(req, 2048)) || {};
      const hasExplicitOwner =
        body.owner !== undefined && body.owner !== null && String(body.owner).trim() !== "";
      sendJson(
        res,
        200,
        workspaces.enrollment.admin({
          owner: hasExplicitOwner ? body.owner : owner,
          action: body.action,
          id: body.id,
          ...(body.origin !== undefined ? { origin: body.origin } : {}),
          allOwners: !hasExplicitOwner,
        })
      );
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/invites") {
      if (!authAccounts) {
        sendJson(res, 503, { error: "приглашения недоступны" });
        return true;
      }
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        sendJson(res, 415, { error: "нужен json" });
        return true;
      }
      const body = (await readJsonBody(req, 8192)) || {};
      const action = String(body.action || "list").trim();
      const { availableOrigins, lanEnabled: lanAllowed } = computeUserInviteOrigins(botToken);
      if (action === "list") {
        sendJson(res, 200, {
          ok: true,
          invites: authAccounts.listInvites(),
          availableOrigins,
          lanEnabled: lanAllowed,
        });
        return true;
      }
      if (action === "issue") {
        const targetOrigin = resolveUserInviteOrigin(body.origin, availableOrigins, lanAllowed);
        const ttlHours = Number(body.ttlHours);
        const ttlMs =
          Number.isFinite(ttlHours) && ttlHours >= 1 && ttlHours <= 720
            ? Math.round(ttlHours * 60 * 60 * 1000)
            : 24 * 60 * 60 * 1000;
        const issued = authAccounts.issueInvite({
          actorOwner: owner,
          preset: body.preset || {},
          ttlMs,
        });
        sendJson(res, 200, {
          ok: true,
          inviteId: issued.inviteId,
          token: issued.token,
          expiresAt: issued.expiresAt,
          origin: targetOrigin,
          invitation: `${targetOrigin}/app/#${issued.token}`,
          invites: authAccounts.listInvites(),
          availableOrigins,
          lanEnabled: lanAllowed,
        });
        return true;
      }
      if (action === "revoke") {
        authAccounts.revokeInvite(body.inviteId || body.id);
        sendJson(res, 200, {
          ok: true,
          invites: authAccounts.listInvites(),
          availableOrigins,
          lanEnabled: lanAllowed,
        });
        return true;
      }
      sendJson(res, 400, { error: "неизвестное действие" });
      return true;
    }
    if (req.method === "GET" && pathname === "/admin/api/users") {
      const [data, username] = await Promise.all([adminService.listUsers(), resolveOwnerUsername(owner)]);
      const enrichedUsers = Array.isArray(data.users)
        ? data.users.map((u) => {
            const prof = authAccounts?.getUserAuthProfile?.(u.id, { tgUsernameFallback: u.username || "" }) || null;
            return {
              ...u,
              handle: prof?.handle || "",
              username: prof?.atHandle || u.username || "",
              authMethods: prof?.methods || null,
            };
          })
        : [];
      const activeRuns = typeof chatOrchestrator?.listActiveRuns === "function" ? chatOrchestrator.listActiveRuns() : [];
      const activeByEngine = { codex: 0, agy: 0, claude: 0 };
      const activeByNode = {};
      for (const run of activeRuns) {
        const eng = run?.engine === "agy" ? "agy" : run?.engine === "claude" ? "claude" : "codex";
        activeByEngine[eng] = (activeByEngine[eng] || 0) + 1;
        const nid = String(run?.nodeId || "nd1");
        activeByNode[nid] = (activeByNode[nid] || 0) + 1;
      }
      const pendingRequests = accessRequests?.list ? accessRequests.list({ status: "pending" }) : [];
      const invites = authAccounts ? authAccounts.listInvites() : [];
      const { availableOrigins, lanEnabled: lanAllowed } = computeUserInviteOrigins(botToken);
      const summary = {
        ...(data.summary || {}),
        activeDialogs: activeRuns.length,
        activeByEngine,
        activeByNode,
        pendingRequests: pendingRequests.length,
        activeInvites: invites.filter((i) => i.status === "active").length,
      };
      sendJson(res, 200, {
        me: {
          owner,
          username,
          admin,
          isAdmin: admin,
          nodeOwner,
          ownsNode: nodeOwner,
          ownsWorkspace,
          manageBase: adminService.canManageBase(owner),
          baseOwner: adminService.baseOwner,
          baseName: nodes.access.nameOf("nd1"),
        },
        userDefaults: adminService.getUserDefaults(),
        ...data,
        users: enrichedUsers,
        invites,
        inviteOrigins: availableOrigins,
        lanEnabled: lanAllowed,
        accessRequests: pendingRequests,
        summary,
      });
      return true;
    }
    if (req.method === "GET" && pathname === "/admin/api/access-requests") {
      const pendingRequests = accessRequests?.list ? accessRequests.list({ status: "pending" }) : [];
      sendJson(res, 200, { ok: true, accessRequests: pendingRequests });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/users/access-requests/resolve") {
      const body = await readJsonBody(req);
      const { availableOrigins, lanEnabled: lanAllowed } = computeUserInviteOrigins(botToken);
      const inviteOrigin = resolveUserInviteOrigin(body?.origin, availableOrigins, lanAllowed);
      const result = await resolveAccessRequest({
        reqId: String(body?.id || "").trim(),
        decision: String(body?.decision || "").trim(),
        actorOwner: owner,
        adminService,
        accessRequests,
        authAccounts,
        inviteOrigin,
        issueInvite: Boolean(body?.issueInvite),
        botToken,
        botUsername: getBotUsername(),
        fetchImpl,
        resolveOwnerUsername,
        lookupUsernameOwner: (handle) => db?.findOwnerByTgUsername?.(handle) || "",
      });
      if (!result.ok) {
        sendJson(res, result.status || 400, {
          ok: false,
          error: result.error,
          ...(result.needsStart ? { needsStart: true } : {}),
        });
        return true;
      }
      const pendingRequests = accessRequests?.list ? accessRequests.list({ status: "pending" }) : [];
      sendJson(res, 200, {
        ...result,
        accessRequests: pendingRequests,
        ...(authAccounts ? { invites: authAccounts.listInvites() } : {}),
      });
      return true;
    }
    if (req.method === "GET" && pathname === "/admin/api/defaults") {
      sendJson(res, 200, { ok: true, userDefaults: adminService.getUserDefaults() });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/defaults") {
      const body = await readJsonBody(req);
      const userDefaults = adminService.updateUserDefaults(body || {});
      sendJson(res, 200, { ok: true, userDefaults });
      return true;
    }
    if (req.method === "GET" && pathname === "/admin/api/routing") {
      if (!routing) {
        sendJson(res, 503, { error: "роутинг недоступен" });
        return true;
      }
      const config = routing.getConfig();
      const snapshot = routing.buildSnapshot({
        owner,
        nodes,
        nodeLimitHistory,
        includeAllNodes: true,
      });
      const evaluation = routing.resolveRoute({
        owner,
        nodes,
        nodeLimitHistory,
        includeAllNodes: true,
      });
      sendJson(res, 200, { ok: true, config, snapshot, evaluation });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/routing") {
      if (!routing) {
        sendJson(res, 503, { error: "роутинг недоступен" });
        return true;
      }
      const body = (await readJsonBody(req, 128 * 1024)) || {};
      const config = routing.updateConfig(body.config || body);
      const snapshot = routing.buildSnapshot({
        owner,
        nodes,
        nodeLimitHistory,
        includeAllNodes: true,
      });
      const evaluation = routing.resolveRoute({
        owner,
        nodes,
        nodeLimitHistory,
        includeAllNodes: true,
      });
      sendJson(res, 200, { ok: true, config, snapshot, evaluation });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/users/upsert") {
      const body = await readJsonBody(req);
      if (adminService.baseOwner && (body?.agy !== undefined || body?.codex !== undefined || body?.claude !== undefined)) {
        sendJson(res, 403, { error: "доступ к движкам меняется на вкладке ноды" });
        return true;
      }
      const before = adminService.getAllowList();
      const beforeSet = new Set(before);
      const data = await adminService.addOrUpdateUser(owner, body);
      for (const id of before) {
        if (!nodes.access.active(id)) nodes.enrollment.suspend(id);
        if (workspaces?.access && !workspaces.access.active(id)) workspaces.enrollment?.suspend?.(id);
      }
      const after = adminService.getAllowList();
      authAccounts?.syncLegacyTelegramUsers?.({
        allowList: after,
        getSavedUsername: adminService.getSavedUsername,
      });
      const newlyAllowed = after.filter((id) => !beforeSet.has(id));
      if (newlyAllowed.length) {
        const actorLabel = await resolveOwnerUsername(owner);
        for (const id of newlyAllowed) {
          const resolvedReqs = accessRequests?.resolveMatchingPending
            ? accessRequests.resolveMatchingPending({
                scope: "app",
                telegramId: id,
                username: body?.username || "",
                status: "approved",
                resolvedBy: owner,
              })
            : [];
          if (botToken) {
            const tgChatId = authAccounts ? authAccounts.getTelegramIdForUser(id) : id;
            for (const reqItem of resolvedReqs) {
              await updateAccessRequestAdminMessages({
                botToken,
                accReq: reqItem,
                status: "approved",
                actorLabel,
                targetId: id,
                fetchImpl,
              }).catch(() => {});
            }
            if (tgChatId) {
              await sendAccessApproval(botToken, tgChatId, "app", fetchImpl).catch(() => {});
            }
          }
        }
      }
      sendJson(res, 200, {
        ok: true,
        ...data,
        accessRequests: accessRequests?.list ? accessRequests.list({ status: "pending" }) : [],
      });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/users/remove") {
      const body = await readJsonBody(req);
      const targetId = String(body?.id || "").trim();
      const data = await adminService.removeUser(owner, targetId);
      nodes.enrollment.revokeOwner(targetId);
      workspaces?.enrollment?.revokeOwner?.(targetId);
      authSessions?.revokeAllUserSessions?.(targetId);
      loginCodes?.revokeOwnerCodes?.(targetId);
      await disconnectOwnerRelayDevices(targetId);
      sendJson(res, 200, { ok: true, ...data });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/tokens/issue") {
      const body = await readJsonBody(req);
      const target = String(body.id || owner).trim();
      if (target !== owner && (nodes.access.owns(target) || workspaces?.access?.owns?.(target))) {
        sendJson(res, 403, { error: "владелец ноды выпускает свой токен сам" });
        return true;
      }
      const issued = adminService.issueAdminToken(target);
      sendJson(res, 200, { ok: true, ...issued });
      return true;
    }
    sendJson(res, 404, { error: "Unknown admin route" });
    return true;
  }

  return false;
}
