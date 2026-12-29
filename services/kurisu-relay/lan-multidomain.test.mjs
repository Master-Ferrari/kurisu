import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  cookieSecureAttr,
  createRelay,
  getAllowedPublicHosts,
  isAllowedPublicHost,
  isCoreLanEnabled,
  isHttpsRequest,
  isLoopbackRemote,
  isPrivateOrLocalHost,
  isTrustedProxyRequest,
  isUnspecifiedHost,
} from "./relay.mjs";

const MANAGED_ENV_KEYS = [
  "AMADEUS_CORE_ONLY",
  "AMADEUS_LAN_ENABLED",
  "AMADEUS_LAN_NODES",
  "AMADEUS_PUBLIC_URL",
  "AMADEUS_EXTRA_ORIGINS",
  "AMADEUS_LAN_ORIGIN",
  "AMADEUS_ADMIN_HOST",
  "AMADEUS_PROXY_TOKEN",
  "AMADEUS_TRUSTED_PROXIES",
];

function applyEnv(t, overrides) {
  const prev = {};
  for (const key of MANAGED_ENV_KEYS) {
    prev[key] = process.env[key];
    delete process.env[key];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined && v !== null) process.env[k] = String(v);
  }
  t.after(() => {
    for (const key of MANAGED_ENV_KEYS) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  });
}

