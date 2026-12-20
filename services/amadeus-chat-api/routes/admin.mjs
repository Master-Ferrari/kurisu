import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hub } from "../hub.mjs";
import { publicOrigin } from "../public-origin.mjs";
import {
  readJsonBody,
  resolveAccessRequest,
  sendAccessApproval,
  sendJson,
  telegramSend,
  updateAccessRequestAdminMessages,
} from "./helpers.mjs";

const DOMAIN_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const BOT_TOKEN_RE = /^[0-9]{5,15}:[A-Za-z0-9_-]{20,}$/;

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

function readCoreSettings(botTokenEnv) {
  const supported = process.env.AMADEUS_CORE_ONLY === "1";
  const { settingsPath, tokenPath } = corePaths();
  let saved = {};
  if (supported && fs.existsSync(settingsPath)) {
    try { saved = JSON.parse(fs.readFileSync(settingsPath, "utf8")) || {}; } catch {}
  }
  let rawDomain = String(saved.domain || "").trim().toLowerCase();
  if (!rawDomain) {
    try { rawDomain = new URL(publicOrigin()).hostname.toLowerCase(); } catch { rawDomain = ""; }
  }
  const poll = typeof saved.poll === "boolean" ? saved.poll : process.env.AMADEUS_TG_POLLER === "1";
  let token = String(botTokenEnv || "").trim();
  if (supported && fs.existsSync(tokenPath)) {
    try { token = fs.readFileSync(tokenPath, "utf8").trim(); } catch {}
  }
  return {
    supported,
    domain: rawDomain,
    adminId: String(process.env.AMADEUS_ADMIN_ID || ""),
    poll,
    botConfigured: Boolean(token),
    botMasked: maskBotToken(token),
  };
}

