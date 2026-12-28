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
  buildMcpModal,
  BUILTIN_AMADEUS_BINDING_ID,
  cloneMcpList,
  formatArgsString,
  formatKeyValueLines,
  formatMcpBadge,
  formatMcpSummary,
  hasMcpItem,
  parseArgsString,
  parseKeyValueLines,
  sameMcpSelection,
  toggleMcpItem,
} from "./public/modules/mcp-modal.js";
import { buildUnifiedDevicesList } from "./routes/devices.mjs";
import {
  buildSandboxSpawn,
  normalizeSessionMcps,
  resolveExecutionWorkspace,
  USER_MCP_BRIDGE_SCRIPT,
} from "./sandbox.mjs";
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

test("per-session MCP UI helpers, multi-PC sandbox resolution, and device listing", () => {
  const devices = [
    { bindingId: BIND_UUID, deviceId: DEV_UUID, label: "Pecarnya", number: 1, mcpOnline: true },
    { bindingId: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff", deviceId: "", label: "Laptop", number: 2, mcpOnline: false },
  ];
  let list = [];
  assert.equal(formatMcpSummary(list, devices), "не выбрано");
  assert.equal(formatMcpBadge(list, devices), "[мсп этого чата]");
  assert.equal(formatMcpBadge(list, devices, (s) => s, 12), "[мсп]");

  list = toggleMcpItem(list, { bindingId: BIND_UUID, deviceLabel: "Pecarnya", name: "cinema4d" }, devices);
  assert.equal(hasMcpItem(list, { bindingId: BIND_UUID }, "cinema4d", devices), true);
  assert.equal(formatMcpSummary(list, devices), "пк1·cinema4d");
  assert.equal(formatMcpBadge(list, devices), "[мсп этого чата:cinema4d]");
  assert.equal(formatMcpBadge(list, devices, (s) => s, 20), "[мсп:cinema4d]");

  const list2 = toggleMcpItem(list, { bindingId: devices[1].bindingId, deviceLabel: "Laptop", name: "blender" }, devices);
  assert.equal(sameMcpSelection(list, list2, devices), false);
  assert.equal(formatMcpSummary(list2, devices), "пк1·cinema4d, пк2·blender");

  const reordered = [list2[1], list2[0]];
  assert.equal(sameMcpSelection(list2, reordered, devices), true);
  assert.equal(cloneMcpList(list2).length, 2);

  // buildUnifiedDevicesList exposes console-only device MCPs and mcpOnline
  const unified = buildUnifiedDevicesList(
    {
      devices: [],
      consoleDevices: [
        {
          id: DEV_UUID,
          binding: BIND_UUID,
          label: "Pecarnya",
          mode: "console-only",
          shares: [],
          mcps: [{ name: "cinema4d", transport: "stdio" }, { name: "pc", transport: "stdio" }],
        },
      ],
    },
    { bindings: [{ id: BIND_UUID, label: "Pecarnya" }] }
  );
  assert.equal(unified.devices.length, 1);
  assert.equal(unified.devices[0].online, false);
  assert.equal(unified.devices[0].mcpOnline, true);
  assert.deepEqual(unified.devices[0].mcps, [{ name: "cinema4d", transport: "stdio" }]);

  // Multi-PC resolveExecutionWorkspace disambiguates colliding names and notes offline MCPs
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-mcp-multi-"));
  try {
    const minted = [];
    const fakeProxy = {
      mintToken(opts) {
        minted.push(opts);
        return `tok_${opts.bindingId}_${opts.mcpName}`;
      },
    };
    const env = resolveExecutionWorkspace({
      session: { key: "v3:codex:multi", owner: OWNER, workspace: { mode: "none" }, readOnly: false },
      userBase: tmp,
      pcWorkspaceProxy: fakeProxy,
      pcApiUrl: "http://127.0.0.1:24785/internal/pc-tools",
      sessionMcps: {
        active: [
          { bindingId: BIND_UUID, deviceId: DEV_UUID, deviceLabel: "PC-A", name: "blender", transport: "stdio" },
          { bindingId: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff", deviceId: "22222222-3333-4444-5555-666666666666", deviceLabel: "PC-B", name: "blender", transport: "http" },
        ],
        offline: [
          { bindingId: "cccccccc-dddd-eeee-ffff-111111111111", deviceLabel: "PC-C", name: "cinema4d" },
        ],
      },
    });
    assert.deepEqual(env.mcpUser.map((m) => m.name), ["blender", "blender_2"]);
    assert.equal(minted.find((t) => t.bindingId === BIND_UUID)?.mcpName, "blender");
    assert.equal(minted.find((t) => t.bindingId === "bbbbbbbb-cccc-dddd-eeee-ffffffffffff")?.mcpName, "blender");
    assert.match(env.workspaceHint, /- PC-A: blender\n- PC-B: blender_2/);
    assert.match(env.workspaceHint, /PC-C\/cinema4d/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("per-session MCP persistence, defaults inheritance, and resolveSessionMcps", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-mcp-sess-"));
  const internalKey = "k".repeat(48);
  const api = createChatApiServer({
    internalKey,
    enableTelegramPoller: false,
    dbPath: path.join(tmp, "amadeus.db"),
    legacyArchiveDbPath: path.join(tmp, "legacy.db"),
    adminMetaPath: path.join(tmp, "admin.json"),
    adminTokensPath: path.join(tmp, "tokens.json"),
    loginCodesPath: path.join(tmp, "codes.json"),
    accessRequestsPath: path.join(tmp, "req.json"),
    selfChatPath: path.join(tmp, "self.json"),
    projectsPath: path.join(tmp, "proj.json"),
    artifactsPath: path.join(tmp, "art.json"),
    vmOpts: { userBase: path.join(tmp, "repos") },
    pilot: async ({ action }) => {
      if (action === "devices") {
        return {
          devices: [],
          consoleDevices: [
            {
              id: DEV_UUID,
              binding: BIND_UUID,
              label: "Pecarnya",
              mode: "console-only",
              shares: [],
              mcps: [{ name: "cinema4d", transport: "stdio" }],
            },
          ],
        };
      }
      return { bindings: [{ id: BIND_UUID, label: "Pecarnya" }] };
    },
  });
  await new Promise((r) => api.server.listen(0, "127.0.0.1", r));
  const { port } = api.server.address();
  const headers = {
    "Content-Type": "application/json",
    "x-amadeus-internal-key": internalKey,
    "x-amadeus-owner": OWNER,
  };

  try {
    const sel = [{ bindingId: BIND_UUID, deviceLabel: "Pecarnya", name: "cinema4d" }];
    // 1. Save ungrouped default MCPs
    const defRes = await fetch(`http://127.0.0.1:${port}/app/api/projects/ungrouped-defaults`, {
      method: "POST",
      headers,
      body: JSON.stringify({ defaults: { mcps: sel } }),
    }).then((r) => r.json());
    assert.equal(defRes.ok, true);
    assert.deepEqual(defRes.ungroupedDefaults.mcps, normalizeSessionMcps(sel));

    // 2. New session inherits default MCPs
    const created = await fetch(`http://127.0.0.1:${port}/app/api/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "тест мсп", mirrorTelegram: false }),
    }).then((r) => r.json());
    assert.equal(created.ok, true);
    assert.deepEqual(created.session.mcps, normalizeSessionMcps(sel));

    // 3. resolveSessionMcps resolves active + offline entries
    const resolved = await api.pcWorkspaceProxy.resolveSessionMcps(OWNER, [
      ...sel,
      { bindingId: "99999999-9999-9999-9999-999999999999", deviceLabel: "OfflinePC", name: "blender" },
    ]);
    assert.equal(resolved.active.length, 1);
    assert.equal(resolved.active[0].name, "cinema4d");
    assert.equal(resolved.offline.length, 1);
    assert.equal(resolved.offline[0].name, "blender");

    // 4. Update session MCPs via /app/api/sessions/mcps
    const cleared = await fetch(`http://127.0.0.1:${port}/app/api/sessions/mcps`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionKey: created.session.key, mcps: [] }),
    }).then((r) => r.json());
    assert.equal(cleared.ok, true);
    assert.deepEqual(cleared.mcps, []);
  } finally {
    api.shutdown();
    await new Promise((r) => api.server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("built-in Amadeus plugins MCP works in MCP picker modal (even without PCs) and wires Codex config", () => {
  const builtinRef = { bindingId: BUILTIN_AMADEUS_BINDING_ID, builtin: true, name: "plugins" };
  let sel = toggleMcpItem([], builtinRef, []);
  assert.equal(sel.length, 1);
  assert.equal(hasMcpItem(sel, { bindingId: BUILTIN_AMADEUS_BINDING_ID, builtin: true }, "plugins", []), true);
  assert.equal(formatMcpSummary(sel, []), "Amadeus·plugins");
  assert.equal(formatMcpBadge(sel, []), "[мсп этого чата:plugins]");
  assert.equal(sameMcpSelection(sel, cloneMcpList(sel), []), true);

  // Picker modal renders Amadeus source and toggleable plugins item even with 0 PCs
  const modalState = { kind: "mcp-picker", sessionKey: "s1", initialMcps: [], draftMcps: [] };
  const overlay = buildMcpModal(
    {
      state: { cols: 90, rows: 30, sessions: [{ key: "s1", mcps: [] }], me: { devices: [] }, clientConnected: true },
      draw: () => {},
      getNative: () => null,
    },
    modalState
  );
  assert.ok(overlay);
  assert.equal(overlay.label, "мсп этого чата");
  assert.equal(overlay.items.find((i) => i.id === "mp-box")?.title, "мсп этого чата");
  const pcScroll = overlay.items.find((i) => i.id === "mp-pc-scroll");
  const srvScroll = overlay.items.find((i) => i.id === "mp-srv-scroll");
  assert.ok(pcScroll && srvScroll);
  assert.equal(pcScroll.items.some((i) => i.label === "Amadeus"), true);
  assert.deepEqual(
    srvScroll.items.filter((i) => i.id.startsWith("mp-srv-")).map((i) => i.text),
    ["[clients]", "[mcp]", "[pages]", "[plugins]"]
  );
  const chk = srvScroll.items.find((i) => i.id.startsWith("mp-chk-") && i.label === "включить plugins");
  assert.equal(chk?.text, "[ ]");
  chk.onActivate();
  assert.equal(modalState.draftMcps.length, 1);
  assert.equal(modalState.draftMcps[0].name, "plugins");
  assert.equal(modalState.draftMcps[0].builtin, true);

  // resolveExecutionWorkspace attaches plugins MCP + disambiguates colliding PC MCP name
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-mcp-builtin-"));
  try {
    const fakeProxy = { mintToken: (opts) => `tok_${opts.purpose}_${opts.pluginToolsEnabled ? "plg" : opts.mcpName || "base"}` };
    const env = resolveExecutionWorkspace({
      session: { key: "v3:codex:builtin", owner: OWNER, workspace: { mode: "none" }, mcps: sel, readOnly: false },
      userBase: tmp,
      pcWorkspaceProxy: fakeProxy,
      pcApiUrl: "http://127.0.0.1:24785/internal/pc-tools",
      sessionMcps: {
        active: [{ bindingId: BIND_UUID, deviceId: DEV_UUID, deviceLabel: "PC-A", name: "plugins", transport: "stdio" }],
        offline: [],
      },
    });
    assert.deepEqual(env.mcpUser.map((m) => m.name), ["plugins", "plugins_2"]);
    assert.equal(env.mcpUser[0].builtin, true);
    assert.equal(env.mcpUser[0].envMap.AMADEUS_ONLY_PLUGINS, "1");
    const codexCfg = buildCodexThreadConfig(env);
    assert.ok(codexCfg.mcp_servers.plugins);
    assert.equal(codexCfg.mcp_servers.plugins.env.AMADEUS_ONLY_PLUGINS, "1");
    assert.equal(codexCfg.mcp_servers.plugins.default_tools_approval_mode, "approve");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
