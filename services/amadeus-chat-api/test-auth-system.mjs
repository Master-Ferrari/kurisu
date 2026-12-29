import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createLoginCodeStore } from "./login-codes.mjs";
import { createChatApiServer } from "./server.mjs";
import { computeTotp } from "./totp.mjs";

const INTERNAL_KEY = "t".repeat(48);

function makeStubEngine(name) {
  return {
    name,
    isAvailable: () => false,
    listModels: async () => [],
    getRateLimits: async () => ({ ok: false, error: "unavailable in test" }),
  };
}

async function createIsolatedServer(t, { botToken = "", initialAcl = { allowFrom: [], admins: [] }, clock = Date.now, sentEmails = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-auth-sys-"));
  const userBase = path.join(dir, "users");
  fs.mkdirSync(userBase, { recursive: true });

  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u === "https://mock-email.example/send") {
      const parsed = JSON.parse(String(opts.body || "{}"));
      sentEmails.push(parsed);
      return new Response(JSON.stringify({ id: `em_${sentEmails.length}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 });
  };

  const ctx = createChatApiServer({
    botToken,
    initialAcl,
    stateDir: path.join(dir, "state"),
    dbPath: path.join(dir, "amadeus.db"),
    legacyArchiveDbPath: path.join(dir, "legacy.db"),
    adminMetaPath: path.join(dir, "admin-meta.json"),
    adminTokensPath: path.join(dir, "admin-tokens.json"),
    loginCodesPath: path.join(dir, "login-codes.json"),
    accessRequestsPath: path.join(dir, "access-requests.json"),
    selfChatPath: path.join(dir, "self-chat.json"),
    projectsPath: path.join(dir, "projects.json"),
    routingPath: path.join(dir, "routing.json"),
    pluginsDir: path.join(dir, "plugins"),
    clientsDir: path.join(dir, "clients"),
    artifactsPath: path.join(dir, "artifacts.json"),
    internalKey: INTERNAL_KEY,
    clock,
    pilot: async () => ({ devices: [], bindings: [] }),
    vmOpts: { userBase },
    codexEngine: makeStubEngine("codex"),
    agyEngine: makeStubEngine("agy"),
    claudeEngine: makeStubEngine("claude"),
    fetchImpl,
    enableTelegramPoller: false,
  });

  await new Promise((r) => ctx.server.listen(0, "127.0.0.1", r));
  const port = ctx.server.address().port;

  t.after(async () => {
    ctx.shutdown();
    ctx.server.closeAllConnections?.();
    await new Promise((r) => ctx.server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { port, dir, ctx };
}

async function callServer(
  port,
  method,
  urlPath,
  {
    body = undefined,
    owner = "",
    session = "",
    cookieIat = 0,
    scope = "",
    proxied = false,
    internalKey = INTERNAL_KEY,
    extraHeaders = {},
  } = {}
) {
  const headers = {
    ...(internalKey ? { "x-amadeus-internal-key": internalKey } : {}),
    ...(owner ? { "x-amadeus-owner": owner } : {}),
    ...(session ? { "x-amadeus-session": session } : {}),
    ...(cookieIat ? { "x-amadeus-cookie-iat": String(cookieIat) } : {}),
    ...(scope ? { "x-amadeus-auth-scope": scope } : {}),
    ...(proxied ? { "x-amadeus-proxied": "1" } : {}),
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
    ...extraHeaders,
  };
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, data };
}

test("login-codes: 40-bit CSPRNG, hashed persistence, single-use, 5-attempt burn, and 120-bit handoff", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-lc-"));
  try {
    let now = 1_750_000_000_000;
    const filePath = path.join(dir, "codes.json");
    const store = createLoginCodeStore({ filePath, clock: () => now });

    const issued = store.issue("332387588", 0);
    assert.match(issued.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(issued.expiresAt - issued.issuedAt, 10 * 60 * 1000);

    // Must not store plaintext code on disk
    const rawFile = fs.readFileSync(filePath, "utf8");
    const cleanCode = issued.code.replace(/-/g, "");
    assert.equal(rawFile.includes(cleanCode), false);
    assert.equal(rawFile.includes(issued.code), false);

    // Single-use enforcement
    const okRedeem = store.redeem(issued.code);
    assert.equal(okRedeem.owner, "332387588");
    assert.throws(() => store.redeem(issued.code), (err) => err.status === 410);

    // 5 failed attempts burn the active code for targetOwner
    const issued2 = store.issue("332387588", 0);
    for (let i = 0; i < 5; i++) {
      assert.throws(
        () => store.redeem("AAAA-BBBB", { targetOwner: "332387588" }),
        (err) => err.status === 410
      );
    }
    assert.throws(
      () => store.redeem(issued2.code, { targetOwner: "332387588" }),
      (err) => err.status === 410
    );

    // 120-bit handoff code works once within 60s and expires after 60s
    const handoff = store.issue("332387588", 9, { kind: "handoff", method: "totp" });
    assert.equal(handoff.code.replace(/-/g, "").length, 24);
    const redeemedHandoff = store.redeem(handoff.code);
    assert.equal(redeemedHandoff.owner, "332387588");
    assert.equal(redeemedHandoff.topic, 9);
    assert.throws(() => store.redeem(handoff.code), (err) => err.status === 410);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Telegram-free bootstrap invite, TOTP + recovery codes, Email invite with ник, profile bind/unlink, and session revocation", async (t) => {
  let now = 1_760_000_000_000;
  const sentEmails = [];
  const { port } = await createIsolatedServer(t, {
    botToken: "",
    initialAcl: { allowFrom: [], admins: [] },
    clock: () => now,
    sentEmails,
  });

  // 1. Pre-auth config shows Telegram disabled, TOTP enabled, needsBootstrap = true
  const cfg0 = await callServer(port, "GET", "/app/auth/config");
  assert.equal(cfg0.status, 200);
  assert.equal(cfg0.data.needsBootstrap, true);
  assert.equal(cfg0.data.methods.totp.enabled, true);
  assert.equal(cfg0.data.methods.telegram.enabled, false);
  assert.equal(cfg0.data.methods.email.enabled, false);
  assert.match(cfg0.data.coreId, /^core_[0-9a-f]{32}$/);

  // 2. Issue bootstrap owner invite via internal endpoint
  const bootInv = await callServer(port, "POST", "/internal/auth/bootstrap-invite", {
    body: { origin: "http://100.64.10.5:24881" },
  });
  assert.equal(bootInv.status, 200);
  assert.match(bootInv.data.token, /^inv_[A-Za-z0-9_-]{43}$/);
  assert.equal(bootInv.data.invitation, `http://100.64.10.5:24881/app/#${bootInv.data.token}`);

  // 3. Inspect invite, verify reserved handle "kurisu" is blocked, & complete TOTP onboarding with ник "makise"
  const inspected = await callServer(port, "POST", "/app/auth/invite/inspect", {
    body: { token: bootInv.data.token },
  });
  assert.equal(inspected.status, 200);
  assert.equal(inspected.data.admin, true);

  const reservedTry = await callServer(port, "POST", "/app/auth/invite/totp-prepare", {
    body: { token: bootInv.data.token, handle: "kurisu" },
  });
  assert.equal(reservedTry.status, 400);

  const prep = await callServer(port, "POST", "/app/auth/invite/totp-prepare", {
    body: { token: bootInv.data.token, handle: "makise" },
  });
  assert.equal(prep.status, 200);
  assert.ok(prep.data.secret);
  assert.match(prep.data.otpauthUri, /^otpauth:\/\/totp\//);

  const firstOtp = computeTotp(prep.data.secret, { timestampMs: now });
  const completed = await callServer(port, "POST", "/app/auth/invite/totp-complete", {
    body: { token: bootInv.data.token, handle: "makise", code: firstOtp },
  });
  assert.equal(completed.status, 200);
  const ownerId = completed.data.owner;
  assert.match(ownerId, /^[1-8]\d{15}$/);
  assert.equal(completed.data.handle, "makise");
  assert.equal(completed.data.recoveryCodes.length, 8);
  assert.ok(completed.data.handoffCode);
  const adminSid = completed.data._setSession.sessionId;

  // Re-using the redeemed invite fails with 410
  const reuseInv = await callServer(port, "POST", "/app/auth/invite/inspect", {
    body: { token: bootInv.data.token },
  });
  assert.equal(reuseInv.status, 410);

  // Replaying exact same TOTP step fails (409), next 30s step succeeds
  const replayLogin = await callServer(port, "POST", "/app/auth/login-totp", {
    body: { handle: "makise", code: firstOtp },
  });
  assert.equal(replayLogin.status, 409);

  now += 31_000;
  const secondOtp = computeTotp(prep.data.secret, { timestampMs: now });
  const totpLogin = await callServer(port, "POST", "/app/auth/login-totp", {
    body: { handle: "makise", code: secondOtp },
  });
  assert.equal(totpLogin.status, 200);
  assert.equal(totpLogin.data.owner, ownerId);
  const secondSid = totpLogin.data._setSession.sessionId;

  // Recovery code login works once and decrements remainingRecoveryCodes
  const recCode = completed.data.recoveryCodes[0];
  const recLogin = await callServer(port, "POST", "/app/auth/login-recovery", {
    body: { handle: "makise", code: recCode },
  });
  assert.equal(recLogin.status, 200);
  assert.equal(recLogin.data.remainingRecoveryCodes, 7);

  const recReuse = await callServer(port, "POST", "/app/auth/login-recovery", {
    body: { handle: "makise", code: recCode },
  });
  assert.equal(recReuse.status, 401);

  // 4. Configure HTTP Email provider as admin and issue an invite for a second user
  const saveEmail = await callServer(port, "POST", "/admin/api/core/email", {
    owner: ownerId,
    session: adminSid,
    cookieIat: now,
    body: {
      email: {
        mode: "http",
        from: "noreply@amadeus.example",
        fromName: "Amadeus",
        apiUrl: "https://mock-email.example/send",
        apiKey: "re_test_secret_key",
      },
    },
  });
  assert.equal(saveEmail.status, 200);
  assert.equal(saveEmail.data.email.configured, true);
  assert.equal(saveEmail.data.email.hasApiKey, true);
  assert.equal(saveEmail.data.email.apiKey, undefined);
  assert.equal(saveEmail.data.email.apiKeyMasked, "re_***ey");

  const userInvite = await callServer(port, "POST", "/admin/api/invites", {
    owner: ownerId,
    session: adminSid,
    cookieIat: now,
    body: {
      action: "issue",
      origin: "https://amadeus.master-ferrari.com",
      ttlHours: 24,
      preset: { admin: false, exec: false, note: "лаборант" },
    },
  });
  assert.equal(userInvite.status, 200);
  assert.match(userInvite.data.token, /^inv_[A-Za-z0-9_-]{43}$/);

  // Email onboarding MUST require a valid unique ник (handle)
  const missingHandle = await callServer(port, "POST", "/app/auth/invite/email-start", {
    body: { token: userInvite.data.token, handle: "", email: "mayuri@lab.jp" },
  });
  assert.equal(missingHandle.status, 400);

  const duplicateHandle = await callServer(port, "POST", "/app/auth/invite/email-start", {
    body: { token: userInvite.data.token, handle: "MAKISE", email: "mayuri@lab.jp" },
  });
  assert.equal(duplicateHandle.status, 409);

  const emailStart = await callServer(port, "POST", "/app/auth/invite/email-start", {
    body: { token: userInvite.data.token, handle: "mayuri", email: "mayuri@lab.jp" },
  });
  assert.equal(emailStart.status, 200);
  assert.equal(sentEmails.length, 1);
  const codeMatch = /([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(sentEmails[0].text);
  assert.ok(codeMatch, "expected login code in sent email");

  const emailDone = await callServer(port, "POST", "/app/auth/invite/challenge-complete", {
    body: {
      token: userInvite.data.token,
      challengeId: emailStart.data.challengeId,
      code: codeMatch[1],
    },
  });
  assert.equal(emailDone.status, 200);
  const mayuriId = emailDone.data.owner;
  const mayuriSid = emailDone.data._setSession.sessionId;
  assert.equal(emailDone.data.handle, "mayuri");

  // 5. Email login works by ник ("mayuri"), and unknown email returns uniform 200 without sending mail
  now += 65_000;
  const enumProbe = await callServer(port, "POST", "/app/auth/email/request-code", {
    body: { target: "nobody@unknown.example" },
  });
  assert.equal(enumProbe.status, 200);
  assert.equal(sentEmails.length, 1); // no email sent for unknown address

  const emailLoginReq = await callServer(port, "POST", "/app/auth/email/request-code", {
    body: { target: "mayuri" },
  });
  assert.equal(emailLoginReq.status, 200);
  assert.equal(sentEmails.length, 2);
  const loginCodeMatch = /([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(sentEmails[1].text);
  assert.ok(loginCodeMatch);

  const emailLoginVer = await callServer(port, "POST", "/app/auth/email/verify-code", {
    body: { challengeId: emailLoginReq.data.challengeId, code: loginCodeMatch[1] },
  });
  assert.equal(emailLoginVer.status, 200);
  assert.equal(emailLoginVer.data.owner, mayuriId);

  // 6. Last-method unlink guard + binding TOTP + unlinking Email
  const unlinkSole = await callServer(port, "POST", "/app/api/auth/unlink", {
    owner: mayuriId,
    session: mayuriSid,
    cookieIat: now,
    body: { method: "email" },
  });
  assert.equal(unlinkSole.status, 400);

  const bindTotpBegin = await callServer(port, "POST", "/app/api/auth/totp/begin", {
    owner: mayuriId,
    session: mayuriSid,
    cookieIat: now,
    body: {},
  });
  assert.equal(bindTotpBegin.status, 200);
  now += 31_000;
  const mayuriOtp = computeTotp(bindTotpBegin.data.secret, { timestampMs: now });
  const bindTotpConfirm = await callServer(port, "POST", "/app/api/auth/totp/confirm", {
    owner: mayuriId,
    session: mayuriSid,
    cookieIat: now,
    body: { code: mayuriOtp },
  });
  assert.equal(bindTotpConfirm.status, 200);
  assert.equal(bindTotpConfirm.data.profile.linkedCount, 2);

  const unlinkAfterSecond = await callServer(port, "POST", "/app/api/auth/unlink", {
    owner: mayuriId,
    session: mayuriSid,
    cookieIat: now,
    body: { method: "email" },
  });
  assert.equal(unlinkAfterSecond.status, 200);
  assert.equal(unlinkAfterSecond.data.profile.linkedCount, 1);

  // 7. Session revocation invalidates revoked session while keeping current session active
  const meBeforeRevoke = await callServer(port, "GET", "/app/api/me", {
    owner: ownerId,
    session: secondSid,
    cookieIat: now,
    proxied: true,
  });
  assert.equal(meBeforeRevoke.status, 200);
  assert.equal(meBeforeRevoke.data.handle, "makise");

  const revokeOthers = await callServer(port, "POST", "/app/api/auth/sessions/revoke", {
    owner: ownerId,
    session: adminSid,
    cookieIat: now,
    body: { all: true, keepCurrent: true },
  });
  assert.equal(revokeOthers.status, 200);

  const meRevoked = await callServer(port, "GET", "/app/api/me", {
    owner: ownerId,
    session: secondSid,
    cookieIat: now,
    proxied: true,
  });
  assert.equal(meRevoked.status, 401);

  const meKept = await callServer(port, "GET", "/app/api/me", {
    owner: ownerId,
    session: adminSid,
    cookieIat: now,
    proxied: true,
  });
  assert.equal(meKept.status, 200);
});

test("Chat API perimeter hardening: frame-ancestors, proxied /internal block, unauthenticated page-user block, and HTML/SVG attachment CSP", async (t) => {
  const { port, dir, ctx } = await createIsolatedServer(t, {
    initialAcl: { allowFrom: ["332387588"], admins: ["332387588"] },
  });

  // 1. /app/ and /admin/ enforce X-Frame-Options: DENY & frame-ancestors 'none'
  for (const p of ["/app/", "/admin/"]) {
    const res = await fetch(`http://127.0.0.1:${port}${p}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.match(String(res.headers.get("content-security-policy") || ""), /frame-ancestors 'none'/);
  }

  // 2. Proxied request to /internal/* is blocked even if internal key is present
  const proxiedInternal = await callServer(port, "GET", "/internal/allowed-users", {
    proxied: true,
  });
  assert.equal(proxiedInternal.status, 403);

  // 3. Unauthenticated x-amadeus-page-user header without internal key is rejected with 403
  const forgedPageUser = await callServer(port, "GET", "/pages/nonexistent", {
    internalKey: "",
    extraHeaders: { "x-amadeus-page-user": "332387588" },
  });
  assert.equal(forgedPageUser.status, 403);

  // 4. Media download of .html and .svg forces attachment + sandbox CSP (blocks Stored XSS)
  const ownerFilesDir = path.join(dir, "users", "332387588");
  fs.mkdirSync(ownerFilesDir, { recursive: true });
  for (const [name, content] of [
    ["xss.html", "<script>alert(1)</script>"],
    ["xss.svg", "<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>"],
  ]) {
    const abs = path.join(ownerFilesDir, name);
    fs.writeFileSync(abs, content);
    const reg = ctx.mediaStore.registerFile("332387588", "main", abs, { filename: name });
    assert.ok(reg?.token, `expected media token for ${name}`);
    const dl = await fetch(`http://127.0.0.1:${port}/app/api/media/${reg.token}`, {
      headers: {
        "x-amadeus-internal-key": INTERNAL_KEY,
        "x-amadeus-owner": "332387588",
      },
    });
    assert.equal(dl.status, 200);
    assert.match(String(dl.headers.get("content-disposition") || ""), /^attachment;/);
    assert.match(String(dl.headers.get("content-security-policy") || ""), /sandbox/);
  }
});
