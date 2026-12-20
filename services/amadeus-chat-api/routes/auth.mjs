import { isValidOwner } from "../user-scope.mjs";
import {
  notifyAdminsAccessRequest,
  readJsonBody,
  resolveAccessRequest,
  sendJson,
  telegramSend,
} from "./helpers.mjs";

export async function handleAuthAndInternalRoutes({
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
  lookupUsernameOwner = null,
}) {
  // Internal relay sync: live allowlist (protected by internal key only)
  if (req.method === "GET" && pathname === "/internal/allowed-users") {
    authenticateInternalKeyOnly(req);
    sendJson(res, 200, { users: adminService.getAllowList().filter(isValidOwner) });
    return true;
  }

  // Internal 24h desktop login codes (for macOS DMG & code-based auth)
  if (req.method === "POST" && pathname === "/internal/login-code/issue") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const issued = loginCodes.issue(body.owner, body.topic);
    sendJson(res, 200, { ok: true, ...issued });
    return true;
  }

  if (req.method === "POST" && pathname === "/internal/login-code/redeem") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const redeemed = loginCodes.redeem(body.code);
    sendJson(res, 200, redeemed);
    return true;
  }

  // Unified Amadeus login via Telegram DM code (accepts @username, username, t.me/username, or numeric ID)
  if (req.method === "POST" && pathname === "/app/auth/request-code") {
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
        error: `Логин ${info.display} не найден в базе пользователей`,
      });
      return true;
    }
    const now = clock();
    const ck = `app:${info.id}`;
    const prev = codeCooldown.get(ck) || 0;
    if (now - prev < 10_000) {
      sendJson(res, 200, {
        ok: true,
        owner: info.id,
        display: info.username || info.display,
        reused: true,
        message: "Код уже отправлен в Telegram — проверь сообщения от бота",
      });
      return true;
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
        sendJson(res, 502, {
          ok: false,
          error: "Бот не смог написать тебе в ЛС. Открой @KurisuMakise17Bot в Telegram, нажми /start и попробуй снова.",
        });
        return true;
      }
    }
    codeCooldown.set(ck, now);
    sendJson(res, 200, {
      ok: true,
      owner: info.id,
      display: info.username || info.display,
    });
    return true;
  }

  // Unified access request (notifies all admins in Telegram DM with Approve/Deny inline buttons)
  if (req.method === "POST" && (pathname === "/app/auth/request-access" || pathname === "/admin/auth/request-access")) {
    authenticateInternalKeyOnly(req);
    const scope = pathname.startsWith("/admin/") ? "admin" : "app";
    const body = await readJsonBody(req);
    const info = await adminService.resolveTargetIdentity(body.target);
    if (info.parsed.kind === "invalid") {
      sendJson(res, 400, { ok: false, error: info.parsed.error });
      return true;
    }
    if (scope === "app" && info.allowed) {
      sendJson(res, 200, {
        ok: true,
        alreadyAllowed: true,
        message: "Доступ уже есть — можешь сразу запросить код входа!",
      });
      return true;
    }
    if (scope === "admin" && info.admin) {
      sendJson(res, 200, {
        ok: true,
        alreadyAllowed: true,
        message: "Права администратора уже есть — можешь сразу запросить код входа!",
      });
      return true;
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
      await notifyAdminsAccessRequest({
        botToken,
        adminService,
        accessRequests,
        accReq,
        fetchImpl,
      });
    }
    const hint = info.id
      ? "Запрос отправлен админам. Как только одобрят, бот напишет тебе в Telegram."
      : "Запрос отправлен админам. Напиши /start боту @KurisuMakise17Bot в Telegram, чтобы тебя можно было сразу одобрить и прислать код!";
    sendJson(res, 200, {
      ok: true,
      id: accReq.id,
      alreadyPending: reused,
      hasTelegramId: Boolean(info.id),
      message: reused ? "Запрос уже отправлен админам — ожидай решения." : hint,
    });
    return true;
  }

  // Internal callback endpoint: admin clicked Approve / Deny in Telegram DM
  if (req.method === "POST" && pathname === "/internal/access-request/resolve") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const result = await resolveAccessRequest({
      reqId: String(body.id || "").trim(),
      decision: String(body.decision || "").trim(),
      actorOwner: String(body.actorOwner || "").trim(),
      adminService,
      accessRequests,
      botToken,
      fetchImpl,
      resolveOwnerUsername,
      lookupUsernameOwner,
    });
    if (!result.ok) {
      sendJson(res, result.status || 400, {
        ok: false,
        error: result.error,
        ...(result.needsStart ? { needsStart: true } : {}),
      });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
