import { maskEmailForDisplay, parseHandleSyntax } from "../auth-accounts.mjs";
import { sendAuthNoticeEmail, sendLoginCodeEmail } from "../email-sender.mjs";
import { publicOrigin } from "../public-origin.mjs";
import { getClientIp } from "../rate-limiter.mjs";
import { isValidOwner } from "../user-scope.mjs";
import {
  notifyAdminsAccessRequest,
  pilotCall,
  readJsonBody,
  resolveAccessRequest,
  sendJson,
  telegramSend,
} from "./helpers.mjs";

function enforceLimit(rateLimiter, res, key, opts, message = "слишком много запросов — попробуй чуть позже") {
  if (!rateLimiter) return true;
  const chk = rateLimiter.consume(key, opts);
  if (chk.allowed) return true;
  res.setHeader("Retry-After", String(chk.retryAfterSec));
  sendJson(res, 429, {
    ok: false,
    retryAfterSec: chk.retryAfterSec,
    error: `${message} (${chk.retryAfterSec} сек)`,
  });
  return false;
}

function formatBotHint(botUsername) {
  const clean = String(botUsername || "").trim().replace(/^@+/, "");
  return clean ? `@${clean}` : "боту этого Core";
}

export async function disconnectOwnerRelayDevices(owner) {
  if (process.env.AMADEUS_CORE_ONLY !== "1" || !process.env.KURISU_CONTROL_KEY) return;
  try {
    await fetch("http://127.0.0.1:24782/sessions/disconnect-owner", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(4000),
      headers: {
        authorization: "Bearer " + process.env.KURISU_CONTROL_KEY,
        "content-type": "application/json",
      },
      body: JSON.stringify({ user: String(owner) }),
    });
  } catch {}
}

export function buildAuthConfigPayload({
  scope = "app",
  authAccounts,
  adminService,
  botToken = "",
  botUsername = "",
  emailSettings = null,
}) {
  const cleanBot = String(botUsername || "").trim().replace(/^@+/, "");
  const tgEnabled = Boolean(String(botToken || "").trim());
  const emailEnabled = Boolean(emailSettings?.isConfigured?.());
  return {
    ok: true,
    coreId: authAccounts?.coreId || "",
    scope: scope === "admin" ? "admin" : scope === "page" ? "page" : "app",
    methods: {
      totp: { enabled: true },
      telegram: {
        enabled: tgEnabled,
        botUsername: tgEnabled && cleanBot ? cleanBot : "",
      },
      email: { enabled: emailEnabled },
    },
    canRequestAccess: true,
    needsBootstrap: adminService ? adminService.getAllowList().length === 0 : false,
  };
}

