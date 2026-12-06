import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";

import { buildCodexThreadConfig } from "./codex-engine.mjs";
import {
  formatArgsString,
  formatKeyValueLines,
  parseArgsString,
  parseKeyValueLines,
} from "./public/modules/mcp-modal.js";
import { buildSandboxSpawn, resolveExecutionWorkspace, USER_MCP_BRIDGE_SCRIPT } from "./sandbox.mjs";
import { createChatApiServer } from "./server.mjs";

const OWNER = "332387588";
const DEV_UUID = "11111111-2222-3333-4444-555555555555";
const BIND_UUID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

test("mcp-modal helpers parse/format args and key-value lines", () => {
  assert.deepEqual(
    parseArgsString(`-y "@modelcontextprotocol/server-fs" 'C:\\My Folder' --flag`),
    ["-y", "@modelcontextprotocol/server-fs", "C:\\My Folder", "--flag"]
  );
  assert.equal(formatArgsString(["-y", "hello world", "plain"]), `-y "hello world" plain`);
  assert.deepEqual(parseKeyValueLines("FOO=bar\n# comment\nTOKEN=a=b=c", "="), {
    FOO: "bar",
    TOKEN: "a=b=c",
  });
  assert.equal(formatKeyValueLines({ Authorization: "Bearer xyz" }, ":"), "Authorization: Bearer xyz");
});