function httpReq(port, method, reqPath, { body = null, cookie = "", host = "amadeus.master-ferrari.com", headers = {} } = {}) {
  const payload = body !== null ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          host,
          connection: "close",
          ...(cookie ? { cookie } : {}),
          ...(payload !== null
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
            : {}),
          ...headers,
        },
      },
      (r) => {
        const chunks = [];
        r.on("data", (c) => chunks.push(c));
        r.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: r.statusCode, headers: r.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function rawUpgradeAttempt(port, reqPath, extraHeaders = "") {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write(
        `GET ${reqPath} HTTP/1.1\r\n` +
          `Host: core.example.org\r\n` +
          `Connection: Upgrade\r\n` +
          `Upgrade: websocket\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
          extraHeaders +
          `\r\n`
      );
    });
    const chunks = [];
    sock.on("data", (c) => chunks.push(c));
    sock.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("error", (err) => {
      if (err.code === "ECONNRESET") resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(err);
    });
  });
}

function getSetCookies(res) {
  const raw = res.headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

async function setupRelayFixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kurisu-relay-lan-"));
  const received = [];
  const fakeChatApi = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({
        method: req.method,
        url: req.url,
        owner: req.headers["x-amadeus-owner"] || "",
        pageUser: req.headers["x-amadeus-page-user"] || "",
        proxyTokenHeader: req.headers["x-amadeus-proxy-token"],
      });
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      if (req.url === "/internal/login-code/redeem") {
        res.end(JSON.stringify({ ok: true, owner: "364441410", topic: 0 }));
      } else if (req.url === "/admin/auth/verify-code") {
        res.end(JSON.stringify({ ok: true, owner: "364441410" }));
      } else if (req.url === "/admin/api/check") {
        res.end(JSON.stringify({ ok: true, admin: true }));
      } else {
        res.end(JSON.stringify({ ok: true, path: req.url }));
      }
    });
  });

  await new Promise((r) => fakeChatApi.listen(0, "127.0.0.1", r));
  const chatPort = fakeChatApi.address().port;

  const relay = createRelay({
    adminKey: "a".repeat(48),
    dataDir,
    chatApiKey: "b".repeat(48),
    chatApiPort: chatPort,
    allowedUsers: new Set(["364441410"]),
  });
  await new Promise((r) => relay.publicApi.listen(0, "127.0.0.1", r));
  const relayPort = relay.publicApi.address().port;

  t.after(async () => {
    relay.publicApi.closeAllConnections?.();
    await new Promise((r) => relay.publicApi.close(r));
    fakeChatApi.closeAllConnections?.();
    await new Promise((r) => fakeChatApi.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  return { relayPort, received };
}

test("helper unit tests: private/local host detection, unspecified hosts, loopback, proxy trust, allowed hosts", () => {
  // Private / local hosts
  for (const h of [
    "localhost",
    "sub.localhost",
    "127.0.0.1",
    "127.255.255.254",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.50",
    "169.254.1.10",
    "100.64.0.1",
    "100.127.255.254",
    "::1",
    "[::1]",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "::ffff:192.168.1.50",
    "::ffff:c0a8:0132",
    "::ffff:127.0.0.1",
    "::ffff:7f00:0001",
    "my-pc.local",
    "box.lan",
    "router.home.arpa",
    "host.docker.internal",
    "chat-api",
  ]) {
    assert.equal(isPrivateOrLocalHost(h), true, `expected private/local: ${h}`);
  }

  // Public / invalid / bypass-attempt hosts MUST be rejected
  for (const h of [
    "",
    "0.0.0.0",
    "::",
    "::ffff:0:0",
    "::ffff:0.0.0.0",
    "8.8.8.8",
    "172.15.255.255",
    "172.32.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "256.0.0.1",
    "010.010.010.010",
    "127.00.0.1",
    "0x08080808",
    "0x7f000001",
    "2001:db8::1",
    "fec0::1",
    "fe80::1%eth0",
    "fe80:evil.com",
    "fc00:garbage",
    "::ffff:8.8.8.8",
    "::ffff:0808:0808",
    "evil.example.org",
    "amadeus.master-ferrari.com",
    "12345",
    "bad host",
    "localhost/path",
    "localhost%00",
  ]) {
    assert.equal(isPrivateOrLocalHost(h), false, `expected non-private: ${h}`);
  }

  // Unspecified hosts
  for (const u of ["0.0.0.0", "::", "[::]", "::ffff:0:0", "::ffff:0.0.0.0", "0:0:0:0:0:0:0:0"]) {
    assert.equal(isUnspecifiedHost(u), true, `expected unspecified: ${u}`);
  }
  for (const s of ["127.0.0.1", "::1", "192.168.1.50", "amadeus.master-ferrari.com"]) {
    assert.equal(isUnspecifiedHost(s), false, `expected specified: ${s}`);
  }

  // Loopback remote checks
  assert.equal(isLoopbackRemote({ socket: { remoteAddress: "127.0.0.1" } }), true);
  assert.equal(isLoopbackRemote({ socket: { remoteAddress: "::1" } }), true);
  assert.equal(isLoopbackRemote({ socket: { remoteAddress: "::ffff:127.0.0.1" } }), true);
  assert.equal(isLoopbackRemote({ socket: { remoteAddress: "192.168.1.50" } }), false);
  assert.equal(isLoopbackRemote({ socket: { remoteAddress: "::ffff:192.168.1.50" } }), false);
  assert.equal(isLoopbackRemote({ socket: { remoteAddress: "8.8.8.8" } }), false);
  assert.equal(isLoopbackRemote(null), false);

  // isCoreLanEnabled truth table
  assert.equal(isCoreLanEnabled({}), false);
  assert.equal(isCoreLanEnabled({ AMADEUS_LAN_ENABLED: "1" }), false);
  assert.equal(isCoreLanEnabled({ AMADEUS_CORE_ONLY: "1" }), true);
  assert.equal(isCoreLanEnabled({ AMADEUS_CORE_ONLY: "1", AMADEUS_LAN_ENABLED: "1" }), true);
  assert.equal(isCoreLanEnabled({ AMADEUS_CORE_ONLY: "1", AMADEUS_LAN_ENABLED: "0" }), false);

  // Trusted proxy + HTTPS spoofing prevention in Core mode
  const coreEnv = { AMADEUS_CORE_ONLY: "1", AMADEUS_LAN_ENABLED: "1" };
  const coreTokenEnv = { AMADEUS_CORE_ONLY: "1", AMADEUS_LAN_ENABLED: "1", AMADEUS_PROXY_TOKEN: "top-secret-proxy-token" };
  const coreTrustedIpEnv = { AMADEUS_CORE_ONLY: "1", AMADEUS_LAN_ENABLED: "1", AMADEUS_TRUSTED_PROXIES: "192.168.1.99, 10.0.0.2" };

  // Non-loopback LAN client WITHOUT token CANNOT spoof X-Forwarded-Proto or CF-Visitor
  const spoofedLanReq = {
    socket: { remoteAddress: "192.168.1.99" },
    headers: { "x-forwarded-proto": "https", "cf-visitor": '{"scheme":"https"}' },
  };
  assert.equal(isTrustedProxyRequest(spoofedLanReq, coreEnv), false);
  assert.equal(isHttpsRequest(spoofedLanReq, coreEnv), false);

  // Non-loopback client WITH valid proxy token IS trusted
  const validTokenReq = {
    socket: { remoteAddress: "192.168.1.99" },
    headers: { "x-amadeus-proxy-token": "top-secret-proxy-token", "x-forwarded-proto": "https" },
  };
  assert.equal(isTrustedProxyRequest(validTokenReq, coreTokenEnv), true);
  assert.equal(isHttpsRequest(validTokenReq, coreTokenEnv), true);

  // Non-loopback OR loopback client WITH WRONG proxy token is REJECTED
  const wrongTokenLanReq = {
    socket: { remoteAddress: "192.168.1.99" },
    headers: { "x-amadeus-proxy-token": "wrong-token", "x-forwarded-proto": "https" },
  };
  assert.equal(isTrustedProxyRequest(wrongTokenLanReq, coreTokenEnv), false);
  assert.equal(isHttpsRequest(wrongTokenLanReq, coreTokenEnv), false);

  const wrongTokenLoopbackReq = {
    socket: { remoteAddress: "127.0.0.1" },
    headers: { "x-amadeus-proxy-token": "wrong-token", "x-forwarded-proto": "https" },
  };
  assert.equal(isTrustedProxyRequest(wrongTokenLoopbackReq, coreTokenEnv), false);
  assert.equal(isHttpsRequest(wrongTokenLoopbackReq, coreTokenEnv), false);

  // Trusted proxy IP (including ::ffff: mapped) IS trusted
  assert.equal(isTrustedProxyRequest({ socket: { remoteAddress: "192.168.1.99" }, headers: {} }, coreTrustedIpEnv), true);
  assert.equal(isTrustedProxyRequest({ socket: { remoteAddress: "::ffff:192.168.1.99" }, headers: {} }, coreTrustedIpEnv), true);
  assert.equal(isTrustedProxyRequest({ socket: { remoteAddress: "192.168.1.100" }, headers: {} }, coreTrustedIpEnv), false);

  // X-Forwarded-Proto takes LAST value (nearest trusted proxy), NOT first
  assert.equal(
    isHttpsRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-proto": "https, http" } }, coreEnv),
    false
  );
  assert.equal(
    isHttpsRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-proto": "http, https" } }, coreEnv),
    true
  );

  // CF-Visitor must be strict JSON with scheme === "https"
  assert.equal(
    isHttpsRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { "cf-visitor": '"https"' } }, coreEnv),
    false
  );
  assert.equal(
    isHttpsRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { "cf-visitor": '{"scheme":"http","note":"https"}' } }, coreEnv),
    false
  );
  assert.equal(
    isHttpsRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { "cf-visitor": '{"scheme":"https"}' } }, coreEnv),
    true
  );

  // Prod mode (AMADEUS_CORE_ONLY unset) remains backward compatible
  assert.equal(isTrustedProxyRequest(spoofedLanReq, {}), true);
  assert.equal(isHttpsRequest(spoofedLanReq, {}), true);

  // cookieSecureAttr
  const plainReq = { headers: {}, socket: { remoteAddress: "127.0.0.1" } };
  const httpsReq = { headers: { "x-forwarded-proto": "https" }, socket: { remoteAddress: "127.0.0.1" } };
  assert.equal(cookieSecureAttr(plainReq, {}), "; Secure");
  assert.equal(cookieSecureAttr(plainReq, { AMADEUS_CORE_ONLY: "1", AMADEUS_LAN_ENABLED: "1" }), "");
  assert.equal(cookieSecureAttr(httpsReq, { AMADEUS_CORE_ONLY: "1", AMADEUS_LAN_ENABLED: "1" }), "; Secure");
  assert.equal(cookieSecureAttr(spoofedLanReq, coreEnv), "");
  assert.equal(cookieSecureAttr(plainReq, { AMADEUS_CORE_ONLY: "1", AMADEUS_LAN_ENABLED: "0" }), "; Secure");

  // getAllowedPublicHosts rejects unspecified hosts & public plain http
  const coreHosts = getAllowedPublicHosts({
    AMADEUS_CORE_ONLY: "1",
    AMADEUS_LAN_ENABLED: "1",
    AMADEUS_PUBLIC_URL: "https://a.example.org",
    AMADEUS_EXTRA_ORIGINS:
      "https://b.example.org, c.example.org, http://192.168.1.50:24881, http://evil.example.org, http://0.0.0.0:24881, https://[::], http://[::ffff:0.0.0.0]:24881",
    AMADEUS_LAN_ORIGIN: "http://10.0.0.5:24881",
  });
  assert.deepEqual([...coreHosts].sort(), ["10.0.0.5", "192.168.1.50", "a.example.org", "b.example.org", "c.example.org"]);
  assert.equal(isAllowedPublicHost("evil.example.org", { AMADEUS_CORE_ONLY: "1", AMADEUS_LAN_ENABLED: "1" }), false);
  assert.equal(isAllowedPublicHost("my-pc.local", { AMADEUS_CORE_ONLY: "1", AMADEUS_LAN_ENABLED: "1" }), true);
});

test("1. Core LAN mode: HTTP login sets cookies without Secure, HTTPS sets Secure, logout matches", async (t) => {
  applyEnv(t, {
    AMADEUS_CORE_ONLY: "1",
    AMADEUS_LAN_ENABLED: "1",
    AMADEUS_PUBLIC_URL: "http://192.168.1.50:24881",
  });
  const { relayPort } = await setupRelayFixture(t);
  const lanHost = "192.168.1.50:24881";

  // Plain HTTP logins -> NO ; Secure
  const appHttp = await httpReq(relayPort, "POST", "/app/login-code", {
    host: lanHost,
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(appHttp.status, 200);
  const appHttpCookie = getSetCookies(appHttp)[0] || "";
  assert.match(appHttpCookie, /^amadeus_app=364441410\./);
  assert.doesNotMatch(appHttpCookie, /;\s*Secure\b/i);

  const adminHttp = await httpReq(relayPort, "POST", "/admin/auth/verify-code", {
    host: lanHost,
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(adminHttp.status, 200);
  const adminHttpCookie = getSetCookies(adminHttp)[0] || "";
  assert.match(adminHttpCookie, /^amadeus_admin=364441410\./);
  assert.doesNotMatch(adminHttpCookie, /;\s*Secure\b/i);

  const pageHttp = await httpReq(relayPort, "POST", "/_page-api/auth/verify-code", {
    host: lanHost,
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(pageHttp.status, 200);
  const pageHttpCookie = getSetCookies(pageHttp)[0] || "";
  assert.match(pageHttpCookie, /^amadeus_page=364441410\./);
  assert.doesNotMatch(pageHttpCookie, /;\s*Secure\b/i);

  // /app/page-sso over plain HTTP -> amadeus_page WITHOUT ; Secure
  const ssoHttp = await httpReq(relayPort, "GET", "/app/page-sso?next=/master_ferrari/my-page", {
    host: lanHost,
    cookie: appHttpCookie.split(";")[0],
  });
  assert.equal(ssoHttp.status, 302);
  assert.equal(ssoHttp.headers.location, "/master_ferrari/my-page");
  const ssoHttpCookie = getSetCookies(ssoHttp)[0] || "";
  assert.match(ssoHttpCookie, /^amadeus_page=364441410\./);
  assert.doesNotMatch(ssoHttpCookie, /;\s*Secure\b/i);

  // Plain HTTP logouts -> NO ; Secure
  const appLogoutHttp = await httpReq(relayPort, "POST", "/app/logout", { host: lanHost });
  assert.equal(appLogoutHttp.status, 200);
  const appLogoutCookiesHttp = getSetCookies(appLogoutHttp);
  assert.equal(appLogoutCookiesHttp.length, 4);
  for (const c of appLogoutCookiesHttp) {
    assert.doesNotMatch(c, /;\s*Secure\b/i);
  }

  const adminLogoutHttp = await httpReq(relayPort, "POST", "/admin/auth/logout", { host: lanHost });
  assert.equal(adminLogoutHttp.status, 200);
  assert.doesNotMatch(getSetCookies(adminLogoutHttp)[0] || "", /;\s*Secure\b/i);

  const pageLogoutHttp = await httpReq(relayPort, "POST", "/_page-api/auth/logout", { host: lanHost });
  assert.equal(pageLogoutHttp.status, 200);
  assert.doesNotMatch(getSetCookies(pageLogoutHttp)[0] || "", /;\s*Secure\b/i);

  // HTTPS via X-Forwarded-Proto: https -> WITH ; Secure
  const httpsHeaders = { "x-forwarded-proto": "https" };
  const appHttps = await httpReq(relayPort, "POST", "/app/login-code", {
    host: lanHost,
    headers: httpsHeaders,
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(appHttps.status, 200);
  assert.match(getSetCookies(appHttps)[0] || "", /;\s*Secure\b/);

  const adminHttps = await httpReq(relayPort, "POST", "/admin/auth/verify-code", {
    host: lanHost,
    headers: httpsHeaders,
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(adminHttps.status, 200);
  assert.match(getSetCookies(adminHttps)[0] || "", /;\s*Secure\b/);

  const pageHttps = await httpReq(relayPort, "POST", "/_page-api/auth/verify-code", {
    host: lanHost,
    headers: httpsHeaders,
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(pageHttps.status, 200);
  assert.match(getSetCookies(pageHttps)[0] || "", /;\s*Secure\b/);

  // HTTPS logouts -> WITH ; Secure
  const appLogoutHttps = await httpReq(relayPort, "POST", "/app/logout", {
    host: lanHost,
    headers: httpsHeaders,
  });
  assert.equal(appLogoutHttps.status, 200);
  const appLogoutCookiesHttps = getSetCookies(appLogoutHttps);
  assert.equal(appLogoutCookiesHttps.length, 4);
  for (const c of appLogoutCookiesHttps) {
    assert.match(c, /;\s*Secure\b/);
  }

  const adminLogoutHttps = await httpReq(relayPort, "POST", "/admin/auth/logout", {
    host: lanHost,
    headers: httpsHeaders,
  });
  assert.equal(adminLogoutHttps.status, 200);
  assert.match(getSetCookies(adminLogoutHttps)[0] || "", /;\s*Secure\b/);

  const pageLogoutHttps = await httpReq(relayPort, "POST", "/_page-api/auth/logout", {
    host: lanHost,
    headers: httpsHeaders,
  });
  assert.equal(pageLogoutHttps.status, 200);
  assert.match(getSetCookies(pageLogoutHttps)[0] || "", /;\s*Secure\b/);
});

test("2. Multidomain: AMADEUS_PUBLIC_URL + AMADEUS_EXTRA_ORIGINS + comma-separated AMADEUS_ADMIN_HOST", async (t) => {
  applyEnv(t, {
    AMADEUS_PUBLIC_URL: "https://a.example.org",
    AMADEUS_EXTRA_ORIGINS: "https://b.example.org,c.example.org",
    AMADEUS_ADMIN_HOST: "admin-a.example.org, admin-b.example.org",
  });
  const { relayPort } = await setupRelayFixture(t);

  for (const allowedHost of ["a.example.org", "b.example.org", "c.example.org"]) {
    const snap = await httpReq(relayPort, "GET", "/snapshots/snap_01", { host: allowedHost });
    assert.equal(snap.status, 200, `snapshot should work on ${allowedHost}`);

    const page = await httpReq(relayPort, "GET", "/master_ferrari/my-page", { host: allowedHost });
    assert.equal(page.status, 200, `page should work on ${allowedHost}`);

    const sdk = await httpReq(relayPort, "GET", "/_page-sdk/bridge.js", { host: allowedHost });
    assert.equal(sdk.status, 200, `page SDK should work on ${allowedHost}`);
  }

  // Foreign host MUST NOT route snapshots, pages, or page auth
  const evilSnap = await httpReq(relayPort, "GET", "/snapshots/snap_01", { host: "evil.example.org" });
  assert.equal(evilSnap.status, 405);

  const evilPage = await httpReq(relayPort, "GET", "/master_ferrari/my-page", { host: "evil.example.org" });
  assert.equal(evilPage.status, 405);

  const evilPageAuth = await httpReq(relayPort, "POST", "/_page-api/auth/verify-code", {
    host: "evil.example.org",
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(evilPageAuth.status, 403);

  // Comma-separated AMADEUS_ADMIN_HOST routes both admin hosts
  for (const adminHost of ["admin-a.example.org", "admin-b.example.org"]) {
    const adminRoot = await httpReq(relayPort, "GET", "/", { host: adminHost });
    assert.equal(adminRoot.status, 200, `admin root should work on ${adminHost}`);
  }
  const evilAdmin = await httpReq(relayPort, "GET", "/", { host: "admin-evil.example.org" });
  assert.equal(evilAdmin.status, 405);
});

test("3. LAN-only mode: private IP and .local hosts work, public evil host is rejected", async (t) => {
  applyEnv(t, {
    AMADEUS_CORE_ONLY: "1",
    AMADEUS_LAN_ENABLED: "1",
    AMADEUS_PUBLIC_URL: "http://192.168.1.50:24881",
  });
  const { relayPort } = await setupRelayFixture(t);

  for (const lanHost of ["192.168.1.50:24881", "my-pc.local:24881", "[::1]:24881", "[fd00::1]:24881"]) {
    const appRes = await httpReq(relayPort, "GET", "/app/", { host: lanHost });
    assert.equal(appRes.status, 200, `/app/ should work on ${lanHost}`);

    const snapRes = await httpReq(relayPort, "GET", "/snapshots/snap_lan_1", { host: lanHost });
    assert.equal(snapRes.status, 200, `/snapshots should work on ${lanHost}`);

    const pageRes = await httpReq(relayPort, "GET", "/master_ferrari/my-page", { host: lanHost });
    assert.equal(pageRes.status, 200, `page should work on ${lanHost}`);
  }

  // Public foreign host MUST be rejected on snapshots and pages
  const evilSnap = await httpReq(relayPort, "GET", "/snapshots/snap_lan_1", { host: "evil.example.org" });
  assert.equal(evilSnap.status, 405);

  const evilPage = await httpReq(relayPort, "GET", "/master_ferrari/my-page", { host: "evil.example.org" });
  assert.equal(evilPage.status, 405);
});

test("4. AMADEUS_LAN_ENABLED=0 in Core: strict allowlist blocks everything except loopback /app/ healthcheck, blocks upgrade, validates proxy token & headers", async (t) => {
  applyEnv(t, {
    AMADEUS_CORE_ONLY: "1",
    AMADEUS_LAN_ENABLED: "0",
    AMADEUS_PUBLIC_URL: "https://core.example.org",
    AMADEUS_PROXY_TOKEN: "proxy-secret-abc123",
  });
  const { relayPort, received } = await setupRelayFixture(t);
  const expectedError = "локальный http-доступ отключён в настройках core";

  // Loopback healthcheck GET/HEAD /app/ and /app MUST pass
  const healthSlash = await httpReq(relayPort, "GET", "/app/", { host: "127.0.0.1:24781" });
  assert.equal(healthSlash.status, 200);
  const healthBare = await httpReq(relayPort, "GET", "/app", { host: "127.0.0.1:24781" });
  assert.equal(healthBare.status, 200);
  const healthHead = await httpReq(relayPort, "HEAD", "/app/", { host: "127.0.0.1:24781" });
  assert.notEqual(healthHead.status, 403);
  // Loopback POST /device/workspace-heartbeat (from local amadeus-workspace-server) MUST bypass LAN gate and hit device auth
  const hbLoopback = await httpReq(relayPort, "POST", "/device/workspace-heartbeat", {
    host: "127.0.0.1:24781",
    body: { device: "00000000-0000-0000-0000-000000000000", ready: false },
  });
  assert.equal(hbLoopback.status, 403);
  assert.equal(hbLoopback.json?.error, "Device disconnected");

  // Legacy amadeus-workspace-server Go client omits Content-Type on POST /device/workspace-heartbeat; MUST NOT 415
  const hbNoContentType = await new Promise((resolve, reject) => {
    const payload = JSON.stringify({ device: "00000000-0000-0000-0000-000000000000", ready: false });
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: relayPort,
        method: "POST",
        path: "/device/workspace-heartbeat",
        headers: {
          Host: "127.0.0.1:24781",
          Authorization: "Bearer dummy-token",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
  assert.equal(hbNoContentType.status, 403);
  assert.equal(hbNoContentType.json?.error, "Device disconnected");

  // ALL non-healthcheck plain HTTP routes MUST return 403 (allowlist)
  const blockedRequests = [
    ["GET", "/app/api/me", null],
    ["GET", "/admin/api/check", null],
    ["GET", "/app/admin/api/check", null],
    ["POST", "/app/login-code", { code: "ABCD-EFGH" }],
    ["POST", "/app/login", { invite: "bad" }],
    ["POST", "/app/auth/request-code", { target: "@u" }],
    ["POST", "/admin/auth/verify-code", { code: "ABCD-EFGH" }],
    ["POST", "/_page-api/auth/verify-code", { code: "ABCD-EFGH" }],
    ["POST", "/app/node/v4/pair", { code: "123" }],
    ["POST", "/app/workspace/v1/pair", { code: "123" }],
    ["POST", "/device/pair", { invite: "bad", shares: [] }],
    ["GET", "/snapshots/snap_01", null],
    ["GET", "/master_ferrari/my-page", null],
    ["GET", "/_page-sdk/bridge.js", null],
  ];
  for (const [method, reqPath, body] of blockedRequests) {
    const res = await httpReq(relayPort, method, reqPath, { host: "core.example.org", body });
    assert.equal(res.status, 403, `${method} ${reqPath} over plain HTTP must return 403`);
    assert.equal(res.json?.error, expectedError);
  }

  // WebSocket upgrade /device/next over plain HTTP MUST be destroyed immediately
  const upgradeResp = await rawUpgradeAttempt(relayPort, "/device/next");
  assert.equal(upgradeResp, "", "plain HTTP upgrade must be destroyed without HTTP 101 response");

  // Spoofed/invalid proxy headers MUST be rejected with 403
  const badTokenRes = await httpReq(relayPort, "POST", "/app/login-code", {
    host: "core.example.org",
    headers: { "x-amadeus-proxy-token": "wrong-token", "x-forwarded-proto": "https" },
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(badTokenRes.status, 403);

  const xfpDowngradedRes = await httpReq(relayPort, "POST", "/app/login-code", {
    host: "core.example.org",
    headers: { "x-amadeus-proxy-token": "proxy-secret-abc123", "x-forwarded-proto": "https, http" },
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(xfpDowngradedRes.status, 403);

  const badCfVisitorRes = await httpReq(relayPort, "POST", "/app/login-code", {
    host: "core.example.org",
    headers: { "x-amadeus-proxy-token": "proxy-secret-abc123", "cf-visitor": '"https"' },
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(badCfVisitorRes.status, 403);

  // Valid X-Amadeus-Proxy-Token + X-Forwarded-Proto: https MUST succeed AND strip token before chat-api
  const validProxyHeaders = {
    "x-amadeus-proxy-token": "proxy-secret-abc123",
    "x-forwarded-proto": "https",
  };
  const loginHttps = await httpReq(relayPort, "POST", "/app/login-code", {
    host: "core.example.org",
    headers: validProxyHeaders,
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(loginHttps.status, 200);
  const appCookieHeader = getSetCookies(loginHttps)[0] || "";
  assert.match(appCookieHeader, /;\s*Secure\b/);

  received.length = 0;
  const appApiHttps = await httpReq(relayPort, "GET", "/app/api/me", {
    host: "core.example.org",
    headers: validProxyHeaders,
    cookie: appCookieHeader.split(";")[0],
  });
  assert.equal(appApiHttps.status, 200);
  assert.equal(received.length, 1);
  assert.equal(received[0].proxyTokenHeader, undefined, "x-amadeus-proxy-token must be stripped before chat-api");

  // Strict JSON CF-Visitor: {"scheme":"https"} MUST succeed
  const adminVerifyHttps = await httpReq(relayPort, "POST", "/admin/auth/verify-code", {
    host: "core.example.org",
    headers: { "x-amadeus-proxy-token": "proxy-secret-abc123", "cf-visitor": '{"scheme":"https"}' },
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(adminVerifyHttps.status, 200);
  const adminCookieHeader = getSetCookies(adminVerifyHttps)[0] || "";
  assert.match(adminCookieHeader, /;\s*Secure\b/);

  const adminApiHttps = await httpReq(relayPort, "GET", "/admin/api/check", {
    host: "core.example.org",
    headers: validProxyHeaders,
    cookie: adminCookieHeader.split(";")[0],
  });
  assert.equal(adminApiHttps.status, 200);

  const nodePairHttps = await httpReq(relayPort, "POST", "/app/node/v4/pair", {
    host: "core.example.org",
    headers: validProxyHeaders,
    body: { code: "123" },
  });
  assert.equal(nodePairHttps.status, 200);

  const wsPairHttps = await httpReq(relayPort, "POST", "/app/workspace/v1/pair", {
    host: "core.example.org",
    headers: validProxyHeaders,
    body: { code: "123" },
  });
  assert.equal(wsPairHttps.status, 200);
});

test("4b. AMADEUS_LAN_ENABLED=1 + AMADEUS_LAN_NODES=0: blocks plain HTTP /app/node/v4/* and /app/workspace/v1/* while allowing /app/api/*", async (t) => {
  applyEnv(t, {
    AMADEUS_CORE_ONLY: "1",
    AMADEUS_LAN_ENABLED: "1",
    AMADEUS_LAN_NODES: "0",
    AMADEUS_PUBLIC_URL: "http://192.168.1.50:24881",
  });
  const { relayPort } = await setupRelayFixture(t);
  const lanHost = "192.168.1.50:24881";

  // Plain HTTP /app/node/v4/* and /app/workspace/v1/* MUST return 403
  for (const nodePath of [
    "/app/node/v4/pair",
    "/app/node/v4/connect",
    "/app/node/v4/data",
    "/app/workspace/v1/pair",
    "/app/workspace/v1/connect",
    "/app/workspace/v1/data",
  ]) {
    const res = await httpReq(relayPort, "POST", nodePath, { host: lanHost, body: { code: "123" } });
    assert.equal(res.status, 403, `${nodePath} over plain HTTP must return 403 when AMADEUS_LAN_NODES=0`);
    assert.equal(res.json?.error, "подключение нод по http отключено в настройках core");
  }

  // HTTPS /app/node/v4/pair and /app/workspace/v1/pair MUST succeed
  const httpsNode = await httpReq(relayPort, "POST", "/app/node/v4/pair", {
    host: lanHost,
    headers: { "x-forwarded-proto": "https" },
    body: { code: "123" },
  });
  assert.equal(httpsNode.status, 200);

  const httpsWs = await httpReq(relayPort, "POST", "/app/workspace/v1/pair", {
    host: lanHost,
    headers: { "x-forwarded-proto": "https" },
    body: { code: "123" },
  });
  assert.equal(httpsWs.status, 200);

  // Plain HTTP /app/login-code + /app/api/me MUST work over LAN HTTP
  const loginRes = await httpReq(relayPort, "POST", "/app/login-code", {
    host: lanHost,
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(loginRes.status, 200);
  const cookie = (getSetCookies(loginRes)[0] || "").split(";")[0];

  const apiRes = await httpReq(relayPort, "GET", "/app/api/me", {
    host: lanHost,
    cookie,
  });
  assert.equal(apiRes.status, 200);
});

test("5. Prod mode (AMADEUS_CORE_ONLY unset): cookies always Secure, LAN/foreign hosts rejected for pages and snapshots", async (t) => {
  applyEnv(t, {});
  const { relayPort } = await setupRelayFixture(t);

  // Cookies ALWAYS include ; Secure even on plain HTTP
  const appLogin = await httpReq(relayPort, "POST", "/app/login-code", { body: { code: "ABCD-EFGH" } });
  assert.equal(appLogin.status, 200);
  assert.match(getSetCookies(appLogin)[0] || "", /;\s*Secure\b/);

  const adminLogin = await httpReq(relayPort, "POST", "/admin/auth/verify-code", { body: { code: "ABCD-EFGH" } });
  assert.equal(adminLogin.status, 200);
  assert.match(getSetCookies(adminLogin)[0] || "", /;\s*Secure\b/);

  const pageLogin = await httpReq(relayPort, "POST", "/_page-api/auth/verify-code", { body: { code: "ABCD-EFGH" } });
  assert.equal(pageLogin.status, 200);
  assert.match(getSetCookies(pageLogin)[0] || "", /;\s*Secure\b/);

  const logout = await httpReq(relayPort, "POST", "/app/logout");
  assert.equal(logout.status, 200);
  for (const c of getSetCookies(logout)) {
    assert.match(c, /;\s*Secure\b/);
  }

  // Default prod host works
  const prodSnap = await httpReq(relayPort, "GET", "/snapshots/snap_prod", { host: "amadeus.master-ferrari.com" });
  assert.equal(prodSnap.status, 200);
  const prodPage = await httpReq(relayPort, "GET", "/master_ferrari/my-page", { host: "amadeus.master-ferrari.com" });
  assert.equal(prodPage.status, 200);

  // LAN and foreign hosts MUST be rejected in prod mode
  for (const badHost of ["192.168.1.50:24881", "my-pc.local:24881", "localhost:24881", "evil.example.org"]) {
    const badSnap = await httpReq(relayPort, "GET", "/snapshots/snap_prod", { host: badHost });
    assert.equal(badSnap.status, 405, `snapshot must be rejected on ${badHost} in prod`);
    const badPage = await httpReq(relayPort, "GET", "/master_ferrari/my-page", { host: badHost });
    assert.equal(badPage.status, 405, `page must be rejected on ${badHost} in prod`);
  }
});
