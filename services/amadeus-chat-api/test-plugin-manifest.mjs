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
  orderByDependencies,
  parsePluginManifest,
  resolvePluginDependencyGraph,
  validatePluginIcon,
  validatePluginManifest,
} from "./public/modules/plugin-manifest.js";
import { textWidth } from "./public/framemono/grid.js";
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

test("resolvePluginDependencyGraph resolves diamond chains, skips active deps, and rejects missing/cyclic/conflicting/incompatible deps", () => {
  const mk = (id, directives) => ({
    id,
    name: id,
    action: "install",
    manifest: parsePluginManifest(directives.join("\n") + "\nexport default () => {};", { id }),
  });

  // Diamond: app -> [mod-a, mod-b], mod-a -> core, mod-b -> core
  const catalog = new Map([
    ["core", mk("core", ["// @amadeus isolated", "// @amadeus permissions db.local"])],
    ["mod-a", mk("mod-a", ["// @amadeus isolated", "// @amadeus permissions mcp", "// @amadeus requires core"])],
    ["mod-b", mk("mod-b", ["// @amadeus isolated", "// @amadeus permissions limits", "// @amadeus requires core"])],
    ["app", mk("app", ["// @amadeus permissions files.read", "// @amadeus requires mod-a mod-b"])],
  ]);

  const webEnv = detectClientEnv({ platform: "web", win: {}, nav: { userAgent: "Mozilla/5.0" } });
  const diamond = resolvePluginDependencyGraph("app", {
    getPlugin: id => catalog.get(id) || null,
    env: webEnv,
  });
  assert.equal(diamond.ok, true);
  assert.deepEqual(diamond.order.map(p => p.id), ["core", "mod-a", "mod-b", "app"]);
  assert.deepEqual(diamond.dependencies.map(p => p.id), ["core", "mod-a", "mod-b"]);

  // Already-enabled dependency is skipped from install plan and recorded in satisfied
  const withCoreActive = resolvePluginDependencyGraph("app", {
    getPlugin: id => catalog.get(id) || null,
    env: { ...webEnv, installedIds: new Set(["core"]), enabledIds: new Set(["core"]) },
  });
  assert.equal(withCoreActive.ok, true);
  assert.deepEqual(withCoreActive.order.map(p => p.id), ["mod-a", "mod-b", "app"]);
  assert.deepEqual(withCoreActive.satisfied, ["core"]);

  // Cycle detection: cyc-a -> cyc-b -> cyc-a
  const cyclicCatalog = new Map([
    ["cyc-a", mk("cyc-a", ["// @amadeus isolated", "// @amadeus permissions none", "// @amadeus requires cyc-b"])],
    ["cyc-b", mk("cyc-b", ["// @amadeus isolated", "// @amadeus permissions none", "// @amadeus requires cyc-a"])],
  ]);
  const cyclic = resolvePluginDependencyGraph("cyc-a", {
    getPlugin: id => cyclicCatalog.get(id) || null,
    env: webEnv,
  });
  assert.equal(cyclic.ok, false);
  assert.equal(cyclic.cycles.length, 1);
  assert.ok(cyclic.reasons.some(r => /циклическая зависимость/.test(r)));

  // Missing transitive dependency: top -> mid -> ghost
  const missingCatalog = new Map([
    ["top", mk("top", ["// @amadeus isolated", "// @amadeus permissions none", "// @amadeus requires mid"])],
    ["mid", mk("mid", ["// @amadeus isolated", "// @amadeus permissions none", "// @amadeus requires ghost"])],
  ]);
  const missing = resolvePluginDependencyGraph("top", {
    getPlugin: id => missingCatalog.get(id) || null,
    env: webEnv,
  });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, [{ id: "ghost", requiredBy: "mid" }]);
  assert.ok(missing.reasons.some(r => /ghost/.test(r) && /mid/.test(r)));

  // Platform incompatibility on transitive dependency blocks the whole chain
  const winOnlyCatalog = new Map([
    ["web-ui", mk("web-ui", ["// @amadeus isolated", "// @amadeus permissions none", "// @amadeus requires win-core"])],
    ["win-core", mk("win-core", ["// @amadeus isolated", "// @amadeus permissions none", "// @amadeus platforms windows"])],
  ]);
  const platBlocked = resolvePluginDependencyGraph("web-ui", {
    getPlugin: id => winOnlyCatalog.get(id) || null,
    env: webEnv,
  });
  assert.equal(platBlocked.ok, false);
  assert.ok(platBlocked.reasons.some(r => /win-core/.test(r) && /windows/.test(r)));

  // Sibling conflict inside the same install chain blocks installation
  const conflictCatalog = new Map([
    ["bundle-x", mk("bundle-x", ["// @amadeus isolated", "// @amadeus permissions none", "// @amadeus requires left right"])],
    ["left", mk("left", ["// @amadeus isolated", "// @amadeus permissions none", "// @amadeus conflicts right"])],
    ["right", mk("right", ["// @amadeus isolated", "// @amadeus permissions none"])],
  ]);
  const conflicted = resolvePluginDependencyGraph("bundle-x", {
    getPlugin: id => conflictCatalog.get(id) || null,
    env: webEnv,
  });
  assert.equal(conflicted.ok, false);
  assert.ok(conflicted.reasons.some(r => /несовместим/.test(r) && /right/.test(r)));

  // orderByDependencies sorts arbitrary order into topological order
  const ordered = orderByDependencies([catalog.get("app"), catalog.get("mod-b"), catalog.get("core"), catalog.get("mod-a")]);
  assert.deepEqual(ordered.map(p => p.id), ["core", "mod-a", "mod-b", "app"]);
});

