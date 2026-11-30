import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { GatewayClient } from "./gateway-client.mjs";
import {
  classifySession,
  formatHistoryMessages,
  isSessionOwnedBy,
  isValidOwner,
  mintProjectSessionKey,
  resolveAgentForOwner,
} from "./user-scope.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

const PORT = Number(process.env.AMADEUS_CHAT_PORT || 24785);
const HOST = process.env.AMADEUS_CHAT_HOST || "127.0.0.1";
const OPENCLAW_CONFIG_PATH =
  process.env.OPENCLAW_CONFIG_PATH || "/home/nv1c56f5f39540/.openclaw/openclaw.json";
const INTERNAL_KEY_PATH =
  process.env.AMADEUS_CHAT_KEY_PATH || "/etc/kurisu-connect/chat-api.key";

function digest(str) {
  return crypto.createHash("sha256").update(str).digest();
}

function pilotCall(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn("sudo", ["-n", "/opt/kurisu-connect/pilot-files"], {
      timeout: 8000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    child.once("error", reject);
    child.stdin.on("error", () => {});
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error(stderr.trim() || `pilot-files exit ${code}`));
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

async function readJsonBody(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error("Payload too large"), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON"), { status: 400 });
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

export function createChatApiServer({ gateway, openclawConfig, internalKey, pilot = pilotCall }) {
  const expectedKeyDigest = digest(internalKey);
  /** @type {Map<string, Set<http.ServerResponse>>} */
  const sseClients = new Map();

  function broadcastToOwner(owner, eventName, payload) {
    const set = sseClients.get(owner);
    if (!set || set.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of set) {
      try {
        res.write(frame);
      } catch {
        set.delete(res);
      }
    }
  }

  function handleGatewayEvent(evt) {
    const p = evt?.payload;
    if (!p || typeof p !== "object") return;
    const sk = p.sessionKey;
    if (typeof sk !== "string") return;
    const m = sk.match(/^agent:(?:main|admin):(?:telegram|amadeus):direct:([1-9]\d{0,18})(?::|$)/);
    if (!m) return;
    const owner = m[1];
    if (evt.event === "chat") {
      broadcastToOwner(owner, "chat", {
        sessionKey: sk,
        runId: p.runId,
        state: p.state,
        message: p.message,
        errorMessage: p.errorMessage,
      });
    } else if (evt.event === "agent" && p.stream === "tool") {
      broadcastToOwner(owner, "tool", {
        sessionKey: sk,
        runId: p.runId,
        data: p.data,
      });
    }
  }

  function authenticateApi(req) {
    const key = String(req.headers["x-amadeus-internal-key"] || "");
    if (!key || !crypto.timingSafeEqual(digest(key), expectedKeyDigest)) {
      throw Object.assign(new Error("Unauthorized internal caller"), { status: 403 });
    }
    const owner = String(req.headers["x-amadeus-owner"] || "");
    if (!isValidOwner(owner)) {
      throw Object.assign(new Error("Missing or invalid X-Amadeus-Owner"), { status: 401 });
    }
    return owner;
  }

  const staticFiles = {
    "/app": { file: "index.html", type: "text/html; charset=utf-8" },
    "/app/": { file: "index.html", type: "text/html; charset=utf-8" },
    "/app/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
    "/app/app.js": { file: "app.js", type: "application/javascript; charset=utf-8" },
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;

    try {
      if (pathname === "/health") {
        return sendJson(res, 200, { ok: true, gatewayReady: Boolean(gateway?.ready) });
      }

      if (req.method === "GET" && staticFiles[pathname]) {
        const asset = staticFiles[pathname];
        const content = await fsp.readFile(path.join(PUBLIC_DIR, asset.file));
        res.writeHead(200, {
          "Content-Type": asset.type,
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(content);
        return;
      }

      if (!pathname.startsWith("/app/api/")) {
        return sendJson(res, 404, { error: "Not found" });
      }

      const owner = authenticateApi(req);
      const agentId = resolveAgentForOwner(owner, openclawConfig);

      // GET /app/api/me
      if (req.method === "GET" && pathname === "/app/api/me") {
        let folder = null;
        let pairedDevices = [];
        try {
          const d = await pilot({ action: "devices", user: owner });
          const active = d?.devices?.[0];
          if (active) {
            folder = {
              connected: true,
              name: active.shares?.[0]?.name || "project",
              deviceShortId: String(active.id || "").slice(0, 8),
            };
          }
          const b = await pilot({ action: "bindings", user: owner });
          if (Array.isArray(b?.bindings)) {
            pairedDevices = b.bindings.map((x) => ({ label: x.label || "PC" }));
          }
        } catch {
          // non-fatal
        }
        return sendJson(res, 200, {
          owner,
          agentId,
          role: agentId === "admin" ? "admin" : "user",
          folder: folder || { connected: false },
          pairedDevices,
          thinkingDefault: openclawConfig?.agents?.defaults?.thinkingDefault || "medium",
        });
      }

      // GET /app/api/sessions
      if (req.method === "GET" && pathname === "/app/api/sessions") {
        const result = await gateway.request("sessions.list", { limit: 200 });
        const all = Array.isArray(result?.sessions) ? result.sessions : [];
        const owned = all
          .filter((s) => isSessionOwnedBy(s.key || s.sessionKey, owner))
          .map(classifySession)
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        return sendJson(res, 200, { sessions: owned });
      }

      // POST /app/api/sessions (create new Amadeus project session)
      if (req.method === "POST" && pathname === "/app/api/sessions") {
        const body = await readJsonBody(req);
        const title = typeof body.title === "string" ? body.title.trim().slice(0, 80) : "";
        const key = mintProjectSessionKey(agentId, owner);
        if (title) {
          await gateway.request("sessions.patch", { key, label: title }).catch(() => {});
        }
        return sendJson(res, 200, {
          session: {
            key,
            agentId,
            source: "amadeus",
            title: title || "Новый проект",
            updatedAt: Date.now(),
            createdAt: Date.now(),
          },
        });
      }

      // GET /app/api/sessions/history?key=...
      if (req.method === "GET" && pathname === "/app/api/sessions/history") {
        const key = urlObj.searchParams.get("key") || "";
        if (!isSessionOwnedBy(key, owner)) {
          return sendJson(res, 403, { error: "Session does not belong to this user" });
        }
        const limit = Math.min(Math.max(Number(urlObj.searchParams.get("limit") || 120), 1), 300);
        const hist = await gateway.request("chat.history", { sessionKey: key, limit });
        return sendJson(res, 200, {
          sessionKey: key,
          messages: formatHistoryMessages(hist?.messages),
        });
      }

      // POST /app/api/sessions/send
      if (req.method === "POST" && pathname === "/app/api/sessions/send") {
        const body = await readJsonBody(req);
        const key = String(body.sessionKey || "");
        const message = typeof body.message === "string" ? body.message.trim() : "";
        const thinking = ["off", "low", "medium", "high"].includes(body.thinking)
          ? body.thinking
          : undefined;
        const deliver = Boolean(body.deliver) && key.includes(":telegram:direct:");
        if (!isSessionOwnedBy(key, owner)) {
          return sendJson(res, 403, { error: "Session does not belong to this user" });
        }
        if (!message) {
          return sendJson(res, 400, { error: "Message cannot be empty" });
        }
        const runId = crypto.randomUUID();
        const resp = await gateway.request(
          "chat.send",
          {
            sessionKey: key,
            message,
            ...(thinking ? { thinking } : {}),
            deliver,
            idempotencyKey: runId,
          },
          60000
        );
        return sendJson(res, 200, { ok: true, runId: resp?.runId || runId, status: resp?.status });
      }

      // POST /app/api/sessions/abort
      if (req.method === "POST" && pathname === "/app/api/sessions/abort") {
        const body = await readJsonBody(req);
        const key = String(body.sessionKey || "");
        if (!isSessionOwnedBy(key, owner)) {
          return sendJson(res, 403, { error: "Session does not belong to this user" });
        }
        await gateway.request("chat.abort", {
          sessionKey: key,
          ...(body.runId ? { runId: String(body.runId) } : {}),
        });
        return sendJson(res, 200, { ok: true });
      }

      // GET /app/api/events (SSE stream scoped strictly to owner)
      if (req.method === "GET" && pathname === "/app/api/events") {
        req.setTimeout(0);
        res.setTimeout(0);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ owner, ts: Date.now() })}\n\n`);
        let set = sseClients.get(owner);
        if (!set) {
          set = new Set();
          sseClients.set(owner, set);
        }
        set.add(res);
        const keepalive = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {
            clearInterval(keepalive);
          }
        }, 20000);
        req.on("close", () => {
          clearInterval(keepalive);
          set.delete(res);
          if (set.size === 0) sseClients.delete(owner);
        });
        return;
      }

      return sendJson(res, 404, { error: "Unknown API route" });
    } catch (err) {
      const status = err?.status || 500;
      sendJson(res, status, { error: status < 500 ? err.message : `Server error: ${err.message}` });
    }
  });

  return { server, handleGatewayEvent };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const openclawConfig = JSON.parse(fs.readFileSync(OPENCLAW_CONFIG_PATH, "utf8"));
  const gatewayToken = openclawConfig?.gateway?.auth?.token;
  if (!gatewayToken) throw new Error("Missing gateway.auth.token in openclaw.json");
  const internalKey = fs.readFileSync(INTERNAL_KEY_PATH, "utf8").trim();
  if (internalKey.length < 32) throw new Error("chat-api.key must be at least 32 characters");

  let handlerRef = null;
  const gateway = new GatewayClient({
    url: `ws://127.0.0.1:${openclawConfig?.gateway?.port || 18789}`,
    token: gatewayToken,
    onEvent: (evt) => handlerRef?.(evt),
  });
  const { server, handleGatewayEvent } = createChatApiServer({
    gateway,
    openclawConfig,
    internalKey,
  });
  handlerRef = handleGatewayEvent;
  gateway.start();

  server.listen(PORT, HOST, () => {
    console.log(`[amadeus-chat-api] listening on http://${HOST}:${PORT}`);
  });
}
