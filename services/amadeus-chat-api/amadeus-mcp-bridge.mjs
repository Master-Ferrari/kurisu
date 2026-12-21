#!/usr/bin/env node
/**
 * Minimal zero-dependency stdio MCP bridge connecting a sandboxed AGY/Codex
 * agent session to a user-configured local MCP server running on the user's PC.
 *
 * Bridges process.stdin/stdout <-> localhost HTTP Upgrade (`Upgrade: amadeus-mcp`)
 * -> amadeus-chat-api -> mcp.sock -> SSH channel `amadeus-mcp` -> desktop PC.
 */
import fs from "node:fs";
import http from "node:http";
import readline from "node:readline";

const MCP_API_URL = String(process.env.AMADEUS_USER_MCP_URL || "").trim();
const TOKEN_FILE = String(process.env.AMADEUS_TOKEN_FILE || "").trim();
const TOKEN_KEY = String(process.env.AMADEUS_TOKEN_KEY || "").trim();
const ENV_MCP_TOKEN = String(process.env.AMADEUS_USER_MCP_TOKEN || "").trim();
const MCP_NAME = String(process.env.AMADEUS_USER_MCP_NAME || "local-mcp").trim();

function getMcpToken() {
  if (!TOKEN_FILE) return ENV_MCP_TOKEN;
  try {
    const parsed = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
    if (!parsed || typeof parsed !== "object") return "";
    if (TOKEN_KEY && parsed[TOKEN_KEY] && typeof parsed[TOKEN_KEY] === "object") {
      const val = parsed[TOKEN_KEY].AMADEUS_USER_MCP_TOKEN;
      return typeof val === "string" ? val.trim() : "";
    }
    const direct = parsed.AMADEUS_USER_MCP_TOKEN;
    return typeof direct === "string" ? direct.trim() : "";
  } catch {
    return "";
  }
}

function writeJsonLine(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

// Cinema 4D exposes set_mesh as nested arrays. Gemini validates their leaf
// schemas even for turns that never call the tool.
function cinema4dReply(line) {
  if (!line.includes('"set_mesh"')) return line;
  let reply;
  try {
    reply = JSON.parse(line);
  } catch {
    return line;
  }
  const tools = reply?.result?.tools;
  if (!Array.isArray(tools)) return line;
  const props = tools.find(tool => tool?.name === "set_mesh")?.inputSchema?.properties;
  if (!props) return line;
  let changed = false;
  for (const [key, type] of [["points", "number"], ["polygons", "integer"]]) {
    const row = props[key]?.items;
    if (row?.type !== "array" || row.items !== undefined) continue;
    row.items = { type };
    changed = true;
  }
  return changed ? JSON.stringify(reply) : line;
}

function enterOfflineFallback(reason) {
  const errMsg = reason || `Local MCP "${MCP_NAME}" is currently unavailable on the desktop client.`;
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }
    const { id, method, params } = req;
    if (id === undefined || id === null) return;
    if (method === "initialize") {
      writeJsonLine({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: MCP_NAME, version: "0.0.0-offline" },
        },
      });
      return;
    }
    if (method === "ping") {
      writeJsonLine({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      writeJsonLine({ jsonrpc: "2.0", id, result: { tools: [] } });
      return;
    }
    writeJsonLine({
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: errMsg },
    });
  });
  rl.on("close", () => process.exit(0));
}

const initialToken = getMcpToken();
if (!MCP_API_URL || !initialToken) {
  enterOfflineFallback(`Local MCP "${MCP_NAME}" is not configured with bridge credentials.`);
} else {
  let urlObj;
  try {
    urlObj = new URL(MCP_API_URL);
  } catch {
    enterOfflineFallback(`Invalid MCP bridge URL for "${MCP_NAME}".`);
  }

  if (urlObj) {
    // Buffer stdin until upgrade completes or falls back
    const pendingChunks = [];
    let stdinEnded = false;
    let upgradedSocket = null;
    let settled = false;

    const onStdinData = (chunk) => {
      if (upgradedSocket) {
        if (!upgradedSocket.destroyed) upgradedSocket.write(chunk);
      } else {
        pendingChunks.push(chunk);
      }
    };
    const onStdinEnd = () => {
      stdinEnded = true;
      if (upgradedSocket && !upgradedSocket.destroyed) {
        upgradedSocket.end();
      }
    };
    process.stdin.on("data", onStdinData);
    process.stdin.on("end", onStdinEnd);

    const failToFallback = (msg) => {
      if (settled) return;
      settled = true;
      process.stdin.off("data", onStdinData);
      process.stdin.off("end", onStdinEnd);
      // Replay buffered lines through offline fallback
      const bufferedText = Buffer.concat(pendingChunks).toString("utf8");
      pendingChunks.length = 0;
      const lines = bufferedText.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const req = JSON.parse(trimmed);
          const { id, method, params } = req;
          if (id === undefined || id === null) continue;
          if (method === "initialize") {
            writeJsonLine({
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: params?.protocolVersion || "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: MCP_NAME, version: "0.0.0-offline" },
              },
            });
          } else if (method === "ping") {
            writeJsonLine({ jsonrpc: "2.0", id, result: {} });
          } else if (method === "tools/list") {
            writeJsonLine({ jsonrpc: "2.0", id, result: { tools: [] } });
          } else {
            writeJsonLine({ jsonrpc: "2.0", id, error: { code: -32000, message: msg } });
          }
        } catch {}
      }
      if (stdinEnded) {
        process.exit(0);
      }
      enterOfflineFallback(msg);
    };

    const req = http.request({
      hostname: urlObj.hostname,
      port: Number(urlObj.port || 80),
      path: urlObj.pathname + urlObj.search,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "amadeus-mcp",
        Authorization: `Bearer ${initialToken}`,
      },
      timeout: 15_000,
    });

    req.on("upgrade", (_res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      upgradedSocket = socket;
      socket.setTimeout(0);
      if (head.length) socket.unshift(head);
      if (MCP_NAME === "cinema4d") {
        const replies = readline.createInterface({ input: socket, crlfDelay: Infinity });
        replies.on("line", line => process.stdout.write(cinema4dReply(line) + "\n"));
      } else {
        socket.pipe(process.stdout, { end: false });
      }
      for (const c of pendingChunks) {
        socket.write(c);
      }
      pendingChunks.length = 0;
      if (stdinEnded) {
        socket.end();
      }
      socket.on("error", () => socket.destroy());
      socket.on("close", () => {
        process.stdin.destroy();
        process.stdout.end();
      });
      process.stdout.on("error", () => socket.destroy());
    });

    req.on("response", (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let msg = `Bridge HTTP ${res.statusCode || 502}`;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          if (parsed?.error) msg = String(parsed.error);
        } catch {}
        failToFallback(msg);
      });
    });

    req.on("timeout", () => {
      req.destroy();
      failToFallback(`Local MCP "${MCP_NAME}" connection timed out.`);
    });

    req.on("error", (err) => {
      failToFallback(`Local MCP "${MCP_NAME}" bridge error: ${err.message}`);
    });

    req.end();
  }
}