test("pluginInstallOverlay renders multi-plugin dependency form with permissions and single (установить с зависимостями) button", async () => {
  const coreManifest = parsePluginManifest(
    "// @amadeus isolated\n// @amadeus permissions db.local mcp\nexport default () => {};",
    { id: "audio-core" }
  );
  const uiManifest = parsePluginManifest(
    "// @amadeus permissions ui files.read\n// @amadeus requires audio-core\nexport default () => {};",
    { id: "radio-ui" }
  );
  const plan = [
    { id: "audio-core", name: "ядро звука", action: "install", isTarget: false, manifest: coreManifest },
    { id: "radio-ui", name: "радио", action: "install", isTarget: true, manifest: uiManifest },
  ];

  for (const cols of [34, 44, 64, 80]) {
    const state = { cols, rows: 26, modal: null };
    const p = requestPluginInstall(state, () => {}, {
      id: "radio-ui",
      name: "радио",
      authorName: "@amamanka",
      mode: "install",
      manifest: uiManifest,
      requirements: { ok: true, checks: [], reasons: [] },
      hasDependencies: true,
      plan,
    });
    const overlay = pluginInstallOverlay(state, state.modal);
    const yesBtn = overlay.items.find(i => i.id === "inst-yes");
    const noBtn = overlay.items.find(i => i.id === "inst-no");
    assert.equal(yesBtn.disabled, false);
    if (cols >= 44) {
      assert.equal(yesBtn.text, "[установить с зависимостями]");
      assert.equal(noBtn.text, "[отмена]");
    }
    assert.ok(noBtn.x >= 2 && yesBtn.x + textWidth(yesBtn.text) <= overlay.width - 1, `footer fits at cols=${cols}`);
    assert.ok(noBtn.x + textWidth(noBtn.text) < yesBtn.x, `footer buttons do not overlap at cols=${cols}`);

    const scrollItems = overlay.items.find(i => i.id === "inst-scroll").items;
    const allText = scrollItems.filter(i => i.type === "text").map(i => i.text).join(" ");
    assert.match(allText, /ядро звука/);
    assert.match(allText, /радио/);
    assert.match(allText, /SQLite/);
    assert.match(allText, /инструменты мсп/);
    assert.match(allText, /полный доступ к интерфейсу/);
    assert.match(allText, /читать файлы/);

    yesBtn.onActivate();
    assert.equal(await p, true);
  }
});

