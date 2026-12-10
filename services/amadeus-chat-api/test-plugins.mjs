import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createPluginsRegistry, validatePluginName } from "./plugins-registry.mjs";
import { createPluginRuntime } from "./public/modules/plugin-runtime.js";
import { buildPluginsPaneItems, PLUGIN_AGENT_PROMPT } from "./public/modules/plugins-pane.js";
import { resolveExecutionWorkspace, textRequestsPluginTools } from "./sandbox.mjs";
import { createChatApiServer } from "./server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INTERNAL_KEY = "p".repeat(48);
const ADMIN_OWNER = "332387588";
const FRIEND_A = "187882872";
const FRIEND_B = "294817263";

function makeTempDir(prefix = "amadeus-plugins-v2-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeOpenClawConfig() {
  return {
    bindings: [
      {
        type: "route",
        agentId: "admin",
        match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: ADMIN_OWNER } },
      },
      {
        type: "route",
        agentId: "main",
        match: { channel: "telegram", accountId: "default" },
      },
    ],
    commands: {
      allowFrom: { telegram: [ADMIN_OWNER, FRIEND_A, FRIEND_B] },
    },
    channels: {
      telegram: {
        allowFrom: [ADMIN_OWNER, FRIEND_A, FRIEND_B],
        accounts: {
          default: {
            botToken: "",
            allowFrom: [ADMIN_OWNER, FRIEND_A, FRIEND_B],
          },
        },
      },
    },
  };
}

async function apiCall(port, method, urlPath, { owner = FRIEND_A, body = undefined } = {}) {
  const headers = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    "x-amadeus-owner": owner,
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, data: json };
}

