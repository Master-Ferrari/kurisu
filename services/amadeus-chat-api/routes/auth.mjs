import { lookupTelegramIdByUsername } from "../admin-service.mjs";
import { isValidOwner } from "../user-scope.mjs";
import { escapeTgHtml, readJsonBody, sendJson, telegramCall, telegramSend } from "./helpers.mjs";

export async function handleAuthAndInternalRoutes({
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
  lookupUsernameOwner = null,
}) {
  // Internal relay sync: live Telegram allowFrom list (protected by internal key only)
  if (req.method === "GET" && pathname === "/internal/allowed-users") {
    authenticateInternalKeyOnly(req);
    const raw =
      openclawConfig?.channels?.telegram?.allowFrom ||
      openclawConfig?.channels?.telegram?.accounts?.default?.allowFrom ||
      [];
    sendJson(res, 200, { users: [...new Set(raw.map(String).filter(isValidOwner))] });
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
    const redeemed = loginCodes.redeem(body.code, body.controllerChallenge);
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
    const issued = loginCodes.issue(info.id, 0, { controllerChallenge: botToken && /^[a-f0-9]{64}$/.test(body.controllerChallenge || '') ? body.controllerChallenge : null });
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
          { chat_id: adminId, text, parse_mode: "HTML", reply_markup: replyMarkup },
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
    const reqId = String(body.id || "").trim();
    const decision = String(body.decision || "").trim();
    const actorOwner = String(body.actorOwner || "").trim();
    if (!adminService.isAdmin(actorOwner)) {
      sendJson(res, 403, { ok: false, error: "Требуются права администратора" });
      return true;
    }
    if (decision !== "approve" && decision !== "deny") {
      sendJson(res, 400, { ok: false, error: "Invalid decision" });
      return true;
    }
    const accReq = accessRequests.get(reqId);
    if (!accReq) {
      sendJson(res, 404, { ok: false, error: "Запрос не найден или устарел" });
      return true;
    }
    if (accReq.status !== "pending") {
      sendJson(res, 200, { ok: true, alreadyResolved: true, status: accReq.status });
      return true;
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
            { chat_id: m.chatId, message_id: m.messageId, text: finalText, parse_mode: "HTML", reply_markup: { inline_keyboard: [] } },
            fetchImpl
          ).catch(() => {});
        }
      }
      sendJson(res, 200, { ok: true, status: "denied" });
      return true;
    }

    let targetId = accReq.telegramId;
    if (!targetId && accReq.username) {
      targetId = lookupUsernameOwner?.(accReq.username) || lookupTelegramIdByUsername(openclawDir, accReq.username) || "";
    }
    if (!targetId) {
      sendJson(res, 409, {
        ok: false,
        needsStart: true,
        error: `ID для ${accReq.username || accReq.rawTarget} пока не найден — пользователь ещё не писал /start боту @KurisuMakise17Bot. Как только напишет, нажми «Одобрить» ещё раз или добавь его ID вручную в Kurisu Admin.`,
      });
      return true;
    }

    await adminService.addOrUpdateUser(actorOwner, {
      id: targetId,
      username: accReq.username || "",
      allowed: true,
      ...(accReq.scope === "admin" ? { admin: true } : {}),
    });
    accessRequests.markResolved(accReq.id, { status: "approved", resolvedBy: actorOwner, telegramId: targetId });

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
          { chat_id: m.chatId, message_id: m.messageId, text: finalText, parse_mode: "HTML", reply_markup: { inline_keyboard: [] } },
          fetchImpl
        ).catch(() => {});
      }
      const userMsg =
        accReq.scope === "admin"
          ? "✅ Права администратора Kurisu Admin одобрены! Вернись на сайт и запроси код для входа."
          : "✅ Доступ в Amadeus одобрен! Вернись в приложение и запроси код для входа.";
      await telegramSend(botToken, { chat_id: targetId, text: userMsg }, fetchImpl).catch(() => {});
    }
    sendJson(res, 200, { ok: true, status: "approved", owner: targetId });
    return true;
  }

  return false;
}