test("pluginRuntime resolves transitive dependency chains on install, enable, teardown, and boot with a single confirmation modal", async () => {
  const store = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };

  const events = [];
  globalThis.__depChainLog = tag => events.push(tag);

  const bundles = {
    "dep-core": {
      id: "dep-core",
      name: "ядро",
      description: "базовое ядро",
      authorName: "@me",
      sha256: "1".repeat(64),
      updatedAt: 1000,
      code: [
        "// @amadeus permissions ui limits",
        "export default function () {",
        "  globalThis.__depChainLog('start:core');",
        "  return () => globalThis.__depChainLog('stop:core');",
        "}",
      ].join("\n"),
    },
    "dep-mid": {
      id: "dep-mid",
      name: "движок",
      description: "промежуточный модуль",
      authorName: "@me",
      sha256: "2".repeat(64),
      updatedAt: 1000,
      code: [
        "// @amadeus permissions ui mcp",
        "// @amadeus requires dep-core",
        "export default function () {",
        "  globalThis.__depChainLog('start:mid');",
        "  return () => globalThis.__depChainLog('stop:mid');",
        "}",
      ].join("\n"),
    },
    "dep-top": {
      id: "dep-top",
      name: "оболочка",
      description: "верхний плагин",
      authorName: "@me",
      sha256: "3".repeat(64),
      updatedAt: 1000,
      code: [
        "// @amadeus permissions ui files.read",
        "// @amadeus requires dep-mid",
        "export default function () {",
        "  globalThis.__depChainLog('start:top');",
        "  return () => globalThis.__depChainLog('stop:top');",
        "}",
      ].join("\n"),
    },
    "dep-broken": {
      id: "dep-broken",
      name: "сломанный",
      description: "ссылается на отсутствующий плагин",
      authorName: "@me",
      sha256: "4".repeat(64),
      updatedAt: 1000,
      code: [
        "// @amadeus permissions ui",
        "// @amadeus requires nonexistent-plugin",
        "export default function () {}",
      ].join("\n"),
    },
  };

  const catalogList = Object.values(bundles).map(({ code, ...meta }) => ({
    ...meta,
    manifest: parsePluginManifest(code, { id: meta.id }),
  }));

  try {
    const modalSpecs = [];
    const notices = [];
    let modalAnswer = false;

    const makeRuntime = () =>
      createPluginRuntime({
        api: async url => {
          if (url === "/app/api/plugins") return { plugins: catalogList, drafts: [] };
          const m = /\/app\/api\/plugins\/bundle\?id=([^&]+)/.exec(url);
          if (m) {
            const id = decodeURIComponent(m[1]);
            if (bundles[id]) return { plugin: bundles[id] };
            throw Object.assign(new Error("плагин не найден"), { status: 404 });
          }
          throw new Error("unexpected url: " + url);
        },
        draw: () => {},
        showNotice: msg => notices.push(msg),
        getHostContext: () => ({}),
        getClientEnv: () => ({ platform: "web" }),
        requestPluginInstall: async spec => {
          modalSpecs.push(spec);
          return modalAnswer;
        },
      });

    const rt = makeRuntime();
    await rt.refreshCatalog();

    // Before installation, dep-top is compatible because dep-mid & dep-core exist in catalog,
    // while dep-broken is marked incompatible because nonexistent-plugin is missing.
    const unifiedBefore = rt.getUnifiedList();
    assert.equal(unifiedBefore.find(r => r.id === "dep-top")?.compatibility?.ok, true);
    assert.equal(unifiedBefore.find(r => r.id === "dep-broken")?.compatibility?.ok, false);

    // 1. Cancelling the unified modal installs nothing
    modalAnswer = false;
    assert.equal(await rt.installFromCatalog("dep-top"), false);
    assert.equal(modalSpecs.length, 1);
    assert.equal(modalSpecs[0].hasDependencies, true);
    assert.deepEqual(modalSpecs[0].plan.map(p => p.id), ["dep-core", "dep-mid", "dep-top"]);
    assert.deepEqual(events, []);

    // 2. Accepting the unified modal installs the full chain in topological order with ONE modal
    modalSpecs.length = 0;
    modalAnswer = true;
    assert.equal(await rt.installFromCatalog("dep-top"), true);
    assert.equal(modalSpecs.length, 1);
    assert.deepEqual(modalSpecs[0].plan.map(p => ({ id: p.id, action: p.action })), [
      { id: "dep-core", action: "install" },
      { id: "dep-mid", action: "install" },
      { id: "dep-top", action: "install" },
    ]);
    assert.deepEqual(events, ["start:core", "start:mid", "start:top"]);
    assert.ok(notices.some(n => /установлен с зависимостями/.test(n)));

    // 3. Disabling dep-core transitively tears down BOTH dep-mid AND dep-top
    events.length = 0;
    assert.equal(await rt.setEnabled("dep-core", false), true);
    assert.deepEqual(events, ["stop:core", "stop:mid", "stop:top"]);
    const afterDisable = rt.getUnifiedList();
    assert.equal(afterDisable.find(r => r.id === "dep-core")?.enabled, false);
    assert.equal(afterDisable.find(r => r.id === "dep-mid")?.enabled, false);
    assert.equal(afterDisable.find(r => r.id === "dep-top")?.enabled, false);

    // 4. Re-enabling dep-top resolves dep-core and dep-mid as 'enable' in one modal and starts all three in order
    modalSpecs.length = 0;
    events.length = 0;
    assert.equal(await rt.setEnabled("dep-top", true), true);
    assert.equal(modalSpecs.length, 1);
    assert.equal(modalSpecs[0].hasDependencies, true);
    assert.deepEqual(modalSpecs[0].plan.map(p => ({ id: p.id, action: p.action })), [
      { id: "dep-core", action: "enable" },
      { id: "dep-mid", action: "enable" },
      { id: "dep-top", action: "enable" },
    ]);
    assert.deepEqual(events, ["start:core", "start:mid", "start:top"]);

    // 5. Installing a plugin with a missing dependency shows blocked modal and refuses to install
    modalSpecs.length = 0;
    assert.equal(await rt.installFromCatalog("dep-broken"), false);
    assert.equal(modalSpecs.length, 1);
    assert.equal(modalSpecs[0].requirements.ok, false);
    assert.ok(modalSpecs[0].requirements.reasons.some(r => /nonexistent-plugin/.test(r)));

    // 6. bootFromLocalDevice starts enabled plugins in topological order even if index is reversed
    const rawIdx = JSON.parse(store.get("amadeus.devicePlugins.v2"));
    store.set("amadeus.devicePlugins.v2", JSON.stringify([...rawIdx].reverse()));
    events.length = 0;
    rt.stopAll();
    events.length = 0;
    const rt2 = makeRuntime();
    rt2.bootFromLocalDevice();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.deepEqual(events, ["start:core", "start:mid", "start:top"]);
    rt2.stopAll();
  } finally {
    delete globalThis.__depChainLog;
    globalThis.localStorage = prevStorage;
  }
});