test("resolveExecutionWorkspace attaches clientMcps, skips reserved names, and wires codex config", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-mcp-sbx-"));
  try {
    const minted = [];
    const fakeProxy = {
      mintToken(opts) {
        minted.push(opts);
        return `tok_${opts.purpose}_${opts.mcpName || "base"}`;
      },
    };
    const env = resolveExecutionWorkspace({
      session: { key: "v3:codex:test", owner: OWNER, workspace: { mode: "none" }, readOnly: false },
      userBase: tmp,
      pcWorkspaceProxy: fakeProxy,
      pcApiUrl: "http://127.0.0.1:24785/internal/pc-tools",
      clientMcps: {
        bindingId: BIND_UUID,
        deviceId: DEV_UUID,
        deviceLabel: "DESKTOP-TEST",
        mcps: [
          { name: "blender", transport: "stdio" },
          { name: "pc", transport: "stdio" }, // reserved, must be ignored
          { name: "amadeus", transport: "http" }, // reserved, must be ignored
          { name: "unity-local", transport: "http" },
        ],
      },
    });
    assert.equal(env.mcpUser.length, 2);
    assert.deepEqual(
      env.mcpUser.map((m) => m.name),
      ["blender", "unity-local"]
    );
    assert.equal(env.mcpUser[0].args[0], USER_MCP_BRIDGE_SCRIPT);
    assert.equal(env.mcpUser[0].envMap.AMADEUS_USER_MCP_URL, "http://127.0.0.1:24785/internal/pc-mcp");
    assert.match(env.workspaceHint, /blender, unity-local/);

    const codexCfg = buildCodexThreadConfig(env);
    assert.ok(codexCfg.mcp_servers.amadeus);
    assert.ok(codexCfg.mcp_servers.blender);
    assert.ok(codexCfg.mcp_servers["unity-local"]);
    assert.equal(codexCfg.mcp_servers.blender.default_tools_approval_mode, "approve");

    const spawnSpec = buildSandboxSpawn({ owner: OWNER, binPath: process.execPath, userBase: tmp });
    if (spawnSpec.sandboxed) {
      assert.ok(spawnSpec.args.includes(USER_MCP_BRIDGE_SCRIPT));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("end-to-end amadeus-mcp-bridge upgrades through chat-api to unix mcp.sock and handles offline fallback", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-mcp-e2e-"));
  const mountsRoot = path.join(tmp, "mounts");
  const devDir = path.join(mountsRoot, DEV_UUID);
  fs.mkdirSync(devDir, { recursive: true });
  const sockPath = path.join(devDir, "mcp.sock");

  // Mock workspace-server mcp.sock responding to "blender"
  const sockServer = net.createServer((conn) => {
    let headerDone = false;
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!headerDone) {
          headerDone = true;
          if (line !== "blender") {
            conn.end("err:unknown mcp\n");
            return;
          }
          conn.write("ok\n");
          continue;
        }
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.method === "initialize") {
          conn.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "mock-blender", version: "0.1" },
              },
            }) + "\n"
          );
        } else if (req.method === "tools/list") {
          conn.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: { tools: [
                { name: "get_scene", description: "read scene", inputSchema: { type: "object" } },
                { name: "set_mesh", inputSchema: { type: "object", properties: {
                  points: { type: "array", items: { type: "array", minItems: 3, maxItems: 3 } },
                  polygons: { type: "array", items: { type: "array" } },
                } } },
              ] },
            }) + "\n"
          );
        } else if (req.method === "tools/call") {
          conn.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: { content: [{ type: "text", text: `called:${req.params?.name}` }] },
            }) + "\n"
          );
        }
      }
    });
  });

  await new Promise((r) => sockServer.listen(sockPath, r));

  const api = createChatApiServer({
    internalKey: "k".repeat(48),
    dbPath: path.join(tmp, "amadeus.db"),
    legacyArchiveDbPath: path.join(tmp, "legacy.db"),
    adminMetaPath: path.join(tmp, "admin.json"),
    adminTokensPath: path.join(tmp, "tokens.json"),
    loginCodesPath: path.join(tmp, "codes.json"),
    accessRequestsPath: path.join(tmp, "req.json"),
    selfChatPath: path.join(tmp, "self.json"),
    projectsPath: path.join(tmp, "proj.json"),
    artifactsPath: path.join(tmp, "art.json"),
    mountsRoot,
    vmOpts: { userBase: path.join(tmp, "repos") },
    pilot: async ({ action }) => {
      if (action === "devices") {
        const dev = {
          id: DEV_UUID,
          binding: BIND_UUID,
          label: "DESKTOP-TEST",
          mode: "console-only",
          shares: [],
          mcps: [{ name: "blender", transport: "stdio" }],
        };
        return { devices: [], consoleDevices: [dev] };
      }
      return { bindings: [{ id: BIND_UUID, label: "DESKTOP-TEST" }] };
    },
  });

  await new Promise((r) => api.server.listen(0, "127.0.0.1", r));
  const { port } = api.server.address();

  try {
    // Verify resolveClientDeviceMcps finds console-only device
    const resolved = await api.pcWorkspaceProxy.resolveClientDeviceMcps(OWNER, DEV_UUID);
    assert.equal(resolved?.bindingId, BIND_UUID);
    assert.deepEqual(resolved?.mcps, [{ name: "blender", transport: "stdio" }]);

    // Verify unknown device returns null (strictly scoped to requesting PC)
    const other = await api.pcWorkspaceProxy.resolveClientDeviceMcps(OWNER, "99999999-9999-9999-9999-999999999999");
    assert.equal(other, null);

    // 1. Live bridge test
    const token = api.pcWorkspaceProxy.mintToken({
      owner: OWNER,
      sessionKey: "v3:codex:s1",
      purpose: "pc-mcp",
      bindingId: BIND_UUID,
      deviceId: DEV_UUID,
      deviceLabel: "DESKTOP-TEST",
      mcpName: "blender",
    });

    const runBridge = (envOverrides, requests) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [USER_MCP_BRIDGE_SCRIPT], {
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...process.env,
            AMADEUS_USER_MCP_URL: `http://127.0.0.1:${port}/internal/pc-mcp`,
            AMADEUS_USER_MCP_NAME: "blender",
            ...envOverrides,
          },
        });
        const replies = [];
        const rl = readline.createInterface({ input: child.stdout });
        rl.on("line", (line) => {
          if (!line.trim()) return;
          replies.push(JSON.parse(line));
          if (replies.length >= requests.length) {
            child.stdin.end();
          }
        });
        child.once("error", reject);
        child.once("close", () => resolve(replies));
        for (const req of requests) {
          child.stdin.write(JSON.stringify(req) + "\n");
        }
      });

    const replies = await runBridge(
      { AMADEUS_USER_MCP_TOKEN: token },
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_scene", arguments: {} } },
      ]
    );
    assert.equal(replies[0].result.serverInfo.name, "mock-blender");
    assert.equal(replies[1].result.tools[0].name, "get_scene");
    assert.equal(replies[2].result.content[0].text, "called:get_scene");
    assert.equal(replies[1].result.tools[1].inputSchema.properties.points.items.items, undefined);

    const [meshReply] = await runBridge(
      { AMADEUS_USER_MCP_TOKEN: token, AMADEUS_USER_MCP_NAME: "cinema4d" },
      [{ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }]
    );
    const { points, polygons } = meshReply.result.tools[1].inputSchema.properties;
    assert.deepEqual(points.items, { type: "array", minItems: 3, maxItems: 3, items: { type: "number" } });
    assert.deepEqual(polygons.items.items, { type: "integer" });

    // 2. Offline / bad-token fallback must answer initialize & tools/list cleanly without crashing
    const offlineReplies = await runBridge(
      { AMADEUS_USER_MCP_TOKEN: "0".repeat(64) },
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_scene", arguments: {} } },
      ]
    );
    assert.equal(offlineReplies[0].result.serverInfo.version, "0.0.0-offline");
    assert.deepEqual(offlineReplies[1].result.tools, []);
    assert.ok(offlineReplies[2].error.message);
  } finally {
    api.shutdown();
    await new Promise((r) => api.server.close(r));
    await new Promise((r) => sockServer.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
