import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { cookieSecureAttr, createRelay } from "./relay.mjs";

const ENV_KEYS = [
  "AMADEUS_CORE_ONLY",
  "AMADEUS_LAN_ENABLED",
  "AMADEUS_PUBLIC_URL",
  "AMADEUS_EXTRA_ORIGINS",
  "AMADEUS_LAN_ORIGIN",
  "AMADEUS_ADMIN_HOST",
  "AMADEUS_PROXY_TOKEN",
  "AMADEUS_TRUSTED_PROXIES",
];

function applyEnv(t, overrides) {
  const prev = {};
  for (const k of ENV_KEYS) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined && v !== null) process.env[k] = String(v);
  }
  t.after(() => {
    for (const k of ENV_KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });
}

function rawHttpReq(port, method, rawPath, { host = "core.example.org", cookie = "", headers = {}, rawBody = null } = {}) {
  return new Promise((resolve, reject) => {
    const hdrs = {
      host,
      connection: "close",
      ...(cookie ? { cookie } : {}),
      ...headers,
    };
    if (rawBody !== null && hdrs["content-length"] === undefined) {
      hdrs["content-length"] = Buffer.byteLength(rawBody);
    }
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: rawPath,
        method,
        headers: hdrs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (rawBody !== null) req.write(rawBody);
    req.end();
  });
}

