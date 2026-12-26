import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createRelay } from "./relay.mjs";

function httpReq(port, method, reqPath, { body = null, cookie = "", headers = {} } = {}) {
  const payload = body !== null ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          host: "amadeus.master-ferrari.com",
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

test("relay routes /<username>/<pagename>, isolates amadeus_page cookie from /app/api, and supports /app/page-sso", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kurisu-relay-pages-"));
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
      });
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      if (req.url === "/internal/login-code/redeem") {
        res.end(JSON.stringify({ ok: true, owner: "364441410", topic: 0 }));
      } else {
        res.end(JSON.stringify({ ok: true, pageUser: req.headers["x-amadeus-page-user"] || null }));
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
    await new Promise((r) => relay.publicApi.close(r));
    await new Promise((r) => fakeChatApi.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // 1. Spoofed x-amadeus-page-user header is stripped when no amadeus_page cookie is present
  const anonPage = await httpReq(relayPort, "GET", "/master_ferrari/my-page", {
    headers: { "x-amadeus-page-user": "364441410" },
  });
  assert.equal(anonPage.status, 200);
  assert.equal(anonPage.json.pageUser, null);

  // 2. Page auth verify-code sets amadeus_page cookie (NOT amadeus_app)
  const verifyRes = await httpReq(relayPort, "POST", "/_page-api/auth/verify-code", {
    body: { code: "ABCD-EFGH" },
  });
  assert.equal(verifyRes.status, 200);
  const pageCookie = String(verifyRes.headers["set-cookie"] || "").split(";")[0];
  assert.match(pageCookie, /^amadeus_page=364441410\./);

  // 3. amadeus_page cookie grants x-amadeus-page-user on /<username>/<pagename> and /_page-api/<id>/sql
  const authedPage = await httpReq(relayPort, "GET", "/master_ferrari/my-page", { cookie: pageCookie });
  assert.equal(authedPage.status, 200);
  assert.equal(authedPage.json.pageUser, "364441410");

  const sqlReq = await httpReq(relayPort, "POST", "/_page-api/aabbcc112233/sql", {
    cookie: pageCookie,
    body: { sql: "SELECT 1" },
  });
  assert.equal(sqlReq.status, 200);
  assert.equal(sqlReq.json.pageUser, "364441410");

  const rpcReq = await httpReq(relayPort, "POST", "/_page-api/aabbcc112233/rpc", {
    cookie: pageCookie,
    body: { fn: "click", args: {} },
  });
  assert.equal(rpcReq.status, 200);
  assert.equal(rpcReq.json.pageUser, "364441410");

  const syncReq = await httpReq(relayPort, "POST", "/_page-api/aabbcc112233/sync", {
    cookie: pageCookie,
    body: { baseRev: 0, actions: [] },
  });
  assert.equal(syncReq.status, 200);
  assert.equal(syncReq.json.pageUser, "364441410");

  const assetsApiReq = await httpReq(relayPort, "GET", "/_page-api/aabbcc112233/assets", {
    cookie: pageCookie,
  });
  assert.equal(assetsApiReq.status, 200);
  assert.equal(assetsApiReq.json.pageUser, "364441410");

  // 3b. /_page-assets/<id>/<path> preserves query string (?v=&exp=&sig=) and passes amadeus_page cookie
  const assetReq = await httpReq(relayPort, "GET", "/_page-assets/aabbcc112233/docs/vkr.docx?v=abc123&exp=9999999999&sig=deadbeef", {
    cookie: pageCookie,
  });
  assert.equal(assetReq.status, 200);
  assert.equal(assetReq.json.pageUser, "364441410");
  assert.equal(
    received[received.length - 1].url,
    "/_page-assets/aabbcc112233/docs/vkr.docx?v=abc123&exp=9999999999&sig=deadbeef"
  );

  // 4. CRITICAL SECURITY CHECK: amadeus_page cookie NEVER grants access to /app/api/*
  const appApiRes = await httpReq(relayPort, "GET", "/app/api/me", { cookie: pageCookie });
  assert.equal(appApiRes.status, 401);

  // 5. /app/page-sso bridges amadeus_app cookie into amadeus_page cookie and redirects safely
  const appLogin = await httpReq(relayPort, "POST", "/app/login-code", { body: { code: "ABCD-EFGH" } });
  assert.equal(appLogin.status, 200);
  const appCookie = String(appLogin.headers["set-cookie"] || "").split(";")[0];
  assert.match(appCookie, /^amadeus_app=364441410\./);

  const ssoRes = await httpReq(relayPort, "GET", "/app/page-sso?next=/master_ferrari/my-page", {
    cookie: appCookie,
  });
  assert.equal(ssoRes.status, 302);
  assert.equal(ssoRes.headers.location, "/master_ferrari/my-page");
  assert.match(String(ssoRes.headers["set-cookie"] || ""), /^amadeus_page=364441410\./);

  // Open redirect protection on /app/page-sso
  const badSso = await httpReq(relayPort, "GET", "/app/page-sso?next=https://evil.example/phish", {
    cookie: appCookie,
  });
  assert.equal(badSso.status, 302);
  assert.equal(badSso.headers.location, "/app/");
});
