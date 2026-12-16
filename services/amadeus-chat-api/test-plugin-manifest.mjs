import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  checkPluginRequirements,
  detectClientEnv,
  needsReapproval,
  parsePluginManifest,
  validatePluginIcon,
  validatePluginManifest,
} from "./public/modules/plugin-manifest.js";
import { pluginInstallOverlay, requestPluginInstall } from "./public/modules/plugin-access.js";
import { pluginServices } from "./public/modules/plugin-services.js";
import { createPluginRuntime } from "./public/modules/plugin-runtime.js";
import { pluginThumbnail } from "./public/modules/plugin-thumbnails.js";
import { createPluginsRegistry } from "./plugins-registry.mjs";
import { BUILTIN_AMADEUS_BINDING_ID, resolveExecutionWorkspace } from "./sandbox.mjs";
import { createChatApiServer } from "./server.mjs";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("plugin manifest parses directives, validates icons, and infers legacy permissions", () => {
  const modern = validatePluginManifest(
    [
      "// @amadeus isolated",
      "// @amadeus permissions native mcp files.read",
      "// @amadeus platforms windows macos",
      "// @amadeus requires browser",
      "// @amadeus conflicts old-tool",
      "// @amadeus min-version desktop 2.7.4",
      "export default async () => {};",
    ].join("\n"),
    { id: "demo-tool", icon: TINY_PNG_DATA_URL }
  );
  assert.equal(modern.ok, true);
  assert.equal(modern.manifest.isolated, true);
  assert.equal(modern.manifest.requiresNative, true);
  assert.equal(modern.manifest.legacy, false);
  assert.deepEqual(modern.manifest.permissions, ["native", "files.read", "mcp"]);
  assert.deepEqual(modern.manifest.platforms, ["windows", "macos"]);
  assert.deepEqual(modern.manifest.requires, ["browser"]);
  assert.deepEqual(modern.manifest.conflicts, ["old-tool"]);
  assert.deepEqual(modern.manifest.minVersions, { desktop: "2.7.4" });
  assert.equal(modern.manifest.icon, TINY_PNG_DATA_URL);
  assert.equal(pluginThumbnail("demo-tool", modern.manifest.icon), TINY_PNG_DATA_URL);
  assert.match(pluginThumbnail("demo-tool"), /^data:image\/svg\+xml/);

  // Legacy plugin without @amadeus permissions infers permissions from code
  const legacy = parsePluginManifest(
    "export default async (a) => { await a.limits.get(); await a.db.shared.query('select 1'); };",
    { id: "legacy-demo" }
  );
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.isolated, false);
  assert.deepEqual(legacy.permissions, ["ui", "limits", "db.shared"]);

  // Invalid permission / platform / self-dependency / invalid icon rejected
  assert.equal(validatePluginManifest("// @amadeus permissions root\nexport default () => {};", { id: "a1" }).ok, false);
  assert.equal(validatePluginManifest("// @amadeus platforms solaris\nexport default () => {};", { id: "a1" }).ok, false);
  assert.equal(validatePluginManifest("// @amadeus requires a1\nexport default () => {};", { id: "a1" }).ok, false);
  assert.equal(validatePluginIcon("data:image/svg+xml,<svg/>").ok, false);
  assert.equal(validatePluginIcon(TINY_PNG_DATA_URL).ok, true);
});

test("plugin requirements check platforms, min-version, dependencies, conflicts, and reapproval", () => {
  const manifest = parsePluginManifest(
    [
      "// @amadeus isolated",
      "// @amadeus permissions native mcp",
      "// @amadeus platforms windows",
      "// @amadeus requires browser",
      "// @amadeus conflicts bad-mod",
      "// @amadeus min-version desktop 2.7.4",
      "export default () => {};",
    ].join("\n"),
    { id: "win-helper" }
  );

  const webEnv = detectClientEnv({ platform: "web", win: {}, nav: { userAgent: "Mozilla/5.0" } });
  const webCheck = checkPluginRequirements(manifest, webEnv);
  assert.equal(webCheck.ok, false);
  assert.ok(webCheck.reasons.some(r => /windows/.test(r)));

  const okWinEnv = detectClientEnv({
    platform: "windows",
    desktopVersion: "2.7.4",
    win: { go: { main: { App: { PluginInstallManaged() {} } } } },
    nav: { userAgent: "" },
    installedIds: new Set(["browser"]),
    enabledIds: new Set(["browser"]),
  });
  assert.equal(checkPluginRequirements(manifest, okWinEnv).ok, true);

  const oldWinEnv = { ...okWinEnv, clientVersion: "2.6.4" };
  assert.equal(checkPluginRequirements(manifest, oldWinEnv).ok, false);

  const conflictEnv = { ...okWinEnv, enabledIds: new Set(["browser", "bad-mod"]) };
  assert.equal(checkPluginRequirements(manifest, conflictEnv).ok, false);

  const h1 = "a".repeat(64);
  const h2 = "b".repeat(64);
  assert.equal(needsReapproval({ permissions: ["native", "mcp"], nativeSha256: h1 }, manifest, h1).needed, false);
  assert.equal(needsReapproval({ permissions: ["native", "mcp"], nativeSha256: h1 }, manifest, h2).nativeChanged, true);
  assert.deepEqual(
    needsReapproval({ permissions: ["native"], nativeSha256: h1 }, manifest, h1).addedPermissions,
    ["mcp"]
  );
});

