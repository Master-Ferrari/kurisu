import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createRelay } from "./relay.mjs";

function httpReq(port, method, reqPath, { body = null, cookie = "" } = {}) {
  const payload = body !== null ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          connection: "close",
          ...(cookie ? { cookie } : {}),
          ...(payload !== null
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
            : {}),
        },
      },
      (r) => {
        const chunks = [];
        r.on("data", (c) => chunks.push(c));
        r.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: r.statusCode,
            headers: r.headers,
            body: text ? JSON.parse(text) : {},
          });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test("relay callChatApiJson and proxyToChatApi retry transparently across brief chat-api restart", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kurisu-relay-retry-"));
  const adminKey = "a".repeat(48);
  const chatApiKey = "b".repeat(48);

  // Reserve a free port for fake chat-api, then close it so connections are initially refused
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const chatPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  const relay = createRelay({
    adminKey,
    dataDir,
    chatApiKey,
    chatApiPort: chatPort,
    allowedUsers: new Set(["364441410"]),
    chatApiRetryAttempts: 12,
    chatApiRetryDelayMs: 40,
  });

  await new Promise((r) => relay.publicApi.listen(0, "127.0.0.1", r));
  const relayPort = relay.publicApi.address().port;

  const received = [];
  let fakeChatApi = null;

  function startFakeChatApi() {
    fakeChatApi = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const parsed = raw ? JSON.parse(raw) : {};
        received.push({ url: req.url, method: req.method, owner: req.headers["x-amadeus-owner"] || "", body: parsed });
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        if (req.url === "/internal/login-code/redeem") {
          res.end(JSON.stringify({ ok: true, owner: "364441410", topic: 0 }));
        } else {
          res.end(JSON.stringify({ ok: true, echoed: parsed }));
        }
      });
    });
    return new Promise((r) => fakeChatApi.listen(chatPort, "127.0.0.1", r));
  }

  try {
    // 1. Test callChatApiJson retry: chat-api comes up 100ms AFTER /app/login-code arrives
    setTimeout(() => { startFakeChatApi(); }, 100);
    const loginRes = await httpReq(relayPort, "POST", "/app/login-code", { body: { code: "123456" } });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.body.ok, true);
    const setCookie = Array.isArray(loginRes.headers["set-cookie"])
      ? loginRes.headers["set-cookie"][0]
      : loginRes.headers["set-cookie"];
    const appCookie = String(setCookie || "").split(";")[0];
    assert.match(appCookie, /^amadeus_app=/);

    const fileRoute = "/app/api/owner-files";
    const read = { device: "offline", op: "read", path: "/example" };
    assert.equal((await httpReq(relayPort, "POST", fileRoute, { body: read })).status, 401);
    assert.equal((await httpReq(relayPort, "POST", fileRoute, { cookie: appCookie, body: read })).status, 404);
    assert.equal((await httpReq(relayPort, "POST", fileRoute, {
      cookie: appCookie, body: { ...read, op: "write" },
    })).status, 400);
    assert.equal(received.filter(x => x.url === fileRoute).length, 0);

    // 2. Simulate chat-api going down for 120ms right before POST /app/api/sessions/send
    fakeChatApi.closeAllConnections?.();
    await new Promise((r) => fakeChatApi.close(r));
    fakeChatApi = null;
    setTimeout(() => { startFakeChatApi(); }, 120);

    const sendRes = await httpReq(relayPort, "POST", "/app/api/sessions/send", {
      cookie: appCookie,
      body: { sessionKey: "v3:codex:364441410:abc", message: "survives-restart", clientMessageId: "cm_relay_0001" },
    });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.body.ok, true);
    assert.equal(sendRes.body.echoed.message, "survives-restart");
    assert.equal(sendRes.body.echoed.clientMessageId, "cm_relay_0001");
    assert.equal(received.filter((x) => x.url === "/app/api/sessions/send").length, 1);
  } finally {
    relay.publicApi.closeAllConnections?.();
    await new Promise((r) => relay.publicApi.close(r));
    if (fakeChatApi) {
      fakeChatApi.closeAllConnections?.();
      await new Promise((r) => fakeChatApi.close(r));
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