export async function handleAdminRoutes({
  nodes,
  db = null,
  req,
  res,
  pathname,
  authenticateInternalKeyOnly,
  authenticateApi,
  adminService,
  accessRequests = null,
  chatOrchestrator = null,
  nodeLimitHistory = null,
  safeRestart = null,
  notifyCoreAdmin = null,
  botToken,
  fetchImpl,
  resolveOwnerUsername,
}) {
  if (req.method === "POST" && pathname === "/admin/auth/login-token") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const verifiedOwner = adminService.verifyAdminToken(body.token);
    sendJson(res, 200, { ok: true, owner: verifiedOwner });
    return true;
  }

  if (req.method === "POST" && pathname === "/admin/auth/request-code") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const info = await adminService.resolveTargetIdentity(body.target);
    if (info.parsed.kind === "invalid") {
      sendJson(res, 400, { ok: false, error: info.parsed.error });
      return true;
    }
    if (!info.allowed) {
      sendJson(res, 404, {
        ok: false,
        code: "NOT_FOUND",
        canRequestAccess: true,
        target: info.display,
        error: `Логин ${info.display} не найден в базе`,
      });
      return true;
    }
    if (!info.admin && !nodes.access.owns(info.id)) {
      sendJson(res, 403, {
        ok: false,
        code: "NOT_ADMIN",
        canRequestAccess: true,
        target: info.display,
        error: "нет доступа к панели управления",
      });
      return true;
    }
    const { owner: targetOwner, code } = adminService.createLoginChallengeForOwner(info.id);
    if (botToken) {
      const sent = await telegramSend(
        botToken,
        { chat_id: targetOwner, text: `🔐 <b>Вход в панель Kurisu</b> <code>${code}</code>`, parse_mode: "HTML" },
        fetchImpl
      ).catch(() => null);
      if (!sent) {
        sendJson(res, 502, {
          ok: false,
          error: "Бот не смог написать тебе в ЛС. Открой @KurisuMakise17Bot в Telegram, нажми /start и попробуй снова.",
        });
        return true;
      }
    }
    sendJson(res, 200, { ok: true, owner: targetOwner, display: info.username || info.display });
    return true;
  }

  if (req.method === "POST" && pathname === "/admin/auth/verify-code") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const info = await adminService.resolveTargetIdentity(body.target);
    const verifiedOwner = info.id
      ? adminService.verifyLoginChallengeForOwner(info.id, body.code)
      : adminService.verifyLoginChallenge(body.target, body.code);
    sendJson(res, 200, { ok: true, owner: verifiedOwner });
    return true;
  }

  if (pathname.startsWith("/admin/api/")) {
    const owner = authenticateApi(req);
    const admin = adminService.isAdmin(owner);
    const nodeOwner = nodes.access.owns(owner);
    if (req.method === "GET" && pathname === "/admin/api/check" && (admin || nodeOwner)) {
      const username = await resolveOwnerUsername(owner);
      sendJson(res, 200, { ok: true, owner, username, admin, nodeOwner });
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
        const prep = await hub.prepareCoreUpdate();
        if (typeof notifyCoreAdmin === "function") {
          const origin = publicOrigin();
          await notifyCoreAdmin([
            `Amadeus Core update started: v${prep.currentVersion} -> v${prep.targetVersion}.`,
            "",
            `Admin panel: ${origin}/app/admin/`,
          ].join("\n")).catch(() => {});
        }
        const restart = safeRestart
          ? safeRestart.request({ mode: "fast", reason: `core-update-v${prep.targetVersion}` })
          : null;
        sendJson(res, 200, {
          ok: true,
          ...prep,
          restart,
          hub: hub.status(),
        });
        return true;
      }
      sendJson(res, 400, { error: "invalid action" });
      return true;
    }
    if (req.method === "GET" && pathname === "/admin/api/backup/db") {
      if (!db || typeof db.createBackupSnapshot !== "function") {
        sendJson(res, 503, { error: "database backup unavailable" });
        return true;
      }
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-db-backup-"));
      try {
        const snapPath = path.join(tmpDir, "amadeus.db");
        db.createBackupSnapshot(snapPath);
        const bytes = fs.readFileSync(snapPath);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        res.writeHead(200, {
          "Content-Type": "application/vnd.sqlite3",
          "Content-Disposition": `attachment; filename="amadeus-backup-${stamp}.db"`,
          "Content-Length": String(bytes.length),
          "Cache-Control": "no-store",
        });
        res.end(bytes);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
      return true;
    }
    if (pathname === "/admin/api/core/settings" && ["GET", "POST"].includes(req.method)) {
      if (req.method === "GET") {
        sendJson(res, 200, {
          ...readCoreSettings(botToken),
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
      const body = (await readJsonBody(req, 4096)) || {};
      const current = readCoreSettings(botToken);
      const { settingsPath, tokenPath } = corePaths();
      let nextDomain = current.domain;
      let nextPoll = current.poll;
      let changed = false;

      if (body.domain !== undefined) {
        const d = String(body.domain || "").trim().toLowerCase();
        if (d.length > 253 || !DOMAIN_RE.test(d)) {
          sendJson(res, 400, { error: "неверный домен core (укажи только хост, например core.example.org)" });
          return true;
        }
        if (d !== current.domain) changed = true;
        nextDomain = d;
      }
      if (body.poll !== undefined) {
        if (typeof body.poll !== "boolean") {
          sendJson(res, 400, { error: "invalid poll value" });
          return true;
        }
        if (body.poll !== current.poll) changed = true;
        nextPoll = body.poll;
      }
      let tokenChanged = false;
      if (body.botToken !== undefined) {
        const tok = String(body.botToken || "").trim();
        if (tok) {
          if (!BOT_TOKEN_RE.test(tok)) {
            sendJson(res, 400, { error: "неверный формат токена бота (<digits>:<secret>)" });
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
      fs.writeFileSync(settingsPath + ".tmp", JSON.stringify({ domain: nextDomain, poll: nextPoll }), { mode: 0o600 });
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
      const body = (await readJsonBody(req, 1024)) || {};
      const current = readCoreSettings(botToken);
      const domain = String(body.domain || current.domain || "").trim().toLowerCase();
      if (!domain || domain.length > 253 || !DOMAIN_RE.test(domain)) {
        sendJson(res, 400, { error: "неверный домен core" });
        return true;
      }
      try {
        const resp = await fetchImpl(`https://${domain}/app/`, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        });
        sendJson(res, 200, {
          ok: true,
          domain,
          reachable: resp.status >= 200 && resp.status < 400,
          status: resp.status,
          error: "",
        });
      } catch (err) {
        sendJson(res, 200, {
          ok: true,
          domain,
          reachable: false,
          status: 0,
          error: err?.cause?.code || err?.name || "unreachable",
        });
      }
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/core/restart") {
      if (process.env.AMADEUS_CORE_ONLY !== "1") {
        sendJson(res, 400, { error: "core restart is only available in managed Core containers" });
        return true;
      }
      hub.requestRestartMarker();
      const restart = safeRestart ? safeRestart.request({ mode: "fast", reason: "admin-restart" }) : null;
      sendJson(res, 200, { ok: true, restart });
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
      sendJson(res, 200, nodes.enrollment.admin((await readJsonBody(req, 2048)) || {}));
      return true;
    }
    if (req.method === "GET" && pathname === "/admin/api/users") {
      const [data, username] = await Promise.all([adminService.listUsers(), resolveOwnerUsername(owner)]);
      const activeRuns = typeof chatOrchestrator?.listActiveRuns === "function" ? chatOrchestrator.listActiveRuns() : [];
      const activeByEngine = { codex: 0, agy: 0 };
      const activeByNode = {};
      for (const run of activeRuns) {
        const eng = run?.engine === "agy" ? "agy" : "codex";
        activeByEngine[eng] = (activeByEngine[eng] || 0) + 1;
        const nid = String(run?.nodeId || "nd1");
        activeByNode[nid] = (activeByNode[nid] || 0) + 1;
      }
      const pendingRequests = accessRequests?.list ? accessRequests.list({ status: "pending" }) : [];
      const summary = {
        ...(data.summary || {}),
        activeDialogs: activeRuns.length,
        activeByEngine,
        activeByNode,
        pendingRequests: pendingRequests.length,
      };
      sendJson(res, 200, { me: { owner, username, admin, nodeOwner, manageBase: adminService.canManageBase(owner),
        baseOwner: adminService.baseOwner, baseName: nodes.access.nameOf("nd1") },
        userDefaults: adminService.getUserDefaults(), ...data, accessRequests: pendingRequests, summary });
      return true;
    }
    if (req.method === "GET" && pathname === "/admin/api/access-requests") {
      const pendingRequests = accessRequests?.list ? accessRequests.list({ status: "pending" }) : [];
      sendJson(res, 200, { ok: true, accessRequests: pendingRequests });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/users/access-requests/resolve") {
      const body = await readJsonBody(req);
      const result = await resolveAccessRequest({
        reqId: String(body?.id || "").trim(),
        decision: String(body?.decision || "").trim(),
        actorOwner: owner,
        adminService,
        accessRequests,
        botToken,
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
      sendJson(res, 200, { ...result, accessRequests: pendingRequests });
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
    if (req.method === "POST" && pathname === "/admin/api/users/upsert") {
      const body = await readJsonBody(req);
      if (adminService.baseOwner && (body?.agy !== undefined || body?.codex !== undefined)) {
        sendJson(res, 403, { error: "доступ к движкам меняется на вкладке ноды" });
        return true;
      }
      const before = adminService.getAllowList();
      const beforeSet = new Set(before);
      const data = await adminService.addOrUpdateUser(owner, body);
      for (const id of before) if (!nodes.access.active(id)) nodes.enrollment.suspend(id);
      const after = adminService.getAllowList();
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
            await sendAccessApproval(botToken, id, "app", fetchImpl).catch(() => {});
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
      const data = await adminService.removeUser(owner, body.id);
      nodes.enrollment.revokeOwner(String(body.id).trim());
      sendJson(res, 200, { ok: true, ...data });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/tokens/issue") {
      const body = await readJsonBody(req);
      const target = String(body.id || owner).trim();
      if (target !== owner && nodes.access.owns(target)) {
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
