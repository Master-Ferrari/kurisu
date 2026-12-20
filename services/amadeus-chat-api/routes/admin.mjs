import { hub } from "../hub.mjs";
import { publicOrigin } from "../public-origin.mjs";
import { readJsonBody, sendAccessApproval, sendJson, telegramSend } from "./helpers.mjs";

export async function handleAdminRoutes({
  nodes,
  req,
  res,
  pathname,
  authenticateInternalKeyOnly,
  authenticateApi,
  adminService,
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
      const summary = {
        ...(data.summary || {}),
        activeDialogs: activeRuns.length,
        activeByEngine,
        activeByNode,
      };
      sendJson(res, 200, { me: { owner, username, admin, nodeOwner, manageBase: adminService.canManageBase(owner),
        baseOwner: adminService.baseOwner, baseName: nodes.access.nameOf("nd1") },
        userDefaults: adminService.getUserDefaults(), ...data, summary });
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
      if (botToken) {
        const after = adminService.getAllowList();
        for (const id of after) {
          if (!beforeSet.has(id)) {
            await sendAccessApproval(botToken, id, "app", fetchImpl).catch(() => {});
          }
        }
      }
      sendJson(res, 200, { ok: true, ...data });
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