function callAmadeusMcp(mcpSpec, requests) {
  return new Promise((resolve, reject) => {
    const proc = spawn(mcpSpec.command, mcpSpec.args, {
      env: { ...process.env, ...mcpSpec.envMap },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    proc.stdout.setEncoding("utf8").on("data", (c) => (out += c));
    proc.stderr.setEncoding("utf8").on("data", (c) => (err += c));
    proc.once("error", reject);
    proc.once("close", (code) => {
      if (code !== 0) return reject(new Error(`MCP exit ${code}: ${err}`));
      const lines = out
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolve(lines);
    });
    for (const r of requests) proc.stdin.write(JSON.stringify(r) + "\n");
    proc.stdin.end();
  });
}

test("plugins registry starts empty with zero default plugins and validates only plugin name style", () => {
  const reg = createPluginsRegistry();
  assert.deepEqual(reg.list(), []);

  assert.equal(validatePluginName("снег на фоне").ok, true);
  assert.equal(validatePluginName("HUD FPS").ok, true);
  assert.equal(validatePluginName("тема Kurisu для Amadeus").ok, true);
  assert.equal(validatePluginName("Мой Плагин").ok, false);
  assert.equal(validatePluginName("плагин (кнопка)").ok, false);
});

test("unrestricted JS plugin runtime hot-reloads, cleans up hooks, targets sender clientId, and renders minimal list UI", async () => {
  const store = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  try {
    let cleanupCount = 0;
    globalThis.__pluginTestCleanup = () => { cleanupCount++; };

    const makeRuntime = () =>
      createPluginRuntime({
        api: async () => ({ plugins: [{ id: "cat-only", name: "чужой мод", authorName: "@friend", updatedAt: 1700000000000 }] }),
        draw: () => {},
        showNotice: () => {},
        getHostContext: () => ({ PALETTE: { positive: "#ffb4d1" } }),
      });

    const rtDesktop = makeRuntime();
    const rtPhone = makeRuntime();

    // Unrestricted JS module (hex colors, globals, onDraw, cleanup — anything JS can do)
    const arbitraryJs = `
      const customHex = '#ff00aa';
      export default function (amadeus) {
        amadeus.storage.set('color', customHex);
        amadeus.onDraw((items) => {
          items.push({ id: 'snow-badge', type: 'text', x: 1, y: 0, width: 6, text: 'снег' });
        });
        return () => { globalThis.__pluginTestCleanup(); };
      }
    `;

    // Targeted SSE apply: only desktop ('cli_desk') applies, phone ('cli_phone') ignores
    await rtDesktop.handleSseEvent(
      {
        action: "apply",
        targetClientId: "cli_desk",
        plugin: { id: "snow-fx", name: "снег на фоне", authorName: "@me", updatedAt: 1700000500000, code: arbitraryJs },
      },
      "cli_desk"
    );
    await rtPhone.handleSseEvent(
      {
        action: "apply",
        targetClientId: "cli_desk",
        plugin: { id: "snow-fx", name: "снег на фоне", authorName: "@me", updatedAt: 1700000500000, code: arbitraryJs },
      },
      "cli_phone"
    );

    assert.equal(rtDesktop.getUnifiedList().some((p) => p.id === "snow-fx" && p.installed), true);
    assert.equal(rtPhone.getUnifiedList().some((p) => p.id === "snow-fx" && p.installed), false);

    // Draw hook runs
    const frameItems = [];
    rtDesktop.runDrawHooks(frameItems, { screen: "main", cols: 80, rows: 24 });
    assert.equal(frameItems.length, 1);
    assert.equal(frameItems[0].id, "snow-badge");

    // Hot re-apply tears down previous instance cleanly (no duplicate hooks!)
    await rtDesktop.handleSseEvent(
      {
        action: "apply",
        targetClientId: "", // empty targetClientId (e.g. Telegram fallback) applies too
        plugin: { id: "snow-fx", name: "снег на фоне", authorName: "@me", updatedAt: 1700000600000, code: arbitraryJs },
      },
      "cli_desk"
    );
    assert.equal(cleanupCount, 1);
    const frameItems2 = [];
    rtDesktop.runDrawHooks(frameItems2, { screen: "main", cols: 80, rows: 24 });
    assert.equal(frameItems2.length, 1);

    // Disable stops hook and calls cleanup
    await rtDesktop.setEnabled("snow-fx", false);
    assert.equal(cleanupCount, 2);
    const frameItems3 = [];
    rtDesktop.runDrawHooks(frameItems3, { screen: "main", cols: 80, rows: 24 });
    assert.equal(frameItems3.length, 0);

    // Minimal unified UI list shows only name, author, update date, and minimal buttons
    await rtDesktop.refreshCatalog();
    const copiedPrompts = [];
    for (const width of [30, 100]) {
      const uiItems = buildPluginsPaneItems(
        { pluginRuntime: rtDesktop, copyPluginPrompt: (t) => copiedPrompts.push(t), state: {} },
        { paneId: 1 },
        width,
        24,
        0,
        0,
        null
      );
      const refBtn = uiItems.find((i) => i.id === "plg-refresh");
      const copyBtn = uiItems.find((i) => i.id === "plg-copy-prompt");
      const titleItem = uiItems.find((i) => i.id === "plg-title");
      assert.ok(refBtn && copyBtn && titleItem);
      assert.equal(copyBtn.y, refBtn.y);
      assert.ok(copyBtn.x < refBtn.x, `copy prompt button must sit left of refresh at width=${width}`);
      assert.ok(copyBtn.x > titleItem.x + titleItem.width - 1, `copy prompt button must not overlap title at width=${width}`);
      assert.equal(copyBtn.text, width >= 40 ? "[копировать промпт]" : "[промпт]");
      copyBtn.onActivate();

      const scroll = uiItems.find((i) => i.id === "scroll-plugins");
      assert.ok(scroll);
      assert.ok(scroll.items.some((i) => i.id === "plg-tgl-snow-fx"));
      assert.ok(scroll.items.some((i) => i.id === "plg-rm-snow-fx"));
      assert.ok(scroll.items.some((i) => i.id === "plg-inst-cat-only"));
      assert.equal(scroll.items.some((i) => String(i.text || "").includes("открыть")), false);
    }
    assert.equal(copiedPrompts.length, 2);
    assert.equal(copiedPrompts[0], PLUGIN_AGENT_PROMPT);
    assert.equal(textRequestsPluginTools(PLUGIN_AGENT_PROMPT), true);
    assert.equal(textRequestsPluginTools("почини webpack plugin в этом проекте"), false);
    assert.equal(textRequestsPluginTools("привет Amadeus, расскажи про плагины"), false);

    // Copied feedback state switches button label to [скопировано]
    const copiedUi = buildPluginsPaneItems(
      { pluginRuntime: rtDesktop, state: { copiedCodeKey: "plugin-prompt" } },
      { paneId: 1 },
      100,
      24,
      0,
      0,
      null
    );
    assert.equal(copiedUi.find((i) => i.id === "plg-copy-prompt")?.text, "[скопировано]");
  } finally {
    delete globalThis.__pluginTestCleanup;
    globalThis.localStorage = prevStorage;
  }
});

test("internal amadeus MCP plugin commands: read_plugin_guide, apply_plugin, publish_plugin, list_plugins, remove_plugin", async (t) => {
  const tmpDir = makeTempDir();
  const pluginsDir = path.join(tmpDir, "plugins");
  const { server, db, eventBus, pcWorkspaceProxy, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    dbPath: path.join(tmpDir, "amadeus.db"),
    pluginsDir,
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ ok: true, devices: [] }),
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  t.after(async () => {
    shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Catalog starts empty
  const initRes = await apiCall(port, "GET", "/app/api/plugins", { owner: FRIEND_A });
  assert.equal(initRes.status, 200);
  assert.deepEqual(initRes.data.plugins, []);

  // Create calling dialog for Friend A and Friend B to obtain scoped amadeus MCP env
  const sessA = db.createSession(FRIEND_A, { engine: "agy", title: "тест плагина" });
  const sessB = db.createSession(FRIEND_B, { engine: "codex", title: "чат друга" });
  const pcApiUrl = `http://127.0.0.1:${port}/internal/pc-tools`;

  // By default, plugin MCP tools are hidden from agents until explicitly activated by prompt
  const mcpDefault = resolveExecutionWorkspace({
    session: sessA,
    userBase: path.join(tmpDir, "repos"),
    pcWorkspaceProxy,
    pcApiUrl,
  }).mcpAmadeus;
  assert.equal(mcpDefault.envMap.AMADEUS_PLUGIN_TOOLS, undefined);
  const defaultMcpRes = await callAmadeusMcp(mcpDefault, [
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_plugin_guide", arguments: {} } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_plugins", arguments: {} } },
  ]);
  const defaultToolNames = defaultMcpRes[0].result.tools.map((tool) => tool.name);
  assert.equal(defaultToolNames.includes("read_plugin_guide"), false);
  assert.equal(defaultToolNames.includes("list_plugins"), false);
  assert.equal(defaultToolNames.includes("apply_plugin"), false);
  assert.equal(defaultToolNames.includes("publish_plugin"), false);
  assert.equal(defaultToolNames.includes("remove_plugin"), false);
  assert.equal(defaultMcpRes[1].error?.code, -32601);
  assert.equal(defaultMcpRes[2].error?.code, -32601);

  // Activate plugin tools on Friend A & Friend B sessions (as chatOrchestrator does when prompt is pasted)
  const sessAEnabled = db.patchSession(sessA.key, FRIEND_A, { pluginToolsEnabled: true });
  const sessBEnabled = db.patchSession(sessB.key, FRIEND_B, { pluginToolsEnabled: true });
  const mcpA = resolveExecutionWorkspace({
    session: sessAEnabled,
    userBase: path.join(tmpDir, "repos"),
    pcWorkspaceProxy,
    pcApiUrl,
  }).mcpAmadeus;
  const mcpB = resolveExecutionWorkspace({
    session: sessBEnabled,
    userBase: path.join(tmpDir, "repos"),
    pcWorkspaceProxy,
    pcApiUrl,
  }).mcpAmadeus;
  assert.equal(mcpA.envMap.AMADEUS_PLUGIN_TOOLS, "1");

  // Capture SSE plugin events emitted for Friend A
  const eventsA = [];
  const mockRes = {
    writeHead() {},
    write(chunk) {
      const m = String(chunk).match(/event: plugins\ndata: ([^\n]+)/);
      if (m) eventsA.push(JSON.parse(m[1]));
    },
    on() {},
  };
  const detachA = eventBus.attachClient(FRIEND_A, { headers: {}, on() {} }, mockRes);
  t.after(detachA);

  const rawCodeV1 = "export default function (amadeus) { window.__v = 1; }";
  const rawCodeV2 = "export default function (amadeus) { window.__v = 2; }";

  const responsesA = await callAmadeusMcp(mcpA, [
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_plugin_guide", arguments: {} } },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "apply_plugin", arguments: { id: "matrix-rain", name: "дождь матрицы", code: rawCodeV1 } },
    },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "publish_plugin", arguments: { id: "matrix-rain", name: "дождь матрицы", code: rawCodeV1 } },
    },
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "publish_plugin", arguments: { id: "matrix-rain", name: "дождь матрицы", code: rawCodeV2 } },
    },
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "list_plugins", arguments: { id: "matrix-rain" } },
    },
  ]);

  assert.match(responsesA[0].result.content[0].text, /apply_plugin/);
  const applyRes = JSON.parse(responsesA[1].result.content[0].text);
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.applied, true);

  const pub1 = JSON.parse(responsesA[2].result.content[0].text);
  assert.equal(pub1.ok, true);
  assert.equal(pub1.isUpdate, false);

  const pub2 = JSON.parse(responsesA[3].result.content[0].text);
  assert.equal(pub2.ok, true);
  assert.equal(pub2.isUpdate, true);

  const inspected = JSON.parse(responsesA[4].result.content[0].text);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.plugin.code, rawCodeV2);

  assert.ok(eventsA.some((e) => e.action === "apply" && e.plugin?.id === "matrix-rain"));
  assert.ok(eventsA.some((e) => e.action === "catalog_changed"));

  // Friend B can install from catalog by id via apply_plugin, but CANNOT overwrite or delete Friend A's catalog plugin
  const responsesB = await callAmadeusMcp(mcpB, [
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "apply_plugin", arguments: { id: "matrix-rain" } } },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "publish_plugin", arguments: { id: "matrix-rain", name: "чужой захват", code: "export default () => {}" } },
    },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "remove_plugin", arguments: { id: "matrix-rain", scope: "catalog" } },
    },
  ]);

  assert.equal(JSON.parse(responsesB[0].result.content[0].text).ok, true);
  assert.equal(JSON.parse(responsesB[1].result.content[0].text).ok, false);
  assert.equal(JSON.parse(responsesB[2].result.content[0].text).ok, false);

  // Author Friend A removes their plugin from both device & shared catalog
  const rmRes = await callAmadeusMcp(mcpA, [
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "remove_plugin", arguments: { id: "matrix-rain", scope: "both" } } },
  ]);
  assert.equal(JSON.parse(rmRes[0].result.content[0].text).ok, true);
  assert.ok(eventsA.some((e) => e.action === "remove_local" && e.id === "matrix-rain"));

  const afterDel = await apiCall(port, "GET", "/app/api/plugins", { owner: FRIEND_A });
  assert.deepEqual(afterDel.data.plugins, []);
});

