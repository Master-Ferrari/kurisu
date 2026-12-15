import { readJsonBody, sendJson, telegramSend } from "./helpers.mjs";

export async function handleAdminRoutes({
  nodes,
  req,
  res,
  pathname,
  authenticateInternalKeyOnly,
  authenticateApi,
  adminService,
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
    if (!info.admin) {
      sendJson(res, 403, {
        ok: false,
        code: "NOT_ADMIN",
        canRequestAccess: true,
        target: info.display,
        error: `У ${info.display} нет прав администратора Kurisu`,
      });
      return true;
    }
    const { owner: targetOwner, code } = adminService.createLoginChallengeForOwner(info.id);
    if (botToken) {
      const sent = await telegramSend(
        botToken,
        { chat_id: targetOwner, text: `🔐 <b>Код входа в Kurisu Admin:</b> <code>${code}</code>`, parse_mode: "HTML" },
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
    if (!adminService.isAdmin(owner)) {
      sendJson(res, 403, { error: "Требуются права администратора" });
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
    if (req.method === "GET" && pathname === "/admin/api/check") {
      const username = await resolveOwnerUsername(owner);
      sendJson(res, 200, { ok: true, owner, username, admin: true });
      return true;
    }
    if (req.method === "GET" && pathname === "/admin/api/users") {
      const [data, username] = await Promise.all([adminService.listUsers(), resolveOwnerUsername(owner)]);
      sendJson(res, 200, { me: { owner, username }, ...data });
      return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/users/upsert") {
      const body = await readJsonBody(req);
      const data = await adminService.addOrUpdateUser(owner, body);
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
      const issued = adminService.issueAdminToken(body.id || owner);
      sendJson(res, 200, { ok: true, ...issued });
      return true;
    }
    sendJson(res, 404, { error: "Unknown admin route" });
    return true;
  }

  return false;
}