test("plugin install modal renders permissions, blocks unmet requirements, and resolves on consent", async () => {
  const manifest = parsePluginManifest(
    "// @amadeus isolated\n// @amadeus permissions native mcp\n// @amadeus platforms windows\nexport default () => {};",
    { id: "cu-test", icon: TINY_PNG_DATA_URL }
  );
  const state = { cols: 64, rows: 24, modal: null };
  const blockedPromise = requestPluginInstall(state, () => {}, {
    id: "cu-test",
    name: "тест",
    authorName: "@amamanka",
    icon: TINY_PNG_DATA_URL,
    mode: "install",
    manifest,
    requirements: { ok: false, checks: [{ ok: false, label: "требуется платформа: windows (сейчас браузер)" }], reasons: ["платформа"] },
  });
  const blockedOverlay = pluginInstallOverlay(state, state.modal);
  assert.equal(blockedOverlay.items.find(i => i.id === "inst-yes").disabled, true);
  blockedOverlay.items.find(i => i.id === "inst-no").onActivate();
  assert.equal(await blockedPromise, false);

  const okPromise = requestPluginInstall(state, () => {}, {
    id: "cu-test",
    name: "тест",
    authorName: "@amamanka",
    icon: TINY_PNG_DATA_URL,
    mode: "install",
    manifest,
    nativeBinary: { target: "windows-amd64", sha256: "a".repeat(64) },
    requirements: { ok: true, checks: [{ ok: true, label: "платформа: windows" }], reasons: [] },
  });
  const okOverlay = pluginInstallOverlay(state, state.modal);
  const yesBtn = okOverlay.items.find(i => i.id === "inst-yes");
  assert.equal(yesBtn.disabled, false);
  const scrollItems = okOverlay.items.find(i => i.id === "inst-scroll").items;
  assert.equal(scrollItems.find(i => i.id === "inst-icon").src, TINY_PNG_DATA_URL);
  yesBtn.onActivate();
  assert.equal(await okPromise, true);
  assert.equal(state.modal, null);
});

test("enforced manifest permissions block undeclared APIs and honor install-time grants without popups", async () => {
  let runtimePrompts = 0;
  const host = {
    getOwner: () => "42",
    requestPluginAccess() {
      runtimePrompts++;
      return true;
    },
    async api() {
      return { personal: { storageQuotaBytes: 100 } };
    },
  };
  const perms = new Set(["limits"]);
  const svc = pluginServices("scoped", host, new Set(), null, {
    enforcedPermissions: perms,
    approvedPermissions: perms,
  });
  const lim = await svc.limits.get("personal");
  assert.equal(lim.personal.storageQuotaBytes, 100);
  assert.equal(runtimePrompts, 0);
  await assert.rejects(svc.files.list("."), /нет разрешения плагина: files\.read/);
  await assert.rejects(svc.db.cloud.usage(), /нет разрешения плагина: db\.cloud/);
  assert.equal(svc.webview.available, false);
  await assert.rejects(svc.webview.create({ url: "https://example.org" }), /нет разрешения плагина: webview/);
});

