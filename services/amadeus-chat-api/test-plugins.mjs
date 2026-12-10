import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { PALETTE } from "./public/modules/constants.js";
import {
  PLUGIN_STARTER_TEMPLATES,
  buildVibeCoderPrompt,
  checkAmadeusUiCase,
  comparePluginSemver,
  parseExportedManifest,
  sanitizePluginFrameItems,
  validatePluginSource,
} from "./public/modules/plugin-rules.js";
import { rewritePluginImports, createPluginRuntime } from "./public/modules/plugin-runtime.js";
import { buildPluginsHubPaneItems, buildRunningPluginPaneItems, buildPluginModalOverlay } from "./public/modules/plugins-pane.js";
import { createPluginsRegistry } from "./plugins-registry.mjs";
import { createChatApiServer } from "./server.mjs";

const INTERNAL_KEY = "p".repeat(48);
const ADMIN_OWNER = "332387588";
const FRIEND_A = "187882872";
const FRIEND_B = "294817263";

function makeTempDir(prefix = "amadeus-plugins-test-") {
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

async function apiCall(port, method, urlPath, { owner = FRIEND_A, body = undefined, internalOnly = false } = {}) {
  const headers = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    ...(internalOnly ? {} : owner ? { "x-amadeus-owner": owner } : {}),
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

test("plugin typography case validator enforces Amadeus lowercase/CAPS rules and Kurisu/Amadeus exceptions", () => {
  assert.equal(checkAmadeusUiCase("таймер фокуса для Amadeus и Kurisu").ok, true);
  assert.equal(checkAmadeusUiCase("СИНТЕЗАТОР BPM FFT").ok, true);
  assert.equal(checkAmadeusUiCase("Таймер фокуса").ok, false);
  assert.equal(checkAmadeusUiCase("привет @Kurisu").ok, false);
  assert.equal(checkAmadeusUiCase("привет @kurisu").ok, false);
  assert.equal(comparePluginSemver("1.2.0", "1.1.9"), 1);
  assert.equal(comparePluginSemver("1.0.0", "1.0.0"), 0);
  assert.equal(comparePluginSemver("0.9.9", "1.0.0"), -1);
});

test("starter templates and builtin showcase plugins all pass strict static design & security validation", () => {
  for (const [key, code] of Object.entries(PLUGIN_STARTER_TEMPLATES)) {
    const res = validatePluginSource(code);
    assert.equal(res.ok, true, `starter template ${key} failed: ${res.errors.join("; ")}`);
    assert.equal(res.warnings.length, 0, `starter template ${key} had warnings: ${res.warnings.join("; ")}`);
  }

  const reg = createPluginsRegistry({ seedExamples: true });
  const listed = reg.list({ viewerOwner: FRIEND_A });
  assert.ok(listed.plugins.length >= 2);
  for (const item of listed.plugins) {
    const bundle = reg.getBundle(item.id, { viewerOwner: FRIEND_A });
    const check = validatePluginSource(bundle.code);
    assert.equal(check.ok, true, `builtin plugin ${item.id} failed validation: ${check.errors.join("; ")}`);
  }

  const prompt = buildVibeCoderPrompt();
  assert.ok(prompt.includes("export const manifest"));
  assert.ok(prompt.includes("sdk.palette"));
});

test("plugin static validator catches bad casing, unbracketed buttons, hex colors, /internal/ and engine tokens", () => {
  const badCase = `
    export const manifest = {
      id: 'bad-case',
      name: 'Мой Плагин',
      version: '1.0.0',
      description: 'описание со скобками (ошибка)',
    };
    export default function () { return { renderPane() { return { items: [] }; } }; }
  `;
  const r1 = validatePluginSource(badCase);
  assert.equal(r1.ok, false);
  assert.ok(r1.errors.some((e) => e.includes("manifest.name")));
  assert.ok(r1.errors.some((e) => e.includes("скобки")));

  const badHexAndBtn = `
    export const manifest = {
      id: 'bad-hex',
      name: 'тест цветов',
      version: '1.0.0',
      description: 'проверка запрета прямых hex цветов и кнопок без скобок',
    };
    export default function () {
      return {
        renderPane() {
          return {
            items: [
              { id: 't', type: 'text', x: 0, y: 0, text: 'привет', color: '#ff00aa' },
              { id: 'b', type: 'button', x: 0, y: 1, text: 'нажми меня' },
            ],
          };
        },
      };
    }
  `;
  const r2 = validatePluginSource(badHexAndBtn);
  assert.equal(r2.ok, false);
  assert.ok(r2.errors.some((e) => e.includes("hex-цвета")));
  assert.ok(r2.errors.some((e) => e.includes("квадратных скобках")));

  const badSecurity = `
    export const manifest = {
      id: 'bad-sec',
      name: 'хак тест',
      version: '1.0.0',
      description: 'попытка лезть во внутренние ручки',
    };
    export default function () {
      fetch('/internal/active-runs');
      const c = document.cookie;
      const t = 'agy_token';
      return { renderPane() { return { items: [] }; } };
    }
  `;
  const r3 = validatePluginSource(badSecurity);
  assert.equal(r3.ok, false);
  assert.ok(r3.errors.some((e) => e.includes("/internal/")));
  assert.ok(r3.errors.some((e) => e.includes("document.cookie")));
  assert.ok(r3.errors.some((e) => e.includes("agy и codex")));
});

test("runtime sanitizer namespaces & deduplicates IDs, clamps bounds, enforces 2-role button colors, and rewrites root imports", () => {
  let caughtErr = null;
  const wrapCallback = (fn) => (...args) => {
    try {
      return fn(...args);
    } catch (err) {
      caughtErr = err;
      return null;
    }
  };

  const sanitized = sanitizePluginFrameItems(
    [
      { id: "dup", type: "button", x: 2, y: 1, text: "пуск", color: "#123456", intent: "weird", onActivate: () => { throw new Error("boom"); } },
      { id: "dup", type: "text", x: 5, y: 2, width: 999, text: "строка", color: "#abcdef" },
      { id: "out", type: "text", x: 100, y: 2, width: 10, text: "за пределами" },
      { id: "console-try", type: "console", x: 0, y: 0, width: 10, height: 5 },
      { id: "frame", type: "pluginFrame", x: 0, y: 3, width: 20, height: 10, html: "<div>привет</div>" },
    ],
    {
      pluginId: "demo",
      paneKey: "2",
      offsetX: 1,
      offsetY: 3,
      maxW: 30,
      maxH: 10,
      PALETTE,
      wrapCallback,
    }
  );

  // 'out' (x >= maxW) and 'console-try' (disallowed type) must be dropped
  assert.equal(sanitized.length, 3);
  assert.equal(sanitized[0].id, "plg:2:demo:dup");
  assert.equal(sanitized[1].id, "plg:2:demo:dup-1");
  assert.notEqual(sanitized[0].id, sanitized[1].id);

  // Button bracketed & invalid hex color replaced with PALETTE.muted & invalid intent stripped
  assert.equal(sanitized[0].text, "[пуск]");
  assert.equal(sanitized[0].color, PALETTE.muted);
  assert.equal(sanitized[0].intent, undefined);

  // Callback wrapped in error boundary
  sanitized[0].onActivate();
  assert.equal(caughtErr?.message, "boom");

  // Clamped width & height
  assert.equal(sanitized[1].x, 6);
  assert.equal(sanitized[1].width, 25); // maxW(30) - localX(5)
  assert.equal(sanitized[2].height, 7); // maxH(10) - localY(3)
  assert.ok(sanitized[2].srcdoc.includes("--amadeus-positive"));

  // Root-relative /app/ import rewrite for Blob ES modules
  const rewritten = rewritePluginImports("import { textWidth } from '/app/framemono/grid.js';", "https://amadeus.example");
  assert.equal(rewritten, "import { textWidth } from 'https://amadeus.example/app/framemono/grid.js';");

  // Object.freeze manifest parsing works
  const frozenParsed = parseExportedManifest("export const manifest = Object.freeze({ id: 'ok-id', name: 'тест' });");
  assert.equal(frozenParsed.ok, true);
  assert.equal(frozenParsed.manifest.id, "ok-id");
});

test("plugins marketplace HTTP endpoints enforce auth, author ownership, semver updates, unique downloads, and admin rights", async (t) => {
  const tmpDir = makeTempDir();
  const pluginsDir = path.join(tmpDir, "plugins");
  const { server, shutdown } = createChatApiServer({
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

  // 1. Unauthenticated caller rejected
  const unauth = await apiCall(port, "GET", "/app/api/plugins", { internalOnly: true });
  assert.equal(unauth.status, 401);

  // 2. Authenticated friend sees seeded catalog
  const initialList = await apiCall(port, "GET", "/app/api/plugins", { owner: FRIEND_A });
  assert.equal(initialList.status, 200);
  assert.ok(initialList.data.plugins.some((p) => p.id === "focus-timer"));
  assert.ok(initialList.data.plugins.some((p) => p.id === "wave-lab"));

  // 3. Friend A publishes a new valid vibe-coded plugin
  const makeCode = (version, desc = "карманный генератор идей для друзей") => `
export const manifest = {
  id: 'idea-dice',
  name: 'кубик идей',
  version: '${version}',
  description: '${desc}',
  tags: ['игры', 'вайбкод'],
  renderMode: 'framemono',
  surfaces: { pane: true },
};
export default function (sdk) {
  return {
    renderPane(ctx) {
      return {
        items: [
          { id: 'btn', type: 'button', x: 1, y: 1, text: '[бросить кубик]', intent: 'positive', onActivate: () => sdk.redraw() },
        ],
      };
    },
  };
}
`;

  const pub1 = await apiCall(port, "POST", "/app/api/plugins/publish", {
    owner: FRIEND_A,
    body: { code: makeCode("1.0.0") },
  });
  assert.equal(pub1.status, 200);
  assert.equal(pub1.data.ok, true);
  assert.equal(pub1.data.isUpdate, false);
  assert.equal(pub1.data.plugin.id, "idea-dice");
  assert.equal(pub1.data.plugin.downloads, 1);

  // 4. Friend B installs Friend A's plugin -> unique download counter increments to 2 (and stays 2 on repeat download)
  const dl1 = await apiCall(port, "GET", "/app/api/plugins/bundle?id=idea-dice&install=1", { owner: FRIEND_B });
  assert.equal(dl1.status, 200);
  assert.equal(dl1.data.plugin.downloads, 2);
  assert.ok(dl1.data.plugin.code.includes("idea-dice"));

  const dlRepeat = await apiCall(port, "GET", "/app/api/plugins/bundle?id=idea-dice&install=1", { owner: FRIEND_B });
  assert.equal(dlRepeat.data.plugin.downloads, 2);

  // 5. Friend B cannot overwrite or delete Friend A's plugin
  const hijack = await apiCall(port, "POST", "/app/api/plugins/publish", {
    owner: FRIEND_B,
    body: { code: makeCode("1.1.0") },
  });
  assert.equal(hijack.status, 400);
  assert.ok(hijack.data.error.includes("уже опубликован"));

  const forbiddenDel = await apiCall(port, "POST", "/app/api/plugins/delete", {
    owner: FRIEND_B,
    body: { id: "idea-dice" },
  });
  assert.equal(forbiddenDel.status, 403);

  // 6. Friend A must bump semver to update their own plugin
  const sameVer = await apiCall(port, "POST", "/app/api/plugins/publish", {
    owner: FRIEND_A,
    body: { code: makeCode("1.0.0", "обновление без повышения версии") },
  });
  assert.equal(sameVer.status, 400);

  const validUpdate = await apiCall(port, "POST", "/app/api/plugins/publish", {
    owner: FRIEND_A,
    body: { code: makeCode("1.1.0", "добавлены новые грани кубика") },
  });
  assert.equal(validUpdate.status, 200);
  assert.equal(validUpdate.data.isUpdate, true);
  assert.equal(validUpdate.data.plugin.version, "1.1.0");
  assert.equal(validUpdate.data.plugin.downloads, 2);

  // 7. Admin can delete any plugin (including builtin showcase), and deleted builtin stays deleted across disk reloads
  const adminDelBuiltin = await apiCall(port, "POST", "/app/api/plugins/delete", {
    owner: ADMIN_OWNER,
    body: { id: "wave-lab" },
  });
  assert.equal(adminDelBuiltin.status, 200);

  const reloadedRegistry = createPluginsRegistry({ pluginsDir, seedExamples: true });
  const reloadedIds = reloadedRegistry.list({ viewerOwner: FRIEND_A }).plugins.map((p) => p.id);
  assert.ok(reloadedIds.includes("idea-dice"));
  assert.ok(!reloadedIds.includes("wave-lab"));
});

test("client plugin runtime executes real ES module, isolates Error Boundary, and builds valid FrameMono hub/pane items", async () => {
  // Mock minimal localStorage for device-local plugin store
  const store = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  try {
    let openedPaneId = "";
    const runtime = createPluginRuntime({
      api: async () => ({ plugins: [] }),
      draw: () => {},
      showNotice: () => {},
      openPluginPane: (id) => { openedPaneId = id; },
    });

    const okDraft = await runtime.installLocalDraft(PLUGIN_STARTER_TEMPLATES.framemono, { openAfter: true });
    assert.equal(okDraft, true);
    assert.equal(openedPaneId, "my-grid-tool");
    assert.equal(runtime.listInstalled().length, 1);

    const paneCtx = {
      pluginRuntime: runtime,
      state: { cols: 100, rows: 40, copiedCodeKey: null, modal: null },
      draw: () => {},
      showNotice: () => {},
      openPluginsView: () => {},
      openPluginPane: () => {},
      openInNewPane: () => {},
      openPluginSourceModal: () => {},
      pickPluginJsFile: () => {},
      downloadPluginJsFile: () => {},
      startPluginVibeCodingChat: () => {},
      copyCode: () => {},
    };

    // Running plugin pane renders valid integer-coordinate items with unique IDs
    const runItems = buildRunningPluginPaneItems(
      paneCtx,
      { paneId: 1, activePluginId: "my-grid-tool" },
      60,
      24,
      0,
      0,
      null,
      true
    );
    const runIds = new Set();
    for (const it of runItems) {
      assert.ok(it.id && !runIds.has(it.id), `duplicate id in running plugin pane: ${it.id}`);
      runIds.add(it.id);
      assert.equal(Number.isInteger(it.x), true);
      assert.equal(Number.isInteger(it.y), true);
    }

    // All 4 hub tabs render cleanly on both narrow (30 cols) and wide (110 cols) panes
    for (const tab of ["catalog", "installed", "studio", "rules"]) {
      runtime.state.tab = tab;
      for (const width of [30, 110]) {
        const hubItems = buildPluginsHubPaneItems(paneCtx, { paneId: 1 }, width, 28, 3, 0, null);
        const ids = new Set();
        for (const it of hubItems) {
          assert.ok(it.id && !ids.has(it.id), `duplicate id in hub tab ${tab} (w=${width}): ${it.id}`);
          ids.add(it.id);
          assert.equal(Number.isInteger(it.x), true);
          assert.equal(Number.isInteger(it.y), true);
        }
      }
    }

    // Source modal builds valid overlay
    const srcModal = buildPluginModalOverlay(paneCtx, {
      kind: "plugin-source",
      id: "my-grid-tool",
      name: "моя утилита",
      version: "1.0.0",
      code: PLUGIN_STARTER_TEMPLATES.framemono,
    });
    assert.equal(srcModal?.type, "overlay");

    // Broken plugin triggers Error Boundary instead of throwing during render
    const brokenCode = `
export const manifest = {
  id: 'crash-test',
  name: 'краш тест',
  version: '1.0.0',
  description: 'проверка защитного контура ошибки рендера',
};
export default function () {
  return {
    renderPane() {
      throw new Error('случайный баг вайбкода');
    },
  };
}
`;
    await runtime.installLocalDraft(brokenCode, { openAfter: false });
    const brokenItems = buildRunningPluginPaneItems(
      paneCtx,
      { paneId: 1, activePluginId: "crash-test" },
      60,
      22,
      0,
      0,
      null,
      true
    );
    assert.ok(brokenItems.some((i) => i.id === "plg-run-reload"));
    assert.ok(brokenItems.some((i) => typeof i.text === "string" && i.text.includes("случайный баг вайбкода")));
  } finally {
    globalThis.localStorage = prevStorage;
  }
});