test("chatOrchestrator hides plugin MCP tools by default and unlocks them for the dialog once plugin prompt is sent", async (t) => {
  const tmpDir = makeTempDir("amadeus-plugins-gate-");
  const seenEnvs = [];
  const mockEngine = {
    listModels: async () => [{ id: "openai/gpt-6.2-astra", name: "GPT-6.2" }],
    runTurn: async ({ workspaceEnv }) => {
      seenEnvs.push(workspaceEnv.mcpAmadeus?.envMap?.AMADEUS_PLUGIN_TOOLS || null);
      return { status: "complete", text: "ок", engineThreadId: "thr_1", tools: [], execs: [], diffs: [] };
    },
    abortTurn: async () => {},
  };
  const { server, db, chatOrchestrator, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    dbPath: path.join(tmpDir, "amadeus.db"),
    pluginsDir: path.join(tmpDir, "plugins"),
    internalKey: INTERNAL_KEY,
    codexEngine: mockEngine,
    agyEngine: mockEngine,
    pilot: async () => ({ ok: true, devices: [] }),
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const sess = db.createSession(FRIEND_A, { engine: "codex", title: "обычный чат" });
  assert.equal(sess.pluginToolsEnabled, false);

  // 1. Ordinary message (even mentioning the word "плагин") does NOT expose plugin MCP tools
  const turn1 = chatOrchestrator.startTurn({
    sessionKey: sess.key,
    owner: FRIEND_A,
    text: "подскажи хороший плагин для neovim",
  });
  await turn1.completionPromise;
  assert.equal(seenEnvs[0], null);
  assert.equal(db.getSession(sess.key, FRIEND_A).pluginToolsEnabled, false);

  // 2. Message containing copied PLUGIN_AGENT_PROMPT immediately unlocks AMADEUS_PLUGIN_TOOLS=1
  const turn2 = chatOrchestrator.startTurn({
    sessionKey: sess.key,
    owner: FRIEND_A,
    text: `${PLUGIN_AGENT_PROMPT}\n\nсделай плагин часов в углу`,
  });
  await turn2.completionPromise;
  assert.equal(seenEnvs[1], "1");
  assert.equal(db.getSession(sess.key, FRIEND_A).pluginToolsEnabled, true);

  // 3. Follow-up message in the same dialog keeps plugin tools unlocked without re-pasting prompt
  const turn3 = chatOrchestrator.startTurn({
    sessionKey: sess.key,
    owner: FRIEND_A,
    text: "сделай цвет поярче и опубликуй",
  });
  await turn3.completionPromise;
  assert.equal(seenEnvs[2], "1");
});