test("native binaries upload via MCP without SSH, promote on publish, and install cleanly via install modal", { timeout: 20000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-native-upload-"));
  const internalKey = "n".repeat(48);
  const owner = "332387588";
  const otherOwner = "187882872";
  const api = createChatApiServer({
    internalKey,
    dbPath: path.join(dir, "test.db"),
    pluginsDir: path.join(dir, "plugins"),
    openclawDir: dir,
    vmOpts: { userBase: dir },
    enableTelegramPoller: false,
    pilot: async () => ({ devices: [], bindings: [] }),
  });
  await new Promise(resolve => api.server.listen(0, "127.0.0.1", resolve));
  const port = api.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    api.shutdown();
    api.server.closeAllConnections();
    await new Promise(resolve => api.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Upload local binary via MCP upload_plugin_native using filePath
  const binPath = path.join(dir, "helper.bin");
  const binBytes = Buffer.from("fake-windows-helper-v1");
  const binHash = createHash("sha256").update(binBytes).digest("hex");
  fs.writeFileSync(binPath, binBytes);

  const session = api.db.createSession(owner, {
    engine: "codex",
    mcps: [{ bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "plugins" }],
    readOnly: false,
  });
  const sessionMcps = await api.pcWorkspaceProxy.resolveSessionMcps(owner, session.mcps, session.key);
  const env = resolveExecutionWorkspace({
    session,
    userBase: dir,
    pcWorkspaceProxy: api.pcWorkspaceProxy,
    pcApiUrl: base + "/internal/pc-tools",
    sessionMcps,
  });
  const spec = env.mcpUser.find(m => m.name === "plugins");
  assert.ok(spec);

  const callMcp = requests =>
    new Promise((resolve, reject) => {
      const proc = spawn(spec.command, spec.args, { env: { ...process.env, ...spec.envMap }, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      proc.stdout.setEncoding("utf8").on("data", c => (out += c));
      proc.stderr.setEncoding("utf8").on("data", c => (err += c));
      proc.once("error", reject);
      proc.once("close", code => {
        if (code !== 0) return reject(new Error(`exit ${code}: ${err}`));
        resolve(out.split("\n").map(l => l.trim()).filter(Boolean).map(l => JSON.parse(l)));
      });
      for (const r of requests) proc.stdin.write(JSON.stringify(r) + "\n");
      proc.stdin.end();
    });

  const pluginCode = [
    "// @amadeus permissions native",
    "// @amadeus platforms windows",
    "export default async (a) => { await (await a.native.connect()).call('ping'); };",
  ].join("\n");

  const [upRes, pubRes] = await callMcp([
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "upload_plugin_native",
        arguments: { id: "my-native", target: "windows-amd64", filePath: binPath },
      },
    },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "publish_plugin",
        arguments: {
          id: "my-native",
          name: "мой нативный",
          description: "тест управляемого бинарника",
          icon: TINY_PNG_DATA_URL,
          code: pluginCode,
          agentsMd: "# my-native\n\nМотивация: тест нативного хелпера. Архитектура: вызывает ping через amadeus.native.connect().",
          apply: false,
        },
      },
    },
  ]);

  const upBody = JSON.parse(upRes.result.content[0].text);
  assert.equal(upBody.ok, true);
  assert.equal(upBody.binary.sha256, binHash);
  assert.equal(upBody.binary.scope, "local");

  const pubBody = JSON.parse(pubRes.result.content[0].text);
  assert.equal(pubBody.ok, true);
  assert.equal(pubBody.plugin.icon, TINY_PNG_DATA_URL);
  assert.equal(pubBody.plugin.manifest.nativeBinaries["windows-amd64"].sha256, binHash);

  // Another user can install from catalog, sees SHA-256 in install modal, and downloads binary via PluginInstallManaged
  const prevWin = globalThis.window;
  const prevLS = globalThis.localStorage;
  const ls = new Map();
  globalThis.localStorage = { getItem: k => ls.get(k), setItem: (k, v) => ls.set(k, v), removeItem: k => ls.delete(k) };
  const installedCalls = [];
  let pingCalls = 0;
  globalThis.window = {
    location: { origin: base },
    go: {
      main: {
        App: {
          PluginInstallManaged: async (id, ver, hash, source) => {
            installedCalls.push({ id, ver, hash, source });
            const res = await fetch(`${base}/app/api/plugins/native/${id}-v1-windows-amd64.bin?source=${source}`, {
              headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": otherOwner },
            });
            assert.equal(res.status, 200);
            assert.equal(res.headers.get("x-amadeus-sha256"), hash);
            const buf = Buffer.from(await res.arrayBuffer());
            assert.equal(createHash("sha256").update(buf).digest("hex"), hash);
            return "managed-tok";
          },
          PluginCall: async (tok, method) => {
            assert.equal(tok, "managed-tok");
            assert.equal(method, "ping");
            pingCalls++;
            return '{"ok":true}';
          },
          PluginRunning: async () => true,
          PluginClose: async () => {},
          PluginForgetManaged: async () => {},
        },
      },
    },
  };
  const modalSpecs = [];
  const rt = createPluginRuntime({
    draw() {},
    showNotice() {},
    getHostContext: () => ({}),
    getOwner: () => otherOwner,
    getClientId: () => "c1",
    getClientEnv: () => ({ platform: "windows", desktopVersion: "2.7.4" }),
    requestPluginInstall: async spec => {
      modalSpecs.push(spec);
      return true;
    },
    async api(route, opts) {
      const res = await fetch(base + route, {
        ...opts,
        headers: {
          "x-amadeus-internal-key": internalKey,
          "x-amadeus-owner": otherOwner,
          ...(opts?.body ? { "content-type": "application/json" } : {}),
        },
      });
      return res.json();
    },
  });
  t.after(() => {
    rt.stopAll();
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
  });

  assert.equal(await rt.installFromCatalog("my-native"), true);
  assert.equal(modalSpecs.length, 1);
  assert.equal(modalSpecs[0].nativeBinary.sha256, binHash);
  assert.equal(modalSpecs[0].icon, TINY_PNG_DATA_URL);
  assert.deepEqual(installedCalls, [{ id: "my-native", ver: 1, hash: binHash, source: "auto" }]);
  assert.equal(pingCalls, 1);

  // Verify registry reloads persisted manifest + icon + native binaries from disk
  const reloaded = createPluginsRegistry({ pluginsDir: path.join(dir, "plugins") });
  const [item] = reloaded.list();
  assert.equal(item.id, "my-native");
  assert.equal(item.icon, TINY_PNG_DATA_URL);
  assert.equal(item.manifest.nativeBinaries["windows-amd64"].sha256, binHash);
});