function getSetCookies(res) {
  const raw = res.headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function extractCookieValue(setCookies, name) {
  for (const line of setCookies) {
    if (line.startsWith(`${name}=`)) {
      return line.split(";")[0].slice(name.length + 1);
    }
  }
  return "";
}

test("Relay blocks URL path traversal and encoded dot/slash smuggling before reaching Chat API", async (t) => {
  applyEnv(t, {
    AMADEUS_CORE_ONLY: "1",
    AMADEUS_PUBLIC_URL: "https://core.example.org",
  });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-perimeter-"));
  const upstreamHits = [];
  const fakeChatApi = http.createServer((req, res) => {
    upstreamHits.push(req.url);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  await new Promise((r) => fakeChatApi.listen(0, "127.0.0.1", r));

  const relay = createRelay({
    adminKey: "a".repeat(48),
    dataDir,
    chatApiKey: "b".repeat(48),
    chatApiPort: fakeChatApi.address().port,
    allowedUsers: new Set(["364441410"]),
  });
  await new Promise((r) => relay.publicApi.listen(0, "127.0.0.1", r));
  const port = relay.publicApi.address().port;

  t.after(async () => {
    relay.publicApi.closeAllConnections?.();
    await new Promise((r) => relay.publicApi.close(r));
    fakeChatApi.closeAllConnections?.();
    await new Promise((r) => fakeChatApi.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const attacks = [
    "/app/api/../../internal/allowed-users",
    "/app/api/%2e%2e/%2e%2e/internal/allowed-users",
    "/app/api/%2E%2E/%2E%2E/internal/pc-tools",
    "/pages/demo/%2e%2e/%2e%2e/internal/allowed-users",
    "/app/api%2f..%2f..%2finternal/allowed-users",
    "/app/api\\..\\..\\internal\\allowed-users",
    "/app/api/%5c..%5cinternal/allowed-users",
  ];
  for (const badPath of attacks) {
    const res = await rawHttpReq(port, "GET", badPath);
    assert.equal(res.status, 400, `expected 400 for ${badPath}, got ${res.status}`);
  }
  const leaked = upstreamHits.filter((u) => u.includes("internal") && u !== "/internal/allowed-users");
  assert.deepEqual(leaked, []);
});

test("Relay enforces CSRF Origin/Sec-Fetch-Site/Content-Type, cookie domain separation, and session/slot revocation", async (t) => {
  applyEnv(t, {
    AMADEUS_CORE_ONLY: "1",
    AMADEUS_PUBLIC_URL: "https://core.example.org",
  });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-csrf-sess-"));
  const state = {
    users: ["1000000000000042"],
    revokedSids: [],
    revokedSlots: [],
    minIssued: {},
  };

  const fakeChatApi = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {}
      if (req.url === "/internal/auth/verify-invite-slot") {
        const slot = Number(body.slotNum);
        if (state.revokedSlots.includes(slot) || !state.users.includes(String(body.owner))) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "revoked" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, owner: body.owner, sessionId: "s_slot7" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/internal/allowed-users") {
        res.end(
          JSON.stringify({
            ok: true,
            authoritative: true,
            users: state.users,
            revocations: {
              revokedSids: state.revokedSids,
              revokedSlots: state.revokedSlots,
              minIssued: state.minIssued,
            },
          })
        );
        return;
      }
      if (req.url === "/app/auth/login-totp") {
        res.end(
          JSON.stringify({
            ok: true,
            owner: "1000000000000042",
            handle: "kurisu",
            _setSession: {
              owner: "1000000000000042",
              sessionId: "s_11223344556677889900aabbccddeeff",
              slotNum: 7,
              issueInvite: body.scope !== "page",
            },
          })
        );
        return;
      }
      if (req.url === "/admin/auth/login-totp") {
        res.end(
          JSON.stringify({
            ok: true,
            owner: "1000000000000042",
            _setSession: {
              owner: "1000000000000042",
              sessionId: "s_aa0011223344556677889900aabbccdd",
              slotNum: 8,
            },
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          ok: true,
          path: req.url,
          owner: req.headers["x-amadeus-owner"] || "",
          session: req.headers["x-amadeus-session"] || "",
        })
      );
    });
  });
  await new Promise((r) => fakeChatApi.listen(0, "127.0.0.1", r));

  const relay = createRelay({
    adminKey: "a".repeat(48),
    dataDir,
    chatApiKey: "b".repeat(48),
    chatApiPort: fakeChatApi.address().port,
    allowedUsers: new Set(["1000000000000042"]),
  });
  await new Promise((r) => relay.publicApi.listen(0, "127.0.0.1", r));
  const port = relay.publicApi.address().port;

  t.after(async () => {
    relay.publicApi.closeAllConnections?.();
    await new Promise((r) => relay.publicApi.close(r));
    fakeChatApi.closeAllConnections?.();
    await new Promise((r) => fakeChatApi.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // 1. Cross-site Origin & Sec-Fetch-Site must be blocked on POST
  const csrfOrigin = await rawHttpReq(port, "POST", "/app/auth/login-totp", {
    headers: {
      "content-type": "application/json",
      origin: "https://evil.attacker.example",
    },
    rawBody: JSON.stringify({ handle: "kurisu", code: "123456" }),
  });
  assert.equal(csrfOrigin.status, 403);

  const csrfFetchSite = await rawHttpReq(port, "POST", "/app/auth/login-totp", {
    headers: {
      "content-type": "application/json",
      "sec-fetch-site": "cross-site",
    },
    rawBody: JSON.stringify({ handle: "kurisu", code: "123456" }),
  });
  assert.equal(csrfFetchSite.status, 403);

  // 2. Simple form text/plain POST must be rejected with 415
  const textPlainCsrf = await rawHttpReq(port, "POST", "/app/auth/login-totp", {
    headers: { "content-type": "text/plain" },
    rawBody: '{"handle":"kurisu","code":"123456"}',
  });
  assert.equal(textPlainCsrf.status, 415);

  // 3. Valid TOTP login mints amadeus_app (SameSite=Strict), strips _setSession, and returns slot-7 invite
  const appLogin = await rawHttpReq(port, "POST", "/app/auth/login-totp", {
    headers: {
      "content-type": "application/json",
      origin: "https://core.example.org",
    },
    rawBody: JSON.stringify({ handle: "kurisu", code: "123456" }),
  });
  assert.equal(appLogin.status, 200);
  assert.equal(appLogin.json._setSession, undefined);
  assert.match(appLogin.json.invite, /^1000000000000042\.7\.[A-Za-z0-9_-]{43}$/);
  const appSetCookies = getSetCookies(appLogin);
  assert.ok(appSetCookies.some((c) => c.startsWith("amadeus_app=") && c.includes("SameSite=Strict")));
  const appCookieVal = extractCookieValue(appSetCookies, "amadeus_app");
  assert.ok(appCookieVal);

  // 4. Admin login via /app/admin/auth/login-totp also sets SameSite=Strict (no Lax downgrade!)
  const adminLogin = await rawHttpReq(port, "POST", "/app/admin/auth/login-totp", {
    headers: {
      "content-type": "application/json",
      origin: "https://core.example.org",
    },
    rawBody: JSON.stringify({ handle: "kurisu", code: "123456" }),
  });
  assert.equal(adminLogin.status, 200);
  const adminSetCookies = getSetCookies(adminLogin);
  assert.ok(adminSetCookies.some((c) => c.startsWith("amadeus_admin=") && c.includes("SameSite=Strict")));

  // 5. Page login via /_page-api/auth/login-totp mints amadeus_page cookie that CANNOT authenticate /app/api/* or /admin/api/*
  const pageLogin = await rawHttpReq(port, "POST", "/_page-api/auth/login-totp", {
    headers: {
      "content-type": "application/json",
      origin: "https://core.example.org",
    },
    rawBody: JSON.stringify({ handle: "kurisu", code: "123456", scope: "page" }),
  });
  assert.equal(pageLogin.status, 200);
  const pageCookieVal = extractCookieValue(getSetCookies(pageLogin), "amadeus_page");
  assert.ok(pageCookieVal);

  const crossDomainAttempt = await rawHttpReq(port, "GET", "/app/api/me", {
    cookie: `amadeus_app=${pageCookieVal}`,
  });
  assert.equal(crossDomainAttempt.status, 401);

  const crossAdminAttempt = await rawHttpReq(port, "GET", "/admin/api/check", {
    cookie: `amadeus_admin=${pageCookieVal}`,
  });
  assert.equal(crossAdminAttempt.status, 401);

  // 6. Authenticated request with real amadeus_app succeeds and forwards session ID
  const authedMe = await rawHttpReq(port, "GET", "/app/api/me", {
    cookie: `amadeus_app=${appCookieVal}`,
  });
  assert.equal(authedMe.status, 200);
  assert.equal(authedMe.json.owner, "1000000000000042");
  assert.equal(authedMe.json.session, "s_11223344556677889900aabbccddeeff");

  // 7. Slot-based invite login works while active, and fails once slot 7 is revoked
  const inviteOk = await rawHttpReq(port, "POST", "/app/login", {
    headers: { "content-type": "application/json" },
    rawBody: JSON.stringify({ invite: appLogin.json.invite }),
  });
  assert.equal(inviteOk.status, 200, `inviteOk failed: ${inviteOk.text}`);

  state.revokedSlots.push(7);
  const inviteRevoked = await rawHttpReq(port, "POST", "/app/login", {
    headers: { "content-type": "application/json" },
    rawBody: JSON.stringify({ invite: appLogin.json.invite }),
  });
  assert.equal(inviteRevoked.status, 403);
});

test("Relay resists cookie shadowing across amadeus_app/admin/page and keeps Secure on public Host when LAN_ENABLED=1", async (t) => {
  const lanEnv = {
    AMADEUS_CORE_ONLY: "1",
    AMADEUS_LAN_ENABLED: "1",
    AMADEUS_PUBLIC_URL: "https://core.example.org",
  };
  applyEnv(t, lanEnv);

  // Unit assertions on cookieSecureAttr: public or malformed Host MUST keep '; Secure' even on plain HTTP with LAN_ENABLED=1
  assert.equal(
    cookieSecureAttr(
      { headers: { host: "core.example.org" }, socket: { remoteAddress: "127.0.0.1" } },
      lanEnv
    ),
    "; Secure"
  );
  assert.equal(
    cookieSecureAttr(
      { headers: { host: "core.example.org:24781" }, socket: { remoteAddress: "192.168.1.10" } },
      lanEnv
    ),
    "; Secure"
  );
  assert.equal(
    cookieSecureAttr(
      { headers: { host: "" }, socket: { remoteAddress: "127.0.0.1" } },
      lanEnv
    ),
    "; Secure"
  );
  assert.equal(
    cookieSecureAttr(
      { headers: { host: "192.168.1.50:24881" }, socket: { remoteAddress: "192.168.1.10" } },
      lanEnv
    ),
    ""
  );
  assert.equal(
    cookieSecureAttr(
      { headers: { host: "my-pc.local:24881" }, socket: { remoteAddress: "192.168.1.10" } },
      lanEnv
    ),
    ""
  );

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-shadow-"));
  const fakeChatApi = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {}
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/internal/allowed-users") {
        res.end(JSON.stringify({ ok: true, authoritative: true, users: ["1000000000000042"] }));
        return;
      }
      if (req.url === "/app/auth/login-totp") {
        res.end(
          JSON.stringify({
            ok: true,
            owner: "1000000000000042",
            _setSession: {
              owner: "1000000000000042",
              sessionId: "s_11223344556677889900aabbccddeeff",
              slotNum: 3,
              issueInvite: body.scope !== "page",
            },
          })
        );
        return;
      }
      if (req.url === "/admin/auth/login-totp") {
        res.end(
          JSON.stringify({
            ok: true,
            owner: "1000000000000042",
            _setSession: {
              owner: "1000000000000042",
              sessionId: "s_aa0011223344556677889900aabbccdd",
              slotNum: 4,
            },
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          ok: true,
          path: req.url,
          owner: req.headers["x-amadeus-owner"] || "",
          session: req.headers["x-amadeus-session"] || "",
          pageUser: req.headers["x-amadeus-page-user"] || "",
          pageSession: req.headers["x-amadeus-page-session"] || "",
        })
      );
    });
  });
  await new Promise((r) => fakeChatApi.listen(0, "127.0.0.1", r));

  const relay = createRelay({
    adminKey: "a".repeat(48),
    dataDir,
    chatApiKey: "b".repeat(48),
    chatApiPort: fakeChatApi.address().port,
    allowedUsers: new Set(["1000000000000042"]),
  });
  await new Promise((r) => relay.publicApi.listen(0, "127.0.0.1", r));
  const port = relay.publicApi.address().port;

  t.after(async () => {
    relay.publicApi.closeAllConnections?.();
    await new Promise((r) => relay.publicApi.close(r));
    fakeChatApi.closeAllConnections?.();
    await new Promise((r) => fakeChatApi.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // 1. Plain HTTP login on public Host "core.example.org" MUST still carry '; Secure' even when AMADEUS_LAN_ENABLED=1!
  const appLoginPublicHost = await rawHttpReq(port, "POST", "/app/auth/login-totp", {
    host: "core.example.org",
    headers: { "content-type": "application/json", origin: "http://core.example.org" },
    rawBody: JSON.stringify({ handle: "kurisu", code: "123456" }),
  });
  assert.equal(appLoginPublicHost.status, 200);
  const publicHostSetCookies = getSetCookies(appLoginPublicHost);
  assert.ok(publicHostSetCookies.some((c) => c.startsWith("amadeus_app=") && /;\s*Secure\b/.test(c)));
  const appCookieVal = extractCookieValue(publicHostSetCookies, "amadeus_app");

  // Plain HTTP login on private LAN Host "192.168.1.50:24881" omits '; Secure'
  const appLoginLanHost = await rawHttpReq(port, "POST", "/app/auth/login-totp", {
    host: "192.168.1.50:24881",
    headers: { "content-type": "application/json", origin: "http://192.168.1.50:24881" },
    rawBody: JSON.stringify({ handle: "kurisu", code: "123456" }),
  });
  assert.equal(appLoginLanHost.status, 200);
  assert.ok(getSetCookies(appLoginLanHost).some((c) => c.startsWith("amadeus_app=") && !/;\s*Secure\b/.test(c)));

  const adminLogin = await rawHttpReq(port, "POST", "/app/admin/auth/login-totp", {
    host: "core.example.org",
    headers: { "content-type": "application/json", origin: "http://core.example.org" },
    rawBody: JSON.stringify({ handle: "kurisu", code: "123456" }),
  });
  assert.equal(adminLogin.status, 200);
  const adminCookieVal = extractCookieValue(getSetCookies(adminLogin), "amadeus_admin");

  const pageLogin = await rawHttpReq(port, "POST", "/_page-api/auth/login-totp", {
    host: "core.example.org",
    headers: { "content-type": "application/json", origin: "http://core.example.org" },
    rawBody: JSON.stringify({ handle: "kurisu", code: "123456", scope: "page" }),
  });
  assert.equal(pageLogin.status, 200);
  const pageCookieVal = extractCookieValue(getSetCookies(pageLogin), "amadeus_page");

  const forgedV2 = "1000000000000042.s_deadbeefdeadbeefdeadbeefdeadbeef.1750000000.1999999999." + "A".repeat(43);

  // 2. Cookie shadowing resilience (both trailing junk and leading junk) for amadeus_app
  for (const hdr of [
    `amadeus_app=${appCookieVal}; amadeus_app=junk_from_parent_domain`,
    `amadeus_app=junk_from_parent_domain; amadeus_app=${forgedV2}; amadeus_app=${appCookieVal}`,
  ]) {
    const r = await rawHttpReq(port, "GET", "/app/api/me", { cookie: hdr });
    assert.equal(r.status, 200, `expected 200 for shadowed amadeus_app: ${hdr}`);
    assert.equal(r.json.owner, "1000000000000042");
    assert.equal(r.json.session, "s_11223344556677889900aabbccddeeff");
  }

  // 3. Cookie shadowing resilience for amadeus_admin
  for (const hdr of [
    `amadeus_admin=${adminCookieVal}; amadeus_admin=junk_from_parent_domain`,
    `amadeus_admin=${forgedV2}; amadeus_admin=${adminCookieVal}; amadeus_admin=trailing_junk`,
  ]) {
    const r = await rawHttpReq(port, "GET", "/admin/api/check", { cookie: hdr });
    assert.equal(r.status, 200, `expected 200 for shadowed amadeus_admin: ${hdr}`);
    assert.equal(r.json.owner, "1000000000000042");
    assert.equal(r.json.session, "s_aa0011223344556677889900aabbccdd");
  }

  // 4. Cookie shadowing resilience for amadeus_page
  for (const hdr of [
    `amadeus_page=${pageCookieVal}; amadeus_page=junk_from_parent_domain`,
    `amadeus_page=leading_junk; amadeus_page=${forgedV2}; amadeus_page=${pageCookieVal}`,
  ]) {
    const r = await rawHttpReq(port, "GET", "/_page-api/aabbccddeeff/me", { cookie: hdr });
    assert.equal(r.status, 200, `expected 200 for shadowed amadeus_page: ${hdr}`);
    assert.equal(r.json.pageUser, "1000000000000042");
  }

  // 5. Multiple invalid cookies without any valid one MUST still fail with 401
  const allBad = await rawHttpReq(port, "GET", "/app/api/me", {
    cookie: `amadeus_app=junk1; amadeus_app=${forgedV2}; amadeus_app=${pageCookieVal}`,
  });
  assert.equal(allBad.status, 401);
});