export async function handleAuthAndInternalRoutes({
  req,
  res,
  pathname,
  urlObj = null,
  authenticateInternalKeyOnly,
  adminService,
  authAccounts = null,
  authSessions = null,
  emailSettings = null,
  rateLimiter = null,
  canAccessAdminPanel = (uid) => adminService.isAdmin(uid),
  loginCodes,
  accessRequests,
  codeCooldown,
  clock,
  botToken,
  getBotUsername = () => "",
  fetchImpl,
  resolveOwnerUsername,
  lookupUsernameOwner = null,
}) {
  const clientIp = getClientIp(req);
  const userAgent = String(req.headers["x-amadeus-user-agent"] || req.headers["user-agent"] || "");

  // Internal relay sync: live allowlist + session revocations (protected by internal key only)
  if (req.method === "GET" && pathname === "/internal/allowed-users") {
    authenticateInternalKeyOnly(req);
    sendJson(res, 200, {
      ok: true,
      authoritative: true,
      users: adminService.getAllowList().filter(isValidOwner),
      ...(authSessions ? { revocations: authSessions.getRevocationSnapshot() } : {}),
    });
    return true;
  }

  // Internal login code issuance (for handoff & internal automation)
  if (req.method === "POST" && pathname === "/internal/login-code/issue") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const issued = loginCodes.issue(body.owner, body.topic, {
      ...(body.ttlMs ? { ttlMs: body.ttlMs } : {}),
      ...(body.kind ? { kind: body.kind } : {}),
    });
    sendJson(res, 200, { ok: true, ...issued });
    return true;
  }

  if (req.method === "POST" && pathname === "/internal/login-code/redeem") {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `redeem-ip:${clientIp}`, { limit: 12, windowMs: 5 * 60_000 }, "слишком много попыток ввода кода")) {
      return true;
    }
    const body = await readJsonBody(req);
    let targetOwner = "";
    if (body?.target) {
      targetOwner =
        authAccounts?.findUserIdByHandle?.(body.target) ||
        (await adminService.resolveTargetIdentity(body.target))?.id ||
        "";
    }
    const redeemed = loginCodes.redeem(body.code, { targetOwner });
    const sessScope = body?.scope === "page" ? "page" : "app";
    const sess = authSessions
      ? authSessions.createSession({
          userId: redeemed.owner,
          scope: sessScope,
          method: redeemed.method || "telegram",
          userAgent,
          ip: clientIp,
        })
      : null;
    sendJson(res, 200, {
      ...redeemed,
      ...(sess ? { sessionId: sess.sessionId, slotNum: sess.slotNum } : {}),
    });
    return true;
  }

  if (req.method === "POST" && pathname === "/internal/auth/issue-session") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    if (!authSessions) {
      sendJson(res, 200, { ok: true, sessionId: "0", slotNum: 0 });
      return true;
    }
    const sess = authSessions.createSession({
      userId: body.owner,
      scope: body.scope || "app",
      method: body.method || "",
      userAgent,
      ip: clientIp,
    });
    sendJson(res, 200, { ok: true, sessionId: sess.sessionId, slotNum: sess.slotNum });
    return true;
  }

  if (req.method === "POST" && pathname === "/internal/auth/verify-invite-slot") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const owner = String(body?.owner || "").trim();
    const slotNum = Number(body?.slotNum);
    const allowed = adminService.getAllowList().includes(owner);
    const valid =
      allowed &&
      (authSessions ? authSessions.validateInviteSlot({ userId: owner, slotNum }) : true);
    if (!valid) {
      sendJson(res, 403, { ok: false, error: "сессия инвайта недействительна или отозвана" });
      return true;
    }
    const rec = authSessions?.getSessionBySlot?.(owner, slotNum) || null;
    sendJson(res, 200, { ok: true, owner, sessionId: rec?.sessionId || "0" });
    return true;
  }

  if (req.method === "POST" && pathname === "/internal/auth/logout") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    if (authSessions && body?.owner && body?.sessionId) {
      authSessions.revokeSession(body.owner, body.sessionId);
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  // Internal first-owner bootstrap invite (for Telegram-free Core installation)
  if (req.method === "POST" && pathname === "/internal/auth/bootstrap-invite") {
    authenticateInternalKeyOnly(req);
    if (!authAccounts) {
      sendJson(res, 503, { ok: false, error: "реестр аккаунтов недоступен" });
      return true;
    }
    const body = await readJsonBody(req);
    const ttlMs = Number(body?.ttlMs) > 0 ? Number(body.ttlMs) : 24 * 60 * 60 * 1000;
    const issued = authAccounts.issueInvite({
      actorOwner: "system",
      preset: {
        admin: true,
        exec: true,
        codex: true,
        agy: true,
        claude: true,
        bootstrapOwner: true,
        note: typeof body?.note === "string" && body.note.trim() ? body.note.trim() : "владелец",
      },
      ttlMs,
    });
    const baseOrigin = String(body?.origin || publicOrigin()).replace(/\/+$/, "");
    sendJson(res, 200, {
      ok: true,
      inviteId: issued.inviteId,
      token: issued.token,
      expiresAt: issued.expiresAt,
      invitation: `${baseOrigin}/app/#${issued.token}`,
    });
    return true;
  }

  // Public pre-auth capabilities & active login methods contract
  if (req.method === "GET" && (pathname === "/app/auth/config" || pathname === "/admin/auth/config")) {
    authenticateInternalKeyOnly(req);
    const scope =
      urlObj?.searchParams?.get("scope") ||
      (pathname.startsWith("/admin/") ? "admin" : "app");
    sendJson(
      res,
      200,
      buildAuthConfigPayload({
        scope,
        authAccounts,
        adminService,
        botToken,
        botUsername: getBotUsername(),
        emailSettings,
      })
    );
    return true;
  }

  function mintAuthenticatedResponse(userId, { scope = "app", method = "", extra = {} } = {}) {
    const effectiveScope = scope === "admin" ? "admin" : scope === "page" ? "page" : "app";
    const sess = authSessions
      ? authSessions.createSession({
          userId,
          scope: effectiveScope,
          method,
          userAgent,
          ip: clientIp,
        })
      : { sessionId: "0", slotNum: 0 };
    const handoff =
      effectiveScope === "app" && loginCodes
        ? loginCodes.issue(userId, sess.slotNum || 0, { kind: "handoff", method }).code
        : "";
    const handle = authAccounts?.getHandle?.(userId) || "";
    return {
      ok: true,
      owner: userId,
      ...(handle ? { handle, display: `@${handle}` } : {}),
      ...(handoff ? { handoffCode: handoff } : {}),
      ...extra,
      _setSession: {
        owner: userId,
        sessionId: sess.sessionId,
        slotNum: sess.slotNum,
        issueInvite: effectiveScope === "app",
      },
    };
  }

  async function resolveUserByInput(rawTarget) {
    const raw = String(rawTarget || "").trim();
    if (!raw) {
      return { ok: false, error: "введи ник или @username" };
    }
    // 1. Check Amadeus handle (ник) first
    const byHandle = authAccounts?.findUserIdByHandle?.(raw);
    if (byHandle) {
      const handle = authAccounts.getHandle(byHandle);
      const allowed = adminService.getAllowList().includes(byHandle);
      const admin = allowed && adminService.isAdmin(byHandle);
      return {
        ok: true,
        id: byHandle,
        handle,
        display: handle ? `@${handle}` : raw,
        allowed,
        admin,
      };
    }
    // 2. Check linked Telegram ID if numeric
    const stripped = raw.replace(/^@+/, "");
    if (/^[1-9]\d{4,14}$/.test(stripped)) {
      const byTg = authAccounts?.findUserIdByTelegramId?.(stripped);
      if (byTg) {
        const handle = authAccounts.getHandle(byTg);
        const allowed = adminService.getAllowList().includes(byTg);
        const admin = allowed && adminService.isAdmin(byTg);
        return {
          ok: true,
          id: byTg,
          handle,
          display: handle ? `@${handle}` : stripped,
          allowed,
          admin,
        };
      }
    }
    // 3. Fallback to Telegram username / ID resolution
    const info = await adminService.resolveTargetIdentity(raw);
    if (info.parsed.kind === "invalid") {
      return { ok: false, error: "введи ник (или @username Telegram)" };
    }
    let resolvedId = info.id;
    if (resolvedId) {
      const mapped = authAccounts?.findUserIdByTelegramId?.(resolvedId);
      if (mapped) resolvedId = mapped;
    }
    const allowed = Boolean(resolvedId && adminService.getAllowList().includes(resolvedId));
    const admin = Boolean(resolvedId && allowed && adminService.isAdmin(resolvedId));
    const handle = resolvedId ? authAccounts?.getHandle?.(resolvedId) || "" : "";
    return {
      ok: true,
      id: resolvedId,
      telegramCandidateId: info.id,
      username: info.username,
      handle,
      display: handle ? `@${handle}` : info.username || info.display,
      allowed,
      admin,
    };
  }

  // Unified Amadeus login via Telegram DM code (accepts ник, @username, t.me/username, or numeric ID)
  if (req.method === "POST" && pathname === "/app/auth/request-code") {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `tg-req-ip:${clientIp}`, { limit: 12, windowMs: 5 * 60_000 })) {
      return true;
    }
    if (!botToken) {
      sendJson(res, 503, {
        ok: false,
        error: "вход через Telegram не настроен на этом Core — выбери другой способ входа",
      });
      return true;
    }
    const body = await readJsonBody(req);
    const info = await resolveUserByInput(body.target);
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
    const tgChatId = authAccounts
      ? authAccounts.getTelegramIdForUser(info.id)
      : info.id;
    if (!tgChatId) {
      sendJson(res, 400, {
        ok: false,
        error: "к этому аккаунту не привязан Telegram — войди через аутентификатор или почту",
      });
      return true;
    }
    const now = clock();
    const ck = `app:${info.id}`;
    const prev = codeCooldown.get(ck) || 0;
    if (now - prev < 30_000) {
      sendJson(res, 200, {
        ok: true,
        display: info.display,
        reused: true,
        message: "код уже отправлен в Telegram — проверь сообщения от бота",
      });
      return true;
    }
    const issued = loginCodes.issue(info.id, 0, { method: "telegram" });
    const sent = await telegramSend(
      botToken,
      {
        chat_id: tgChatId,
        text: `🔑 <b>Код для входа в Amadeus:</b> <code>${issued.code}</code>`,
        parse_mode: "HTML",
      },
      fetchImpl
    ).catch(() => null);
    if (!sent) {
      const botHint = formatBotHint(getBotUsername());
      sendJson(res, 502, {
        ok: false,
        error: `бот не смог написать в ЛС — открой ${botHint} в Telegram, нажми /start и попробуй снова`,
      });
      return true;
    }
    codeCooldown.set(ck, now);
    sendJson(res, 200, {
      ok: true,
      display: info.display,
    });
    return true;
  }

  // Authenticator (TOTP) login: ник + 6-значный код
  if (req.method === "POST" && (pathname === "/app/auth/login-totp" || pathname === "/admin/auth/login-totp")) {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `totp-ip:${clientIp}`, { limit: 15, windowMs: 5 * 60_000 }, "слишком много попыток входа")) {
      return true;
    }
    if (!authAccounts) {
      sendJson(res, 503, { ok: false, error: "аутентификатор недоступен" });
      return true;
    }
    const body = await readJsonBody(req);
    const scope = pathname.startsWith("/admin/") ? "admin" : body?.scope === "page" ? "page" : "app";
    const rawHandle = String(body?.handle || body?.target || "").trim();
    if (!rawHandle) {
      sendJson(res, 400, { ok: false, error: "введи ник" });
      return true;
    }
    if (!String(body?.code || "").trim()) {
      sendJson(res, 400, { ok: false, error: "введи 6-значный код из аутентификатора" });
      return true;
    }
    const userId = authAccounts.findUserIdByHandle(rawHandle);
    if (!userId || !adminService.getAllowList().includes(userId)) {
      sendJson(res, 401, { ok: false, error: "неверный ник или код из аутентификатора" });
      return true;
    }
    authAccounts.verifyUserTotp(userId, body.code);
    if (scope === "admin" && !canAccessAdminPanel(userId)) {
      sendJson(res, 403, { ok: false, code: "NOT_ADMIN", error: "нет доступа к панели управления" });
      return true;
    }
    sendJson(res, 200, mintAuthenticatedResponse(userId, { scope, method: "totp" }));
    return true;
  }

  // Recovery code login: ник + одноразовый резервный код
  if (req.method === "POST" && (pathname === "/app/auth/login-recovery" || pathname === "/admin/auth/login-recovery")) {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `recovery-ip:${clientIp}`, { limit: 10, windowMs: 10 * 60_000 }, "слишком много попыток входа")) {
      return true;
    }
    if (!authAccounts) {
      sendJson(res, 503, { ok: false, error: "резервные коды недоступны" });
      return true;
    }
    const body = await readJsonBody(req);
    const scope = pathname.startsWith("/admin/") ? "admin" : body?.scope === "page" ? "page" : "app";
    const rawHandle = String(body?.handle || body?.target || "").trim();
    if (!rawHandle || !String(body?.code || "").trim()) {
      sendJson(res, 400, { ok: false, error: "введи ник и резервный код" });
      return true;
    }
    const userId = authAccounts.findUserIdByHandle(rawHandle);
    if (!userId || !adminService.getAllowList().includes(userId)) {
      sendJson(res, 401, { ok: false, error: "неверный ник или резервный код" });
      return true;
    }
    const verified = authAccounts.verifyUserRecoveryCode(userId, body.code);
    if (scope === "admin" && !canAccessAdminPanel(userId)) {
      sendJson(res, 403, { ok: false, code: "NOT_ADMIN", error: "нет доступа к панели управления" });
      return true;
    }
    sendJson(
      res,
      200,
      mintAuthenticatedResponse(userId, {
        scope,
        method: "recovery",
        extra: { remainingRecoveryCodes: verified.remainingRecoveryCodes },
      })
    );
    return true;
  }

  // Email login step 1: request one-time code to email (accepts email OR ник)
  if (req.method === "POST" && (pathname === "/app/auth/email/request-code" || pathname === "/admin/auth/email/request-code")) {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `email-req-ip:${clientIp}`, { limit: 8, windowMs: 10 * 60_000 }, "слишком много запросов писем")) {
      return true;
    }
    if (!authAccounts || !emailSettings?.isConfigured?.()) {
      sendJson(res, 503, { ok: false, error: "отправка почты не настроена на этом Core" });
      return true;
    }
    const body = await readJsonBody(req);
    const scope = pathname.startsWith("/admin/") ? "admin" : body?.scope === "page" ? "page" : "app";
    const rawTarget = String(body?.target || body?.email || "").trim();
    if (!rawTarget) {
      sendJson(res, 400, { ok: false, error: "введи почту или ник" });
      return true;
    }
    const targetKey = `email:${scope}:${rawTarget.toLowerCase()}`;
    const now = clock();
    const prev = codeCooldown.get(targetKey) || 0;
    if (now - prev < 60_000) {
      const waitSec = Math.max(1, Math.ceil((60_000 - (now - prev)) / 1000));
      sendJson(res, 429, { ok: false, error: `повторно отправить код можно через ${waitSec} сек` });
      return true;
    }

    const allowSet = new Set(adminService.getAllowList());
    const started = authAccounts.startEmailLogin(rawTarget, {
      isAllowedUser: (uid) => allowSet.has(uid) && (scope !== "admin" || canAccessAdminPanel(uid)),
    });

    if (!started.found) {
      if (started.lookedUpByEmail) {
        // Uniform neutral response to prevent email address enumeration
        codeCooldown.set(targetKey, now);
        sendJson(res, 200, {
          ok: true,
          challengeId: "ch_000000000000000000000000",
          maskedEmail: maskEmailForDisplay(rawTarget),
          message: "если эта почта привязана к аккаунту, мы отправили на неё код",
        });
        return true;
      }
      const handleOwner = authAccounts.findUserIdByHandle(rawTarget);
      if (handleOwner && allowSet.has(handleOwner)) {
        sendJson(res, 400, {
          ok: false,
          error: "к этому нику не привязана почта — выбери другой способ входа",
        });
        return true;
      }
      sendJson(res, 404, {
        ok: false,
        code: "NOT_FOUND",
        canRequestAccess: true,
        target: rawTarget,
        error: "аккаунт с таким ником не найден",
      });
      return true;
    }

    await sendLoginCodeEmail(
      emailSettings.getConfig(),
      {
        to: started.email,
        code: started.code,
        handle: started.handle,
        coreOrigin: publicOrigin(),
        ttlMinutes: 10,
      },
      { fetchImpl }
    );
    codeCooldown.set(targetKey, now);
    sendJson(res, 200, {
      ok: true,
      challengeId: started.challengeId,
      maskedEmail: started.maskedEmail,
      message: `код отправлен на ${started.maskedEmail}`,
    });
    return true;
  }

  // Email login step 2: verify one-time email code
  if (req.method === "POST" && (pathname === "/app/auth/email/verify-code" || pathname === "/admin/auth/email/verify-code")) {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `email-ver-ip:${clientIp}`, { limit: 15, windowMs: 5 * 60_000 }, "слишком много попыток ввода кода")) {
      return true;
    }
    if (!authAccounts) {
      sendJson(res, 503, { ok: false, error: "вход по почте недоступен" });
      return true;
    }
    const body = await readJsonBody(req);
    const scope = pathname.startsWith("/admin/") ? "admin" : body?.scope === "page" ? "page" : "app";
    const cid = String(body?.challengeId || "").trim();
    if (cid === "ch_000000000000000000000000") {
      sendJson(res, 401, { ok: false, error: "неверный или устаревший код" });
      return true;
    }
    const allowSet = new Set(adminService.getAllowList());
    const verified = authAccounts.verifyEmailLogin({
      challengeId: cid,
      code: body?.code,
      isAllowedUser: (uid) => allowSet.has(uid) && (scope !== "admin" || canAccessAdminPanel(uid)),
    });
    sendJson(res, 200, mintAuthenticatedResponse(verified.userId, { scope, method: "email" }));
    return true;
  }

  // --- Invite Onboarding (#inv_<token>) ---

  if (req.method === "POST" && pathname === "/app/auth/invite/inspect") {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `inv-insp-ip:${clientIp}`, { limit: 25, windowMs: 5 * 60_000 })) {
      return true;
    }
    if (!authAccounts) {
      sendJson(res, 503, { ok: false, error: "приглашения недоступны" });
      return true;
    }
    const body = await readJsonBody(req);
    const info = authAccounts.inspectInvite(body?.token);
    const cfg = buildAuthConfigPayload({
      scope: "app",
      authAccounts,
      adminService,
      botToken,
      botUsername: getBotUsername(),
      emailSettings,
    });
    sendJson(res, 200, { ...info, methods: cfg.methods, coreId: cfg.coreId });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/auth/invite/totp-prepare") {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `inv-totp-ip:${clientIp}`, { limit: 15, windowMs: 5 * 60_000 })) {
      return true;
    }
    const body = await readJsonBody(req);
    const prep = authAccounts.prepareInviteTotp({
      token: body?.token,
      handle: body?.handle,
    });
    sendJson(res, 200, prep);
    return true;
  }

  if (req.method === "POST" && pathname === "/app/auth/invite/totp-complete") {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `inv-done-ip:${clientIp}`, { limit: 15, windowMs: 5 * 60_000 })) {
      return true;
    }
    const body = await readJsonBody(req);
    const done = authAccounts.completeInviteTotp({
      token: body?.token,
      handle: body?.handle,
      code: body?.code,
      existingIdsSet: new Set(adminService.getAllowList()),
    });
    adminService.registerInvitedUser(done.userId, {
      handle: done.handle,
      preset: done.preset,
    });
    sendJson(
      res,
      200,
      mintAuthenticatedResponse(done.userId, {
        scope: "app",
        method: "totp",
        extra: { recoveryCodes: done.recoveryCodes },
      })
    );
    return true;
  }

  if (req.method === "POST" && pathname === "/app/auth/invite/email-start") {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `inv-email-ip:${clientIp}`, { limit: 8, windowMs: 10 * 60_000 })) {
      return true;
    }
    if (!emailSettings?.isConfigured?.()) {
      sendJson(res, 503, { ok: false, error: "отправка почты не настроена на этом Core" });
      return true;
    }
    const body = await readJsonBody(req);
    const started = authAccounts.startInviteEmail({
      token: body?.token,
      handle: body?.handle,
      email: body?.email,
    });
    await sendLoginCodeEmail(
      emailSettings.getConfig(),
      {
        to: started.email,
        code: started.code,
        handle: started.handle,
        coreOrigin: publicOrigin(),
        ttlMinutes: 10,
      },
      { fetchImpl }
    );
    sendJson(res, 200, {
      ok: true,
      challengeId: started.challengeId,
      handle: started.handle,
      maskedEmail: maskEmailForDisplay(started.email),
    });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/auth/invite/telegram-start") {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `inv-tg-ip:${clientIp}`, { limit: 10, windowMs: 5 * 60_000 })) {
      return true;
    }
    if (!botToken) {
      sendJson(res, 503, { ok: false, error: "Telegram-бот не подключён на этом Core" });
      return true;
    }
    const body = await readJsonBody(req);
    authAccounts.validateHandleAvailable(body?.handle);
    const tgInfo = await adminService.resolveTargetIdentity(body?.telegram || body?.target);
    if (tgInfo.parsed.kind === "invalid") {
      sendJson(res, 400, { ok: false, error: tgInfo.parsed.error });
      return true;
    }
    const botHint = formatBotHint(getBotUsername());
    if (!tgInfo.id) {
      sendJson(res, 409, {
        ok: false,
        needsStart: true,
        error: `открой ${botHint} в Telegram, нажми /start и повтори отправку кода`,
      });
      return true;
    }
    const started = authAccounts.startInviteTelegram({
      token: body?.token,
      handle: body?.handle,
      telegramId: tgInfo.id,
    });
    const sent = await telegramSend(
      botToken,
      {
        chat_id: tgInfo.id,
        text: `🔑 <b>Код подтверждения приглашения Amadeus (@${started.handle}):</b> <code>${started.code}</code>`,
        parse_mode: "HTML",
      },
      fetchImpl
    ).catch(() => null);
    if (!sent) {
      sendJson(res, 502, {
        ok: false,
        error: `бот не смог написать в ЛС — открой ${botHint} в Telegram, нажми /start и попробуй снова`,
      });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      challengeId: started.challengeId,
      handle: started.handle,
      tgUsername: tgInfo.username || "",
      display: tgInfo.username || tgInfo.display,
    });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/auth/invite/challenge-complete") {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `inv-ch-ip:${clientIp}`, { limit: 15, windowMs: 5 * 60_000 })) {
      return true;
    }
    const body = await readJsonBody(req);
    const done = authAccounts.completeInviteChallenge({
      token: body?.token,
      challengeId: body?.challengeId,
      code: body?.code,
      tgUsername: body?.tgUsername || "",
      existingIdsSet: new Set(adminService.getAllowList()),
    });
    adminService.registerInvitedUser(done.userId, {
      handle: done.handle,
      preset: done.preset,
    });
    sendJson(res, 200, mintAuthenticatedResponse(done.userId, { scope: "app", method: done.method }));
    return true;
  }

  // Unified access request (rate-limited; notifies web admin + Telegram admins if bot is configured)
  if (req.method === "POST" && (pathname === "/app/auth/request-access" || pathname === "/admin/auth/request-access")) {
    authenticateInternalKeyOnly(req);
    if (!enforceLimit(rateLimiter, res, `req-acc-ip:${clientIp}`, { limit: 5, windowMs: 15 * 60_000 }, "слишком много заявок на доступ")) {
      return true;
    }
    const scope = pathname.startsWith("/admin/") ? "admin" : "app";
    const body = await readJsonBody(req);
    const rawTarget = String(body?.target || "").trim();
    if (!rawTarget) {
      sendJson(res, 400, { ok: false, error: "укажи ник или @username" });
      return true;
    }

    const info = await adminService.resolveTargetIdentity(rawTarget);
    let handleCheck = null;
    if (info.parsed.kind === "invalid") {
      handleCheck = parseHandleSyntax(rawTarget);
      if (!handleCheck.ok) {
        sendJson(res, 400, { ok: false, error: botToken ? info.parsed.error : handleCheck.error });
        return true;
      }
    }

    const knownId = info.id || authAccounts?.findUserIdByHandle?.(rawTarget) || "";
    const isAllowed = Boolean(knownId && adminService.getAllowList().includes(knownId));
    const isAdm = Boolean(knownId && isAllowed && adminService.isAdmin(knownId));

    if (scope === "app" && isAllowed) {
      sendJson(res, 200, {
        ok: true,
        alreadyAllowed: true,
        message: "доступ уже открыт — можешь сразу войти",
      });
      return true;
    }
    if (scope === "admin" && isAdm) {
      sendJson(res, 200, {
        ok: true,
        alreadyAllowed: true,
        message: "права администратора уже есть — можешь сразу войти",
      });
      return true;
    }

    const cleanUsername = info.username || (handleCheck?.ok ? `@${handleCheck.handle}` : "");
    const displayFull =
      cleanUsername && info.id
        ? `${cleanUsername} (TG: ${info.id})`
        : info.id
          ? `TG ID: ${info.id}`
          : cleanUsername || rawTarget;
    const { request: accReq, reused } = accessRequests.createOrReuse({
      scope,
      rawTarget,
      username: cleanUsername,
      telegramId: info.id || "",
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
    const botHint = formatBotHint(getBotUsername());
    const hint = !botToken
      ? "заявка отправлена администратору Core — после одобрения он передаст тебе ссылку-приглашение"
      : info.id
        ? "запрос отправлен админам — как только одобрят, бот напишет в Telegram"
        : `запрос отправлен админам — напиши /start ${botHint} в Telegram или дождись ссылки-приглашения от админа`;
    sendJson(res, 200, {
      ok: true,
      id: accReq.id,
      alreadyPending: reused,
      hasTelegramId: Boolean(info.id),
      message: reused ? "запрос уже отправлен админам — ожидай решения" : hint,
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
      botUsername: getBotUsername(),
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

export async function handleAuthenticatedAccountRoutes({
  req,
  res,
  pathname,
  owner,
  adminService,
  authAccounts,
  authSessions,
  loginCodes = null,
  emailSettings = null,
  botToken = "",
  getBotUsername = () => "",
  fetchImpl = globalThis.fetch,
  getTgUser = () => null,
}) {
  if (!pathname.startsWith("/app/api/auth/")) return false;
  if (!authAccounts || !authSessions) {
    sendJson(res, 503, { ok: false, error: "управление аккаунтом недоступно" });
    return true;
  }

  const currentSid = String(req.headers["x-amadeus-session"] || "");

  async function notifyLinkedChannels(noticeText, { excludeMethod = "" } = {}) {
    if (excludeMethod !== "telegram" && botToken) {
      const tgId = authAccounts.getTelegramIdForUser(owner);
      if (tgId) {
        await telegramSend(
          botToken,
          { chat_id: tgId, text: `🔐 ${noticeText}` },
          fetchImpl
        ).catch(() => {});
      }
    }
    if (excludeMethod !== "email" && emailSettings?.isConfigured?.()) {
      const email = authAccounts.getEmailForUser(owner);
      if (email) {
        await sendAuthNoticeEmail(
          emailSettings.getConfig(),
          {
            to: email,
            handle: authAccounts.getHandle(owner),
            notice: noticeText,
            coreOrigin: publicOrigin(),
          },
          { fetchImpl }
        ).catch(() => {});
      }
    }
  }

  if (req.method === "GET" && pathname === "/app/api/auth/profile") {
    const tgUser = getTgUser(owner);
    const profile = authAccounts.getUserAuthProfile(owner, {
      tgUsernameFallback: tgUser?.username || "",
    });
    const sessions = authSessions.listUserSessions(owner, currentSid);
    const cfg = buildAuthConfigPayload({
      scope: "app",
      authAccounts,
      adminService,
      botToken,
      botUsername: getBotUsername(),
      emailSettings,
    });
    sendJson(res, 200, {
      ok: true,
      profile,
      sessions,
      coreMethods: cfg.methods,
      coreId: cfg.coreId,
    });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/auth/handle") {
    const body = await readJsonBody(req);
    const updated = authAccounts.setHandle(owner, body?.handle);
    adminService.setSavedUsername?.(owner, updated.handle);
    sendJson(res, 200, {
      ok: true,
      handle: updated.handle,
      atHandle: updated.atHandle,
      profile: authAccounts.getUserAuthProfile(owner),
    });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/auth/totp/begin") {
    const body = await readJsonBody(req);
    if (body?.handle) {
      const updated = authAccounts.setHandle(owner, body.handle);
      adminService.setSavedUsername?.(owner, updated.handle);
    }
    const setup = authAccounts.beginUserTotpSetup(owner);
    sendJson(res, 200, { ok: true, ...setup });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/auth/totp/confirm") {
    const body = await readJsonBody(req);
    const done = authAccounts.confirmUserTotpSetup(owner, body?.code, {
      rawHandle: body?.handle || "",
    });
    if (done.handle) adminService.setSavedUsername?.(owner, done.handle);
    await notifyLinkedChannels("к твоему аккаунту Amadeus привязан аутентификатор (TOTP)", {
      excludeMethod: "totp",
    });
    sendJson(res, 200, {
      ok: true,
      handle: done.handle,
      recoveryCodes: done.recoveryCodes,
      profile: authAccounts.getUserAuthProfile(owner),
    });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/auth/totp/recovery-regenerate") {
    const body = await readJsonBody(req);
    authAccounts.verifyUserTotp(owner, body?.code);
    const regen = authAccounts.regenerateUserRecoveryCodes(owner);
    await notifyLinkedChannels("выпущены новые резервные коды аутентификатора Amadeus");
    sendJson(res, 200, {
      ok: true,
      recoveryCodes: regen.recoveryCodes,
      profile: authAccounts.getUserAuthProfile(owner),
    });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/auth/bind/start") {
    const body = await readJsonBody(req);
    const method = String(body?.method || "").trim();
    if (method === "email") {
      if (!emailSettings?.isConfigured?.()) {
        sendJson(res, 503, { ok: false, error: "отправка почты не настроена на этом Core" });
        return true;
      }
      const started = authAccounts.startBindChallenge({
        userId: owner,
        method: "email",
        target: body?.target || body?.email,
      });
      await sendLoginCodeEmail(
        emailSettings.getConfig(),
        {
          to: started.targetNorm,
          code: started.code,
          handle: authAccounts.getHandle(owner),
          coreOrigin: publicOrigin(),
          ttlMinutes: 10,
        },
        { fetchImpl }
      );
      sendJson(res, 200, {
        ok: true,
        challengeId: started.challengeId,
        maskedEmail: maskEmailForDisplay(started.targetNorm),
      });
      return true;
    }
    if (method === "telegram") {
      if (!botToken) {
        sendJson(res, 503, { ok: false, error: "Telegram-бот не подключён на этом Core" });
        return true;
      }
      const tgInfo = await adminService.resolveTargetIdentity(body?.target || body?.telegram);
      if (tgInfo.parsed.kind === "invalid") {
        sendJson(res, 400, { ok: false, error: tgInfo.parsed.error });
        return true;
      }
      const botHint = formatBotHint(getBotUsername());
      if (!tgInfo.id) {
        sendJson(res, 409, {
          ok: false,
          needsStart: true,
          error: `открой ${botHint} в Telegram, нажми /start и повтори привязку`,
        });
        return true;
      }
      const started = authAccounts.startBindChallenge({
        userId: owner,
        method: "telegram",
        target: tgInfo.id,
      });
      const sent = await telegramSend(
        botToken,
        {
          chat_id: tgInfo.id,
          text: `🔑 <b>Код привязки Telegram к аккаунту Amadeus:</b> <code>${started.code}</code>`,
          parse_mode: "HTML",
        },
        fetchImpl
      ).catch(() => null);
      if (!sent) {
        sendJson(res, 502, {
          ok: false,
          error: `бот не смог написать в ЛС — открой ${botHint} в Telegram и нажми /start`,
        });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        challengeId: started.challengeId,
        tgUsername: tgInfo.username || "",
        display: tgInfo.username || tgInfo.display,
      });
      return true;
    }
    sendJson(res, 400, { ok: false, error: "укажи способ входа: email или telegram" });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/auth/bind/confirm") {
    const body = await readJsonBody(req);
    const profile = authAccounts.confirmBindChallenge({
      userId: owner,
      challengeId: body?.challengeId,
      code: body?.code,
      tgUsername: body?.tgUsername || "",
    });
    await notifyLinkedChannels("к твоему аккаунту Amadeus привязан новый способ входа");
    sendJson(res, 200, { ok: true, profile });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/auth/unlink") {
    const body = await readJsonBody(req);
    const method = String(body?.method || "").trim();
    const profile = authAccounts.unlinkUserMethod(owner, method);
    await notifyLinkedChannels(`от твоего аккаунта Amadeus отвязан способ входа: ${method}`);
    sendJson(res, 200, { ok: true, profile });
    return true;
  }

  if (req.method === "GET" && pathname === "/app/api/auth/sessions") {
    sendJson(res, 200, {
      ok: true,
      sessions: authSessions.listUserSessions(owner, currentSid),
    });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/auth/sessions/revoke") {
    const body = await readJsonBody(req);
    if (body?.all) {
      const keepCurrent = body.keepCurrent !== false && currentSid && currentSid !== "0" && currentSid !== "device";
      const result = authSessions.revokeAllUserSessions(owner, {
        exceptSessionId: keepCurrent ? currentSid : "",
      });
      loginCodes?.revokeOwnerCodes?.(owner);
      if (!keepCurrent) {
        await disconnectOwnerRelayDevices(owner);
      }
      sendJson(res, 200, {
        ok: true,
        ...result,
        sessions: authSessions.listUserSessions(owner, currentSid),
      });
      return true;
    }
    const sid = String(body?.sessionId || "").trim();
    if (!sid) {
      sendJson(res, 400, { ok: false, error: "укажи сессию для завершения" });
      return true;
    }
    const revoked = authSessions.revokeSession(owner, sid);
    sendJson(res, 200, {
      ok: true,
      revoked,
      sessions: authSessions.listUserSessions(owner, currentSid),
    });
    return true;
  }

  sendJson(res, 404, { ok: false, error: "неизвестный маршрут аккаунта" });
  return true;
}
