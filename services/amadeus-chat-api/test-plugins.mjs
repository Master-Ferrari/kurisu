import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createPluginsRegistry, validatePluginName } from "./plugins-registry.mjs";
import { textWidth } from "./public/framemono/grid.js";
import { FrameMono, Grid } from "./public/framemono/index.js";
import { pluginServices } from "./public/modules/plugin-services.js";
import { createPluginRuntime } from "./public/modules/plugin-runtime.js";
import { buildPluginsPaneItems, filterAndSortPlugins, PLUGIN_AGENT_PROMPT } from "./public/modules/plugins-pane.js";
import { BUILTIN_AMADEUS_BINDING_ID, resolveExecutionWorkspace } from "./sandbox.mjs";
import { createChatApiServer } from "./server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INTERNAL_KEY = "p".repeat(48);
const ADMIN_OWNER = "332387588";
const FRIEND_A = "187882872";
const FRIEND_B = "294817263";
const SAMPLE_AGENTS_MD =
  "# Пример плагина\n\nМотивация: пользователь хочет удобное расширение интерфейса Amadeus.\nАрхитектура: ES-модуль с публичными хуками (window.__samplePlugin) для зависимых плагинов.";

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

test("plugins registry starts empty with zero default plugins and validates plugin name style", () => {
  const reg = createPluginsRegistry();
  assert.deepEqual(reg.list(), []);

  assert.equal(validatePluginName("снег на фоне").ok, true);
  assert.equal(validatePluginName("HUD FPS").ok, true);
  assert.equal(validatePluginName("тема Kurisu для Amadeus").ok, true);
  assert.equal(validatePluginName("Мой Плагин").ok, false);
  assert.equal(validatePluginName("плагин (кнопка)").ok, false);
});

test("plugin descriptions persist on disk, can be cleared, and reject invalid updates", t => {
  const pluginsDir = makeTempDir();
  t.after(() => fs.rmSync(pluginsDir, { recursive: true, force: true }));
  const reg = createPluginsRegistry({ pluginsDir });
  const plugin = { id: "sample", name: "пример", owner: FRIEND_A, code: "export default () => {}", agentsMd: SAMPLE_AGENTS_MD };
  reg.publish({ ...plugin, description: "  тема Amadeus\r\nдля чата " });
  for (const description of ["а".repeat(2001), "Тема (чата)", "[кнопка]", 42]) {
    assert.throws(() => reg.publish({ ...plugin, description }), { status: 400 });
  }
  reg.publish(plugin);
  const reload = createPluginsRegistry({ pluginsDir });
  assert.equal(reload.list()[0].description, "тема Amadeus\nдля чата");
  reload.publish({ ...plugin, description: "" });
  assert.equal(reload.get(plugin.id).description, "");
});

function findCardAction(items, key, id) {
  const directId = `plg-${key}-${id}`;
  const direct = items.find(i => i.id === directId);
  if (direct) return direct;
  const menu = items.find(i => i.id === `plg-more-${id}`);
  return menu?.options?.find(o => o.id === directId) || null;
}

function checkPluginCards(items, width, count) {
  const boxes = items.filter(i => i.type === 'box');
  assert.equal(boxes.length, count);
  const images = items.filter(i => i.type === 'image');
  assert.equal(images.length, count);
  assert.equal(new Set(images.map(i => i.src)).size, count);
  for (const image of images) assert.match(image.src, /^data:image\/svg\+xml/);
  const boxCells = new Set();
  for (const box of boxes) {
    assert.ok(box.y >= 0 && box.x >= 1 && box.x + box.width <= width - 3, box.id);
    for (let y = box.y; y < box.y + box.height; y++) {
      for (let x = box.x; x < box.x + box.width; x++) {
        const cell = y * width + x;
        assert.ok(!boxCells.has(cell), box.id + ' box overlaps another box at width ' + width);
        boxCells.add(cell);
      }
    }
  }
  const occupied = new Set();
  for (const item of items) {
    if (item.type === 'box' || item.id === 'plg-local-header' || item.id.startsWith('plg-author-sep-')) continue;
    const box = boxes.find(b =>
      b.x < item.x && item.x < b.x + b.width - 1 &&
      b.y < item.y && item.y < b.y + b.height - 1
    );
    assert.ok(box, item.id);
    const end = item.x + (item.width ?? textWidth(item.text));
    assert.ok(item.x > box.x && end <= box.x + box.width - 1, item.id);
    for (let y = item.y; y < item.y + (item.height ?? 1); y++) {
      assert.ok(y < box.y + box.height - 1, item.id);
      if (item.id.startsWith('plg-desc-')) assert.ok(box.dividers.includes(y - box.y), item.id + ' must sit on divider');
      else assert.ok(!box.dividers.includes(y - box.y), item.id);
      for (let x = item.x; x < end; x++) {
        const cell = y * width + x;
        assert.ok(!occupied.has(cell), item.id + ' overlaps at width ' + width);
        occupied.add(cell);
      }
    }
  }
}

function checkHeaderNoOverlap(uiItems, width) {
  const row = uiItems.filter(i => i.y === 1 && i.type !== 'box');
  const used = new Set();
  for (const item of row) {
    const end = item.x + (item.width ?? textWidth(item.text));
    assert.ok(item.x >= 2 && end <= width - 2, `${item.id} out of header bounds at width=${width}`);
    for (let x = item.x; x < end; x++) {
      assert.ok(!used.has(x), `${item.id} overlaps header cell ${x} at width=${width}`);
      used.add(x);
    }
  }
}

test("plugin cards have stable covers and reflow across split panes and confirmations", () => {
  const rows = ['browser', 'localhost', 'personal-mascot', 'provider-limits-footer', 'local-demo'].map((id, i) => ({
    id, name: 'пример плагина', description: 'пример '.repeat(50), enabled: true, saved: true,
    hasUpdate: true, canUnpublish: i < 4, localOnly: i === 4,
    issue: i === 1 ? { setup: true, message: 'нужно завершить установку' } : null,
  }));
  const ctx = { draw() {}, pluginRuntime: { state: {}, getUnifiedList: () => rows } };
  let covers;
  for (const w of [22, 26, 30, 38, 42, 49, 50, 68, 81, 82, 110, 137]) {
    const pane = {};
    const renderPane = () => buildPluginsPaneItems(ctx, pane, w, 24);
    const render = () => renderPane().find(i => i.id === 'scroll-plugins').items;
    checkHeaderNoOverlap(renderPane(), w);
    const items = render();
    checkPluginCards(items, w, rows.length);
    const current = items.filter(i => i.type === 'image').map(i => i.src);
    if (covers) assert.deepEqual(current, covers);
    covers = current;
    findCardAction(items, 'unpub', 'browser').onActivate();
    checkPluginCards(render(), w, rows.length);
    assert.ok(render().some(i => i.id === 'plg-confirm-browser'));
  }
});

test("plugin descriptions expand per pane without installing or overlapping actions", () => {
  const rows = [
    { id: "demo", name: "тест", installed: true, enabled: true, hasUpdate: true },
    { id: "other", name: "тема", description: "цвета чата\n" + "тема".repeat(25) },
  ];
  const ctx = { draw() {}, pluginRuntime: { state: {}, getUnifiedList: () => rows } };
  for (const w of [22, 28, 35, 54, 110]) {
    const pane = {};
    const render = (p = pane) => buildPluginsPaneItems(ctx, p, w, 22).find(i => i.id === "scroll-plugins").items;
    const button = id => render().find(i => i.id === "plg-desc-" + id);
    assert.equal(button("demo"), undefined);
    assert.ok(render().some(i => i.id === "plg-summary-0-demo" && i.text?.startsWith("описание пока") && i.alpha === undefined));
    const collapsed = render();
    assert.equal(collapsed.find(i => i.id === "plg-summary-1-other")?.alpha, 0.65);
    assert.equal(collapsed.find(i => i.id === "plg-summary-2-other")?.alpha, 0.40);
    const otherBox = collapsed.find(i => i.id === "plg-card-other");
    assert.equal(button("other").y, otherBox.y + otherBox.dividers[0]);
    const expectedToggle = otherBox.width - 4 >= 20 ? "[показать полностью]" : "[показать]";
    assert.equal(button("other").text, expectedToggle);
    assert.equal(button("other").label, "показать полностью");
    assert.equal(button("other").x, otherBox.x + Math.floor((otherBox.width - textWidth(expectedToggle)) / 2));
    button("other").onActivate();
    assert.equal(button("other").text, "[свернуть]");
    assert.equal(button("other").label, "свернуть описание");
    const fullText = items => items.filter(i => i.id.startsWith('plg-description-')).map(i => i.text).join('');
    assert.equal(fullText(render()), rows[1].description.replace('\n', ''));
    assert.equal(fullText(render({})), '');
    assert.ok(render({}).some(i => i.text?.startsWith('цвета чата')));
    checkPluginCards(render(), w, rows.length);
    button("other").onActivate();
    assert.equal(fullText(render()), '');
    // demo stays unexpanded because its short placeholder fits without overflow
    assert.ok(render().some(i => i.text?.startsWith("описание пока")));
  }
});

test("plugins showcase grid uses FrameMono ASCII buttons, supports search, sorting by author/createdAt/updatedAt, and settings", () => {
  const rows = [
    { id: "alpha", name: "альфа", description: "быстрый поиск по чату.", authorName: "@zebra", createdAt: 1000, updatedAt: 3000, enabled: true, saved: true, hasSettings: true },
    { id: "beta", name: "бета", description: "музыка и радио.", authorName: "@amamanka", createdAt: 4000, updatedAt: 2000, enabled: false, saved: true },
    { id: "gamma", name: "гамма", description: "утилита для окон.", authorName: "@UtritDark", createdAt: 2000, updatedAt: 5000, installed: false },
    { id: "delta", name: "дельта", description: "черновик для теста.", authorName: "@amamanka", createdAt: 3000, updatedAt: 1000, localOnly: true, saved: true, enabled: true },
  ];
  const ctx = { draw() {}, pluginRuntime: { state: {}, getUnifiedList: () => rows } };

  const colsAt = (w) => {
    const items = buildPluginsPaneItems(ctx, {}, w, 30).find(i => i.id === "scroll-plugins").items;
    checkPluginCards(items, w, rows.length);
    const catalogBoxes = items.filter(i => i.type === "box" && i.id !== "plg-card-delta");
    return new Set(catalogBoxes.map(b => b.x)).size;
  };
  assert.equal(colsAt(36), 1);
  assert.equal(colsAt(66), 2);
  assert.equal(colsAt(96), 3);

  const wideItems = buildPluginsPaneItems(ctx, {}, 120, 30);
  const wideScroll = wideItems.find(i => i.id === "scroll-plugins").items;
  assert.equal(wideScroll.find(i => i.id === "plg-lbl-alpha")?.bold, true);
  assert.equal(wideScroll.find(i => i.id === "plg-tgl-alpha")?.text, "[выкл]");
  assert.equal(wideScroll.find(i => i.id === "plg-tgl-beta")?.text, "[вкл]");
  assert.equal(wideScroll.find(i => i.id === "plg-inst-gamma")?.text, "[установить]");
  assert.equal(wideScroll.find(i => i.id === "plg-more-alpha")?.type, "menu");
  assert.equal(wideScroll.find(i => i.id === "plg-more-alpha")?.text, "[···]");
  assert.equal(findCardAction(wideScroll, "settings", "alpha")?.text, "настройки");
  assert.equal(findCardAction(wideScroll, "settings", "beta"), null);
  assert.equal(findCardAction(wideScroll, "rm", "alpha")?.text, "удалить с устройства");
  assert.equal(findCardAction(wideScroll, "pub", "delta")?.text, "опубликовать");
  assert.equal(wideScroll.find(i => i.id === "plg-more-gamma"), undefined);
  const rowBoxes = wideScroll.filter(i => i.type === "box" && i.id !== "plg-card-delta");
  assert.equal(new Set(rowBoxes.map(b => b.height)).size, 1);

  assert.deepEqual(filterAndSortPlugins(rows, { sort: { by: "updated", dir: "desc" } }).map(r => r.id), ["gamma", "alpha", "beta", "delta"]);
  assert.deepEqual(filterAndSortPlugins(rows, { sort: { by: "created", dir: "desc" } }).map(r => r.id), ["beta", "gamma", "alpha", "delta"]);
  assert.deepEqual(filterAndSortPlugins(rows, { sort: { by: "created", dir: "asc" } }).map(r => r.id), ["alpha", "gamma", "beta", "delta"]);
  assert.deepEqual(filterAndSortPlugins(rows, { sort: { by: "author", dir: "asc" } }).map(r => r.id), ["beta", "gamma", "alpha", "delta"]);
  assert.deepEqual(filterAndSortPlugins(rows, { sort: { by: "author", dir: "desc" } }).map(r => r.id), ["alpha", "gamma", "beta", "delta"]);

  const pane = {};
  const ui100 = buildPluginsPaneItems(ctx, pane, 100, 26);
  const sortMenu1 = ui100.find(i => i.id === "plg-sort");
  const copyBtn100 = ui100.find(i => i.id === "plg-copy-prompt");
  const searchBtn100 = ui100.find(i => i.id === "plg-search");
  assert.equal(ui100.find(i => i.id === "plg-refresh"), undefined);
  assert.equal(ui100.find(i => i.id === "plg-update-all"), undefined);
  assert.equal(sortMenu1.text, "[сортировка: сначала рекомендуемые ↓]");
  assert.ok(searchBtn100.x > copyBtn100.x, "search button must be at the right end of header");
  // Collapses to [сортировка] when header space is tight
  assert.equal(buildPluginsPaneItems(ctx, pane, 64, 26).find(i => i.id === "plg-sort")?.text, "[сортировка]");
  sortMenu1.options[1].onActivate();
  assert.deepEqual(pane.pluginsSort, { by: "updated", dir: "desc" });
  assert.equal(buildPluginsPaneItems(ctx, pane, 100, 26).find(i => i.id === "plg-sort")?.text, "[сортировка: по дате обновления ↓]");
  sortMenu1.options[2].onActivate();
  assert.deepEqual(pane.pluginsSort, { by: "created", dir: "desc" });
  const sortMenu2 = buildPluginsPaneItems(ctx, pane, 100, 26).find(i => i.id === "plg-sort");
  assert.equal(sortMenu2.text, "[сортировка: по дате загрузки ↓]");
  sortMenu2.options[2].onActivate();
  assert.deepEqual(pane.pluginsSort, { by: "created", dir: "asc" });
  sortMenu2.options[3].onActivate();
  assert.deepEqual(pane.pluginsSort, { by: "author", dir: "asc" });
  assert.equal(buildPluginsPaneItems(ctx, pane, 100, 26).find(i => i.id === "plg-sort")?.text, "[сортировка: по автору ↑]");

  // Long issue/error text folds inside description without stretching sibling cards
  const issueRows = [
    { id: "ok1", name: "норм", description: "коротко.", enabled: true, saved: true },
    { id: "err1", name: "сломан", description: "подробное описание.", saved: true, issue: { message: "очень длинная ошибка запуска плагина ".repeat(6) } },
  ];
  const issueScroll = buildPluginsPaneItems({ draw() {}, pluginRuntime: { state: {}, getUnifiedList: () => issueRows } }, {}, 90, 30)
    .find(i => i.id === "scroll-plugins").items;
  assert.equal(
    issueScroll.find(i => i.id === "plg-card-ok1").height,
    issueScroll.find(i => i.id === "plg-card-err1").height
  );
  assert.ok(issueScroll.some(i => i.id === "plg-desc-err1"));

  const authorScroll = buildPluginsPaneItems(ctx, pane, 100, 30).find(i => i.id === "scroll-plugins").items;
  checkPluginCards(authorScroll, 100, rows.length);
  const authorSeps = authorScroll.filter(i => i.id.startsWith("plg-author-sep-"));
  assert.equal(authorSeps.length, 3);
  const sepTexts = authorSeps.map(s => s.runs.map(r => r.text).join(""));
  assert.ok(sepTexts[0].startsWith("── @amamanka ──"));
  assert.ok(sepTexts[1].startsWith("── @UtritDark ──"));
  assert.ok(sepTexts[2].startsWith("── @zebra ──"));
  assert.ok(authorSeps[0].y < authorScroll.find(i => i.id === "plg-card-beta").y);
  assert.ok(authorScroll.find(i => i.id === "plg-card-beta").y < authorSeps[1].y);
  assert.ok(authorSeps[1].y < authorScroll.find(i => i.id === "plg-card-gamma").y);
  assert.ok(authorSeps[2].y < authorScroll.find(i => i.id === "plg-card-alpha").y);

  const searchBtn = buildPluginsPaneItems(ctx, pane, 100, 26).find(i => i.id === "plg-search");
  assert.equal(searchBtn.text, "[поиск]");
  searchBtn.onActivate();
  assert.equal(pane.pluginsSearch.open, true);
  const openUi = buildPluginsPaneItems(ctx, pane, 100, 26);
  const input = openUi.find(i => i.id === "plg-search-in");
  assert.ok(input);
  input.onInput("amamanka музыка");
  const filteredUi = buildPluginsPaneItems(ctx, pane, 100, 26);
  assert.equal(filteredUi.find(i => i.id === "plg-search-cnt")?.text, "1/4");
  const filteredBoxes = filteredUi.find(i => i.id === "scroll-plugins").items.filter(i => i.type === "box");
  assert.deepEqual(filteredBoxes.map(b => b.id), ["plg-card-beta"]);

  input.onInput("несуществующий");
  const emptyUi = buildPluginsPaneItems(ctx, pane, 100, 26);
  const emptyScroll = emptyUi.find(i => i.id === "scroll-plugins").items;
  assert.ok(emptyScroll.some(i => i.id === "plg-search-empty"));
  emptyScroll.find(i => i.id === "plg-search-reset").onActivate();
  assert.equal(pane.pluginsSearch.query, "");

  let now = 1_700_000_000_000;
  const reg = createPluginsRegistry({ clock: () => now });
  reg.publish({ id: "timed", name: "таймер", owner: FRIEND_A, code: "export default () => 1", agentsMd: SAMPLE_AGENTS_MD });
  now += 50_000;
  reg.publish({ id: "timed", name: "таймер", owner: FRIEND_A, code: "export default () => 2", agentsMd: SAMPLE_AGENTS_MD });
  const listed = reg.list().find(p => p.id === "timed");
  assert.equal(listed.createdAt, 1_700_000_000_000);
  assert.equal(listed.updatedAt, 1_700_000_050_000);
});

test("unrestricted JS plugin runtime hot-reloads, cleans up hooks, targets sender clientId, and renders plugin cards", async () => {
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
        api: async () => ({ plugins: [{ id: "cat-only", name: "чужой мод", description: "цвета чата", authorName: "@friend", updatedAt: 1700000000000 }] }),
        draw: () => {},
        showNotice: () => {},
        getHostContext: () => ({ PALETTE: { light: "#ffb4d1" } }),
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
        plugin: { id: "snow-fx", name: "снег на фоне", authorName: "@me", description: "снег зимой", updatedAt: 1700000500000, code: arbitraryJs },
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

    const rebooted = makeRuntime();
    rebooted.bootFromLocalDevice();
    assert.equal(rebooted.getUnifiedList()[0].description, "снег зимой");
    await rtDesktop.refreshCatalog();
    assert.equal(rtDesktop.getUnifiedList().find(p => p.id === "cat-only").description, "цвета чата");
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
      const searchBtn = uiItems.find((i) => i.id === "plg-search");
      const copyBtn = uiItems.find((i) => i.id === "plg-copy-prompt");
      const titleItem = uiItems.find((i) => i.id === "plg-title");
      assert.equal(uiItems.find((i) => i.id === "plg-refresh"), undefined);
      assert.equal(uiItems.find((i) => i.id === "plg-update-all"), undefined);
      assert.ok(searchBtn && copyBtn && titleItem);
      assert.equal(copyBtn.y, searchBtn.y);
      assert.ok(copyBtn.x < searchBtn.x, `copy prompt button must sit left of search at width=${width}`);
      assert.ok(copyBtn.x > titleItem.x + titleItem.width - 1, `copy prompt button must not overlap title at width=${width}`);
      assert.equal(copyBtn.text, width >= 40 ? "[копировать промпт]" : "[промпт]");
      copyBtn.onActivate();

      const scroll = uiItems.find((i) => i.id === "scroll-plugins");
      assert.ok(scroll);
      assert.ok(scroll.items.some((i) => i.id === "plg-tgl-snow-fx"));
      assert.equal(findCardAction(scroll.items, "rm", "snow-fx")?.text, "удалить с устройства");
      assert.ok(findCardAction(scroll.items, "pub", "snow-fx"));
      assert.ok(scroll.items.some((i) => i.id === "plg-inst-cat-only"));
      const header = scroll.items.find(i => i.id === 'plg-local-header');
      assert.equal(header.type, 'rich');
      assert.ok(header.runs.map(r => r.text).join('').startsWith('── локальные плагины ──'));
      assert.ok(header.y > scroll.items.find(i => i.id === 'plg-inst-cat-only').y);
      assert.ok(header.y < scroll.items.find(i => i.id === 'plg-card-snow-fx').y);
      assert.ok(!scroll.items.some(i => i.id === 'plg-unpub-cat-only'));
      assert.equal(scroll.items.some((i) => String(i.text || "").includes("открыть")), false);
    }
    assert.equal(copiedPrompts.length, 2);
    assert.equal(copiedPrompts[0], PLUGIN_AGENT_PROMPT);
    assert.match(PLUGIN_AGENT_PROMPT, /read_plugin_guide/);
    assert.match(PLUGIN_AGENT_PROMPT, /request_mcp/);
    assert.match(PLUGIN_AGENT_PROMPT, /\bplugins\b/);
    assert.doesNotMatch(PLUGIN_AGENT_PROMPT, /apply_plugin|publish_plugin/);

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

test("shared plugin SQL spans accounts but keeps private databases and other plugin ids separate", async t => {
  const tmpDir = makeTempDir();
  const { server, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    dbPath: path.join(tmpDir, "amadeus.db"),
    pluginsDir: path.join(tmpDir, "plugins"),
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ ok: true, devices: [] }),
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const cleanups = new Set();
  t.after(async () => {
    for (const fn of cleanups) fn();
    shutdown();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function client(owner, id = 'board') {
    return pluginServices(id, {
      getOwner: () => owner,
      async api(url, opts) {
        const { status, data } = await apiCall(port, 'POST', url, { owner, body: JSON.parse(opts.body) });
        if (status !== 200) throw Object.assign(new Error(data.error), { status });
        return data;
      },
    }, cleanups).db;
  }
  const a = client(FRIEND_A), b = client(FRIEND_B);
  const select = 'select body from posts order by body';
  await a.shared.query('create table posts(body text)');
  const before = await b.shared.usage();
  await Promise.all([a.shared, b.shared].map((db, i) => db.query('insert into posts values (?)', ['post' + i])));
  const after = await b.shared.usage();
  assert.notEqual(before.revision, after.revision);
  assert.equal(after.bytes, after.totalBytes);
  assert.deepEqual(await b.shared.query(select), [{ body: 'post0' }, { body: 'post1' }]);
  assert.deepEqual(await a.shared.query(select), await b.shared.query(select));
  assert.equal((await a.cloud.usage()).totalBytes, 0);
  await assert.rejects(a.cloud.query(select), /no such table/);
  await assert.rejects(b.cloud.query(select), /no such table/);
  await assert.rejects(client(FRIEND_A, 'other').shared.query(select), /no such table/);
  await assert.rejects(a.shared.query("attach ':memory:' as extra"), { status: 400 });
  const post = body => apiCall(port, 'POST', '/app/api/plugins/db/shared', { owner: FRIEND_B, body });
  assert.equal((await post({ id: 'board', action: 'revision', owner: FRIEND_B })).data.revision, after.revision);
  assert.equal((await post({ id: 'board', action: 'usage', owner: FRIEND_A })).status, 403);
  assert.equal((await post({ id: '../board', action: 'usage', owner: FRIEND_B })).status, 400);
});

test("internal amadeus MCP plugin commands: read_plugin_guide, apply_plugin, publish_plugin, list_plugins, remove_plugin", async (t) => {
  const tmpDir = makeTempDir();
  const pluginsDir = path.join(tmpDir, "plugins");
  const { server, db, eventBus, pcWorkspaceProxy, chatOrchestrator, shutdown } = createChatApiServer({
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

  const dbRequest = { owner: FRIEND_A, id: 'notes', action: 'query', sql: 'select ? as entry', params: ['ok'] };
  const query = await apiCall(port, 'POST', '/app/api/plugins/db', { body: dbRequest });
  assert.equal(query.status, 200);
  assert.deepEqual(query.data.rows, [{ entry: 'ok' }]);
  const denied = await apiCall(port, 'POST', '/app/api/plugins/db', { owner: FRIEND_B, body: dbRequest });
  assert.equal(denied.status, 403);

  // Create calling dialog for Friend A and Friend B
  const sessA = db.createSession(FRIEND_A, { engine: "agy", title: "тест плагина" });
  const sessB = db.createSession(FRIEND_B, { engine: "codex", title: "чат друга" });
  const pcApiUrl = `http://127.0.0.1:${port}/internal/pc-tools`;

  // By default, plugins MCP is NOT attached and amadeus MCP does NOT expose any plugin tools
  const defaultEnv = resolveExecutionWorkspace({
    session: sessA,
    userBase: path.join(tmpDir, "repos"),
    pcWorkspaceProxy,
    pcApiUrl,
  });
  assert.equal(defaultEnv.mcpUser.some((m) => m.name === "plugins"), false);
  const defaultMcpRes = await callAmadeusMcp(defaultEnv.mcpAmadeus, [
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_plugin_guide", arguments: {} } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_plugins", arguments: {} } },
  ]);
  const defaultToolNames = defaultMcpRes[0].result.tools.map((tool) => tool.name);
  assert.equal(defaultToolNames.includes("read_plugin_guide"), false);
  assert.equal(defaultToolNames.includes("list_plugins"), false);
  assert.equal(defaultToolNames.includes("apply_plugin"), false);
  assert.equal(defaultToolNames.includes("install_local_plugin"), false);
  assert.equal(defaultToolNames.includes("publish_plugin"), false);
  assert.equal(defaultToolNames.includes("remove_plugin"), false);
  assert.equal(defaultMcpRes[1].error?.code, -32601);
  assert.equal(defaultMcpRes[2].error?.code, -32601);

  // Connect built-in Amadeus "plugins" MCP via the standard per-session MCP list
  const builtinPluginsSel = [{ bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "plugins" }];
  const bindA = await apiCall(port, "POST", "/app/api/sessions/mcps", {
    owner: FRIEND_A,
    body: { sessionKey: sessA.key, mcps: builtinPluginsSel },
  });
  assert.equal(bindA.status, 200);
  assert.equal(bindA.data.mcps.length, 1);
  assert.equal(bindA.data.mcps[0].name, "plugins");
  assert.equal(bindA.data.mcps[0].builtin, true);

  const sessAEnabled = db.getSession(sessA.key, FRIEND_A);
  const sessBEnabled = db.patchSession(sessB.key, FRIEND_B, { mcps: builtinPluginsSel });
  const envA = resolveExecutionWorkspace({
    session: sessAEnabled,
    userBase: path.join(tmpDir, "repos"),
    pcWorkspaceProxy,
    pcApiUrl,
  });
  const envB = resolveExecutionWorkspace({
    session: sessBEnabled,
    userBase: path.join(tmpDir, "repos"),
    pcWorkspaceProxy,
    pcApiUrl,
  });
  const mcpA = envA.mcpUser.find((m) => m.name === "plugins");
  const mcpB = envB.mcpUser.find((m) => m.name === "plugins");
  assert.ok(mcpA && mcpB);
  assert.equal(mcpA.envMap.AMADEUS_ONLY_PLUGINS, "1");
  assert.match(envA.workspaceHint, /Встроенные MCP-серверы Amadeus: plugins/);
  assert.match(envA.workspaceHint, /read_plugin_guide/);
  assert.match(envA.workspaceHint, /FrameMono/);
  assert.match(envA.workspaceHint, /640×320.*ретро-пиксель-арт|640×320.*@amadeus icon/);

  // Built-in plugins MCP initializes as "plugins" and exposes plugin + read-only client source tools
  const initPluginsRes = await callAmadeusMcp(mcpA, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_client_files", arguments: {} } },
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "read_client_file", arguments: { path: "app.js", startLine: 1, endLine: 25 } },
    },
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "search_client_code", arguments: { query: "buildPluginsPaneItems", path: "modules" } },
    },
    {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "read_client_file", arguments: { path: "../server.mjs" } },
    },
    {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "read_client_file", arguments: { path: "admin.js" } },
    },
  ]);
  assert.equal(initPluginsRes[0].result.serverInfo.name, "plugins");
  assert.match(initPluginsRes[1].result.tools.find((t) => t.name === "list_plugins").description, /manifest/i);
  assert.match(initPluginsRes[1].result.tools.find((t) => t.name === "publish_plugin").description, /explicitly requested/i);
  assert.match(initPluginsRes[1].result.tools.find((t) => t.name === "install_local_plugin").description, /640x320.*pixel-art thumbnail.*imagegen/i);
  assert.match(initPluginsRes[1].result.tools.find((t) => t.name === "apply_plugin").description, /640x320.*pixel-art thumbnail.*imagegen/i);
  assert.match(initPluginsRes[1].result.tools.find((t) => t.name === "publish_plugin").inputSchema.properties.icon.description, /640x320.*retro pixel art.*imagegen/i);
  assert.deepEqual(
    initPluginsRes[1].result.tools.map((tool) => tool.name),
    [
      "read_plugin_guide",
      "list_plugins",
      "apply_plugin",
      "install_local_plugin",
      "publish_plugin",
      "upload_plugin_native",
      "upload_plugin_asset",
      "list_plugin_assets",
      "delete_plugin_asset",
      "remove_plugin",
      "list_client_files",
      "read_client_file",
      "search_client_code",
    ]
  );

  const listedClient = JSON.parse(initPluginsRes[2].result.content[0].text);
  assert.equal(listedClient.ok, true);
  assert.ok(listedClient.files.some((f) => f.path === "app.js" && f.lines > 1000));
  assert.ok(listedClient.files.some((f) => f.path === "modules/plugin-runtime.js"));
  assert.ok(listedClient.files.some((f) => f.path === "framemono/grid.js"));
  assert.equal(listedClient.files.some((f) => f.path === "admin.js" || f.path === "admin.html"), false);
  assert.equal(listedClient.files.some((f) => f.path.includes("vendor/") || f.path.startsWith("assets/")), false);

  const readClient = JSON.parse(initPluginsRes[3].result.content[0].text);
  assert.equal(readClient.ok, true);
  assert.equal(readClient.path, "app.js");
  assert.equal(readClient.startLine, 1);
  assert.equal(readClient.endLine, 25);
  assert.equal(readClient.truncated, true);
  assert.ok(readClient.content.length > 0);

  const searchClient = JSON.parse(initPluginsRes[4].result.content[0].text);
  assert.equal(searchClient.ok, true);
  assert.ok(searchClient.matches.some((m) => m.path === "modules/plugins-pane.js"));

  const escapeAttempt = JSON.parse(initPluginsRes[5].result.content[0].text);
  assert.equal(escapeAttempt.ok, false);
  const adminAttempt = JSON.parse(initPluginsRes[6].result.content[0].text);
  assert.equal(adminAttempt.ok, false);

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

  const install = async args => {
    const [reply] = await callAmadeusMcp(mcpA, [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "install_local_plugin", arguments: args } },
    ]);
    return JSON.parse(reply.result.content[0].text);
  };
  const getRun = chatOrchestrator.getActiveRun;
  const run = { owner: FRIEND_A, clientId: "preview" };
  const args = { id: "preview", name: "тест", code: rawCodeV1, agentsMd: SAMPLE_AGENTS_MD, enabled: false };
  assert.equal((await install(args)).ok, false, "no broadcast without device");
  chatOrchestrator.getActiveRun = key => key === sessA.key ? run : null;
  try {
    assert.equal((await install({ id: "preview" })).ok, false);
    assert.equal((await install(args)).ok, true);
    assert.equal(eventsA.length, 1);
    assert.equal(eventsA[0].targetClientId, "preview");
    assert.equal(eventsA[0].plugin.enabled, false);
    assert.equal(eventsA[0].plugin.code, rawCodeV1);
    assert.deepEqual((await apiCall(port, "GET", "/app/api/plugins")).data.plugins, []);
  } finally {
    chatOrchestrator.getActiveRun = getRun;
  }

  const responsesA = await callAmadeusMcp(mcpA, [
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_plugin_guide", arguments: {} } },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "apply_plugin", arguments: { id: "matrix-rain", name: "дождь матрицы", description: "зелёные символы", code: rawCodeV1, agentsMd: SAMPLE_AGENTS_MD } },
    },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "publish_plugin", arguments: { id: "matrix-rain", name: "дождь матрицы", description: "зелёные символы", code: rawCodeV1 } },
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

  const guideText = responsesA[0].result.content[0].text;
  assert.match(guideText, /public\/framemono-guide\.html/);
  assert.match(guideText, /window\.Amadeus/);
  assert.match(guideText, /## 01 · окна — одно окно · одна задача/);
  assert.match(guideText, /## 08 · палитра — один фон · четыре тона/);
  assert.match(guideText, /## 09 · кнопки — цвет задаёт окружение/);
  assert.match(guideText, /## 16 · брайль — движение в одной или двух ячейках/);
  assert.match(guideText, /\*\*В Amadeus:\*\*/);
  assert.match(guideText, /apply_plugin/);
  assert.match(guideText, /amadeus\.mcp\.register/);
  assert.match(guideText, /Обложка \(thumbnail\) — по умолчанию для каждого нового плагина/);
  assert.match(guideText, /640×320/);
  assert.match(guideText, /better-plugin-menu\.webp/);
  assert.match(guideText, /obamify\.webp/);
  const guideImages = responsesA[0].result.content.filter((block) => block.type === "image");
  assert.equal(guideImages.length, 2);
  for (const img of guideImages) {
    assert.equal(img.mimeType, "image/webp");
    const raw = Buffer.from(img.data, "base64");
    assert.equal(raw.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(raw.subarray(8, 12).toString("ascii"), "WEBP");
  }
  assert.match(guideText, /ретро-пиксель-арт/);
  assert.match(guideText, /image-generator/);
  assert.match(guideText, /\/\/ @amadeus icon data:image\/webp;base64,/);
  assert.match(guideText, /amadeus\.webview/);
  assert.equal(guideText.includes("PALETTE.positive"), false);
  assert.equal(guideText.includes("normalizeButtonColorsAndBounds"), false);
  const applyRes = JSON.parse(responsesA[1].result.content[0].text);
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.applied, true);
  assert.equal(applyRes.plugin.description, "зелёные символы");

  const pub1 = JSON.parse(responsesA[2].result.content[0].text);
  assert.equal(pub1.ok, true);
  assert.equal(pub1.isUpdate, false);

  const pub2 = JSON.parse(responsesA[3].result.content[0].text);
  assert.equal(pub2.ok, true);
  assert.equal(pub2.isUpdate, true);

  const inspected = JSON.parse(responsesA[4].result.content[0].text);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.plugin.code, rawCodeV2);
  assert.equal(inspected.plugin.description, "зелёные символы");
  const catalog = await apiCall(port, "GET", "/app/api/plugins");
  assert.equal(catalog.data.plugins[0].description, "зелёные символы");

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

test("device drafts publish with confirmation, survive unpublishing and stay independent of catalog removal", async t => {
  const dir = makeTempDir();
  const api = createChatApiServer({
    openclawConfig: makeOpenClawConfig(), openclawDir: dir, dbPath: path.join(dir, "test.db"),
    internalKey: INTERNAL_KEY, enableTelegramPoller: false,
  });
  await new Promise(resolve => api.server.listen(0, "127.0.0.1", resolve));
  const port = api.server.address().port;
  const saved = globalThis.localStorage;
  const files = new Map();
  globalThis.localStorage = {
    getItem: key => files.get(key) ?? null, setItem: (key, v) => files.set(key, v), removeItem: key => files.delete(key),
  };
  t.after(async () => {
    if (saved === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = saved;
    api.shutdown();
    await new Promise(resolve => api.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const runtime = createPluginRuntime({
    draw() {}, getOwner: () => FRIEND_A,
    async api(url, opts = {}) {
      const { data, status } = await apiCall(port, opts.method || "GET", url, {
        body: opts.body && JSON.parse(opts.body),
      });
      if (status !== 200) throw new Error(data.error);
      return data;
    },
  });
  const pane = {};
  const render = (width = 50) => buildPluginsPaneItems({ pluginRuntime: runtime, draw() {} }, pane, width, 30)
    .find(i => i.id === "scroll-plugins").items;
  const button = key => findCardAction(render(), key, "draft");
  const meta = { id: "draft", name: "отладка", description: "тестирование", code: "export default () => {}", agentsMd: SAMPLE_AGENTS_MD };
  const mismatch = await apiCall(port, "POST", "/app/api/plugins/publish", {
    body: { ...meta, owner: FRIEND_A, sha256: "old" },
  });
  assert.equal(mismatch.status, 409);
  await runtime.applyBundleLocally(meta, { enabled: false });
  assert.ok(!button("pub"), "no publishing on unknown catalog state");
  await runtime.refreshCatalog();
  button("pub").onActivate();
  button("cancel").onActivate();
  assert.ok(button("pub"));
  const publish = runtime.publishLocal;
  let task;
  runtime.publishLocal = row => task = publish(row);
  button("pub").onActivate();
  button("confirm").onActivate();
  assert.equal(await task, true);
  assert.ok(!render().some(i => i.id === "plg-local-header"));
  assert.equal(button("unpub").text, "удалить из общего списка");
  assert.equal(button("tgl").text, "[вкл]");
  assert.equal(button("tgl").label, "включить");
  assert.equal(button("rm").text, "удалить с устройства");
  for (const width of [22, 26, 30, 50, 110]) {
    for (const b of render(width).filter(i => i.type === "button")) assert.ok(b.x + textWidth(b.text) <= width - 3);
  }
  const list = async owner => (await apiCall(port, "GET", "/app/api/plugins", { owner })).data.plugins;
  const [entry] = await list(FRIEND_B);
  assert.equal(entry.canUnpublish, false);
  assert.equal(entry.description, meta.description);
  assert.ok(Number(entry.createdAt) > 0);
  assert.equal((await list(ADMIN_OWNER))[0].canUnpublish, true);
  const post = (op, owner, body) => apiCall(port, "POST", "/app/api/plugins/" + op, { owner, body: { owner, ...body } });
  const deletion = { id: meta.id, version: entry.version };
  assert.equal((await post("unpublish", FRIEND_B, deletion)).status, 403);
  assert.equal((await post("unpublish", FRIEND_A, { ...deletion, version: "old" })).status, 409);
  assert.equal((await post("publish", FRIEND_A, { ...meta, code: "changed" })).status, 409);
  assert.equal((await apiCall(port, "GET", "/app/api/plugins/bundle?id=draft")).data.plugin.code, meta.code);

  const unpublish = runtime.unpublish;
  runtime.unpublish = row => task = unpublish(row);
  button("unpub").onActivate();
  assert.equal((await list(FRIEND_A)).length, 1);
  button("confirm").onActivate();
  assert.equal(await task, true);
  assert.deepEqual(await list(FRIEND_A), []);
  assert.ok(button("pub") && button("rm"), "unpublished copy stays installed");
  assert.equal(await publish(runtime.getUnifiedList()[0]), true);
  await runtime.removeLocal(meta.id);
  assert.ok(button("inst") && button("unpub") && !button("rm"));
  assert.equal((await list(FRIEND_A)).length, 1);
  assert.equal((await post("unpublish", ADMIN_OWNER, deletion)).status, 409);
  const [latest] = await list(ADMIN_OWNER);
  assert.equal((await post("unpublish", ADMIN_OWNER, { ...deletion, version: latest.version })).status, 200);
});

test("plugins MCP is controlled strictly by session.mcps (no regex magic on prompt text)", async (t) => {
  const tmpDir = makeTempDir("amadeus-plugins-gate-");
  const seenPluginMcps = [];
  const mockEngine = {
    listModels: async () => [{ id: "openai/gpt-6.2-astra", name: "GPT-6.2" }],
    runTurn: async ({ workspaceEnv }) => {
      seenPluginMcps.push(workspaceEnv.mcpUser.some((m) => m.name === "plugins" && m.builtin));
      return { status: "complete", text: "ок", engineThreadId: "thr_1", tools: [], execs: [], diffs: [] };
    },
    abortTurn: async () => {},
  };
  const { server, db, chatOrchestrator, pcWorkspaceProxy, shutdown } = createChatApiServer({
    vmOpts: { userBase: path.join(tmpDir, "repos") },
    openclawDir: tmpDir,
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

  // 1. Even pasting PLUGIN_AGENT_PROMPT does NOT implicitly enable plugins MCP when not selected in session.mcps
  const turn1 = chatOrchestrator.startTurn({
    sessionKey: sess.key,
    owner: FRIEND_A,
    text: `${PLUGIN_AGENT_PROMPT}\n\nсделай плагин часов`,
  });
  await turn1.completionPromise;
  assert.equal(seenPluginMcps[0], false);

  // 2. Selecting built-in Amadeus "plugins" MCP in session.mcps attaches it cleanly (and never reports it offline)
  const builtinSel = [{ bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "plugins" }];
  const resolved = await pcWorkspaceProxy.resolveSessionMcps(FRIEND_A, builtinSel);
  assert.deepEqual(resolved, { active: [], offline: [] });

  db.patchSession(sess.key, FRIEND_A, { mcps: builtinSel });
  const turn2 = chatOrchestrator.startTurn({
    sessionKey: sess.key,
    owner: FRIEND_A,
    text: "сделай плагин часов в углу",
  });
  await turn2.completionPromise;
  assert.equal(seenPluginMcps[1], true);

  // 3. Removing it from session.mcps disables it again
  db.patchSession(sess.key, FRIEND_A, { mcps: [] });
  const turn3 = chatOrchestrator.startTurn({
    sessionKey: sess.key,
    owner: FRIEND_A,
    text: "обычный вопрос",
  });
  await turn3.completionPromise;
  assert.equal(seenPluginMcps[2], false);
});

test("plugin runtime keeps live host getters across pane switches and fires onPluginDeactivated only on disable/remove", async () => {
  const store = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  try {
    let activePane = { paneId: 1, rightView: "chat" };
    const deactivated = [];
    let capturedHandle = null;
    globalThis.__capturePluginHandle = (h) => {
      capturedHandle = h;
    };

    const rt = createPluginRuntime({
      api: async () => ({ plugins: [] }),
      draw: () => {},
      showNotice: () => {},
      onPluginDeactivated: (id) => deactivated.push(id),
      getHostContext: () => ({ state: activePane, PALETTE: { light: "#ffb4d1" } }),
    });

    const code = "export default function (amadeus) { globalThis.__capturePluginHandle(amadeus); }";
    await rt.applyBundleLocally({ id: "browser", name: "браузер", code, updatedAt: 1 });
    assert.equal(capturedHandle.state.paneId, 1);

    // Switching active pane updates amadeus.state live without stale snapshot
    activePane = { paneId: 2, rightView: "plugin:browser" };
    assert.equal(capturedHandle.state.paneId, 2);
    assert.equal(capturedHandle.state.rightView, "plugin:browser");

    // Hot re-apply does NOT fire onPluginDeactivated (keeps open plugin pane alive)
    await rt.applyBundleLocally({ id: "browser", name: "браузер", code, updatedAt: 2 });
    assert.deepEqual(deactivated, []);

    // Explicit disable and remove fire onPluginDeactivated
    await rt.setEnabled("browser", false);
    assert.deepEqual(deactivated, ["browser"]);
    await rt.removeLocal("browser");
    assert.deepEqual(deactivated, ["browser", "browser"]);
  } finally {
    delete globalThis.__capturePluginHandle;
    globalThis.localStorage = prevStorage;
  }
});

test("plugins MCP enforces mandatory AGENTS.md, supports mine/scope filters, owner drafts, includeCode: false, and legacy catalog plugins", async (t) => {
  const tmpDir = makeTempDir("amadeus-plugins-agents-");
  const pluginsDir = path.join(tmpDir, "plugins");

  // Seed a pre-existing legacy catalog plugin on disk WITHOUT agents/<id>.md
  fs.mkdirSync(path.join(pluginsDir, "modules"), { recursive: true });
  const legacyCode = "export default function () {}";
  fs.writeFileSync(path.join(pluginsDir, "modules", "legacy-mod.mjs"), legacyCode, "utf8");
  fs.writeFileSync(
    path.join(pluginsDir, "registry.json"),
    JSON.stringify({
      version: 3,
      plugins: [
        {
          id: "legacy-mod",
          name: "старый мод",
          description: "работает со старой версии",
          authorOwner: FRIEND_A,
          authorName: "@friend_a",
          sha256: "0".repeat(64),
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        },
      ],
    }),
    "utf8"
  );

  const { server, db, pcWorkspaceProxy, chatOrchestrator, shutdown } = createChatApiServer({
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

  const builtinPluginsSel = [{ bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "plugins" }];
  const sessA = db.createSession(FRIEND_A, { engine: "codex", mcps: builtinPluginsSel });
  const sessB = db.createSession(FRIEND_B, { engine: "codex", mcps: builtinPluginsSel });
  const pcApiUrl = `http://127.0.0.1:${port}/internal/pc-tools`;
  const envA = resolveExecutionWorkspace({ session: sessA, userBase: path.join(tmpDir, "repos"), pcWorkspaceProxy, pcApiUrl });
  const envB = resolveExecutionWorkspace({ session: sessB, userBase: path.join(tmpDir, "repos"), pcWorkspaceProxy, pcApiUrl });
  const mcpA = envA.mcpUser.find((m) => m.name === "plugins");
  const mcpB = envB.mcpUser.find((m) => m.name === "plugins");
  assert.match(envA.workspaceHint, /AGENTS\.md/);

  const call = async (mcp, name, args = {}) => {
    const [res] = await callAmadeusMcp(mcp, [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    ]);
    return JSON.parse(res.result.content[0].text);
  };

  // 1. Missing or too-short agentsMd is strictly rejected on install_local_plugin, apply_plugin (with code), and publish_plugin
  const getRun = chatOrchestrator.getActiveRun;
  const runA = { owner: FRIEND_A, clientId: "dev-a" };
  const runB = { owner: FRIEND_B, clientId: "dev-b" };
  chatOrchestrator.getActiveRun = (key) => (key === sessA.key ? runA : key === sessB.key ? runB : null);
  try {
    const noAgentsInstall = await call(mcpA, "install_local_plugin", {
      id: "draft-a",
      name: "черновик",
      code: "export default () => {}",
    });
    assert.equal(noAgentsInstall.ok, false);
    assert.match(noAgentsInstall.error, /AGENTS\.md/);

    const shortAgentsApply = await call(mcpA, "apply_plugin", {
      id: "draft-a",
      name: "черновик",
      code: "export default () => {}",
      agentsMd: "слишком коротко",
    });
    assert.equal(shortAgentsApply.ok, false);
    assert.match(shortAgentsApply.error, /короткий/);

    const noAgentsPublish = await call(mcpA, "publish_plugin", {
      id: "pub-a",
      name: "плагин а",
      code: "export default () => {}",
    });
    assert.equal(noAgentsPublish.ok, false);
    assert.match(noAgentsPublish.error, /AGENTS\.md/);

    // 2. Legacy catalog plugin without AGENTS.md still loads & can be installed by id,
    //    but cannot be updated via publish_plugin until AGENTS.md is supplied
    const legacyInstall = await call(mcpB, "apply_plugin", { id: "legacy-mod" });
    assert.equal(legacyInstall.ok, true);
    const legacyUpdateFail = await call(mcpA, "publish_plugin", {
      id: "legacy-mod",
      name: "старый мод",
      code: "export default () => { /* v2 */ }",
    });
    assert.equal(legacyUpdateFail.ok, false);
    assert.match(legacyUpdateFail.error, /AGENTS\.md/);

    // 3. Friend A creates an unpublished draft and a published plugin; Friend B creates a published plugin + unpublished draft + draft override of pub-b
    const agentsA = "# Плагин A (base)\n\nМотивация: автор хотел общую шину событий [window.__bus].\nИнтеграция: зависимые плагины подписываются через `window.__bus.on('tick', fn)`.";
    const agentsDraftA = "# Черновик A\n\nМотивация: локальный эксперимент автора A до публикации в каталог Amadeus.";
    const agentsB = "# Плагин B\n\nМотивация: пользователь B сделал виджет статистики с API `window.__statsB`.";
    const agentsBOverride = "# Плагин B (v2 draft)\n\nМотивация: локальная доработка v2 с новым методом `window.__statsB.reset()`.";
    const agentsDraftB = "# Черновик B\n\nМотивация: приватный локальный черновик пользователя B, скрытый от других.";

    assert.equal(
      (await call(mcpA, "install_local_plugin", { id: "draft-a", name: "черновик а", code: "export default () => 'da'", agentsMd: agentsDraftA })).ok,
      true
    );
    assert.equal(
      (await call(mcpA, "publish_plugin", { id: "pub-a", name: "плагин а", code: "export default () => 'pa'", agentsMd: agentsA, apply: false })).ok,
      true
    );
    assert.equal(
      (await call(mcpB, "publish_plugin", { id: "pub-b", name: "плагин б", code: "export default () => 'pb'", agentsMd: agentsB, apply: false })).ok,
      true
    );
    assert.equal(
      (await call(mcpB, "install_local_plugin", { id: "draft-b", name: "черновик б", code: "export default () => 'db'", agentsMd: agentsDraftB })).ok,
      true
    );
    assert.equal(
      (await call(mcpB, "install_local_plugin", { id: "pub-b", name: "плагин б", code: "export default () => 'pb-v2'", agentsMd: agentsBOverride })).ok,
      true
    );

    // 4. Friend A list_plugins(): sees catalog (legacy-mod, pub-a, pub-b) + own draft-a, NEVER sees Friend B's drafts
    const allForA = await call(mcpA, "list_plugins", {});
    assert.equal(allForA.ok, true);
    assert.equal(allForA.currentAuthor.owner, FRIEND_A);
    assert.equal(allForA.plugins.some((p) => p.id === "draft-b"), false, "other user drafts must be isolated");
    assert.equal(allForA.plugins.find((p) => p.id === "pub-a")?.isMine, true);
    assert.equal(allForA.plugins.find((p) => p.id === "pub-a")?.hasAgentsMd, true);
    assert.equal(allForA.plugins.find((p) => p.id === "pub-b")?.isMine, false);
    assert.equal(allForA.plugins.find((p) => p.id === "legacy-mod")?.hasAgentsMd, false);
    assert.equal(allForA.plugins.find((p) => p.id === "draft-a")?.source, "draft");
    assert.equal(allForA.plugins.find((p) => p.id === "draft-a")?.localDraft, true);
    assert.equal(allForA.plugins.find((p) => p.id === "draft-a")?.isMine, true);

    // 5. Friend A list_plugins({ mine: true }): ONLY Friend A's catalog plugins + Friend A's drafts
    const mineForA = await call(mcpA, "list_plugins", { mine: true });
    assert.equal(mineForA.ok, true);
    assert.equal(mineForA.mine, true);
    assert.deepEqual(
      mineForA.plugins.map((p) => `${p.source}:${p.id}`).sort(),
      ["catalog:legacy-mod", "catalog:pub-a", "draft:draft-a"]
    );

    const draftsOnlyA = await call(mcpA, "list_plugins", { scope: "drafts" });
    assert.deepEqual(draftsOnlyA.plugins.map((p) => p.id), ["draft-a"]);

    const catalogMineA = await call(mcpA, "list_plugins", { mine: true, scope: "catalog" });
    assert.deepEqual(catalogMineA.plugins.map((p) => p.id).sort(), ["legacy-mod", "pub-a"]);

    // 6. Inspecting a parent plugin for "plugin-for-plugin" with includeCode: false returns AGENTS.md without JS code
    const parentDocs = await call(mcpB, "list_plugins", { id: "pub-a", includeCode: false });
    assert.equal(parentDocs.ok, true);
    assert.equal(parentDocs.plugin.id, "pub-a");
    assert.equal(parentDocs.plugin.isMine, false);
    assert.equal(parentDocs.plugin.agentsMd, agentsA);
    assert.equal(parentDocs.plugin.code, undefined);

    // 7. Friend B inspecting pub-b: default returns local draft override; scope: 'catalog' returns published version
    const bDraftView = await call(mcpB, "list_plugins", { id: "pub-b" });
    assert.equal(bDraftView.plugin.source, "draft");
    assert.equal(bDraftView.plugin.publishedInCatalog, true);
    assert.equal(bDraftView.plugin.code, "export default () => 'pb-v2'");
    assert.equal(bDraftView.plugin.agentsMd, agentsBOverride);

    const bCatalogView = await call(mcpB, "list_plugins", { id: "pub-b", scope: "catalog" });
    assert.equal(bCatalogView.plugin.source, "catalog");
    assert.equal(bCatalogView.plugin.hasLocalDraft, true);
    assert.equal(bCatalogView.plugin.code, "export default () => 'pb'");
    assert.equal(bCatalogView.plugin.agentsMd, agentsB);

    // 8. Reloading registry from disk preserves both catalog AGENTS.md and per-owner drafts
    const reloaded = createPluginsRegistry({ pluginsDir });
    assert.equal(reloaded.get("pub-a").agentsMd, agentsA);
    assert.equal(reloaded.get("legacy-mod").hasAgentsMd, false);
    assert.equal(reloaded.getDraft(FRIEND_A, "draft-a").agentsMd, agentsDraftA);
    assert.equal(reloaded.getDraft(FRIEND_B, "draft-b").agentsMd, agentsDraftB);

    // 9. Removing local draft via remove_plugin removes it from server drafts too
    assert.equal((await call(mcpA, "remove_plugin", { id: "draft-a", scope: "local" })).ok, true);
    assert.deepEqual((await call(mcpA, "list_plugins", { scope: "drafts" })).plugins, []);
  } finally {
    chatOrchestrator.getActiveRun = getRun;
  }
});

test("FrameMono virtual scroll keeps _laidOutStart accurate when tall card boxes overhang the buffer", () => {
  const view = Object.create(FrameMono.prototype);
  const cellHeight = 14;
  view.columns = 40;
  view.rows = 100;
  view.cellHeight = cellHeight;
  view.viewportRows = 20;
  view.disposed = false;
  view.grid = new Grid(40, 100);
  view.palette = { background: "#000", foreground: "#fff", line: "#444", muted: "#888", dim: "#555" };
  view.nodes = new Map();
  view.inputUnderlines = [];
  view.hovered = null;
  view.pressed = null;
  view.focused = null;
  view.menuId = null;
  view.menuInfo = null;
  view.buttonSurface = null;
  view.buttonColor = null;
  view._laidOutStart = 0;
  view._laidOutEnd = 0;
  view._writtenStart = 0;
  view._writtenEnd = 0;
  view._perfRecord = () => {};
  view.scheduleSyncSelection = () => {};
  view.hasActiveSelection = () => false;
  let reconciledRange = null;
  view.reconcileVirtualNodes = (s, e) => { reconciledRange = [s, e]; };
  view.scrollHost = { scrollTop: 40 * cellHeight, clientHeight: 20 * cellHeight };
  view.items = [
    { id: "card-0", type: "box", x: 1, y: 0, width: 24, height: 18 },
    { id: "title-0", type: "text", x: 3, y: 7, width: 18, text: "плагин" },
  ];

  // Scrolled down to row 40 -> rangeStart is 16. Box overhangs from y=0..18,
  // so _writtenStart is 0, but _laidOutStart MUST remain 16 (not 0!), because row 7 wasn't laid out.
  assert.equal(view.syncVirtualWindow(true), true);
  assert.equal(view._writtenStart, 0);
  assert.equal(view._laidOutStart, 16);
  assert.equal(view.grid.cells[7]?.[3]?.glyph, undefined);

  // Scrolling back up to top (row 0) MUST immediately trigger relayout and restore row 7 text!
  view.scrollHost.scrollTop = 0;
  assert.equal(view.syncVirtualWindow(false), true);
  assert.deepEqual(reconciledRange, [0, 46]);
  assert.equal(view._laidOutStart, 0);
  assert.equal(view.grid.cells[7]?.[3]?.glyph, "п");
});

test("owner server drafts sync via GET /app/api/plugins, bundle?source=draft, SSE fallback, and UI actions", async (t) => {
  const tmpDir = makeTempDir();
  const pluginsDir = path.join(tmpDir, "plugins");
  const seedReg = createPluginsRegistry({ pluginsDir });
  seedReg.saveDraft({
    id: "auto-draft",
    name: "автоввод",
    description: "черновик для автоответов",
    owner: FRIEND_A,
    authorName: "@friendA",
    code: "export default function () { return () => {}; }",
    agentsMd: SAMPLE_AGENTS_MD,
  });
  seedReg.saveDraft({
    id: "only-on-server",
    name: "черновик на сервере",
    description: "не установлен на устройстве",
    owner: FRIEND_A,
    authorName: "@friendA",
    code: "export default function () { return () => {}; }",
    agentsMd: SAMPLE_AGENTS_MD,
  });
  seedReg.saveDraft({
    id: "secret-b",
    name: "чужой черновик",
    owner: FRIEND_B,
    authorName: "@friendB",
    code: "export default function () { return () => {}; }",
    agentsMd: SAMPLE_AGENTS_MD,
  });

  const { server, eventBus, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    dbPath: path.join(tmpDir, "amadeus.db"),
    pluginsDir,
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ ok: true, devices: [] }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const store = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  t.after(async () => {
    globalThis.localStorage = prevStorage;
    shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. GET /app/api/plugins isolates drafts per owner
  const listA = await apiCall(port, "GET", "/app/api/plugins", { owner: FRIEND_A });
  assert.equal(listA.status, 200);
  assert.deepEqual(listA.data.drafts.map((d) => d.id).sort(), ["auto-draft", "only-on-server"]);
  assert.equal(listA.data.drafts.every((d) => d.localDraft === true), true);

  const listB = await apiCall(port, "GET", "/app/api/plugins", { owner: FRIEND_B });
  assert.equal(listB.status, 200);
  assert.deepEqual(listB.data.drafts.map((d) => d.id), ["secret-b"]);

  // 2. GET /app/api/plugins/bundle?source=draft returns owner's draft and hides it from others & default catalog
  const bundleA = await apiCall(port, "GET", "/app/api/plugins/bundle?id=auto-draft&source=draft", { owner: FRIEND_A });
  assert.equal(bundleA.status, 200);
  assert.equal(bundleA.data.plugin.localDraft, true);
  assert.match(bundleA.data.plugin.code, /export default function/);

  const bundleWrongOwner = await apiCall(port, "GET", "/app/api/plugins/bundle?id=auto-draft&source=draft", { owner: FRIEND_B });
  assert.equal(bundleWrongOwner.status, 404);

  const bundleCatalog = await apiCall(port, "GET", "/app/api/plugins/bundle?id=auto-draft", { owner: FRIEND_A });
  assert.equal(bundleCatalog.status, 404);

  // 3. Client runtime syncs server drafts into local list, renders card, installs from draft, and deletes server-only draft
  const rt = createPluginRuntime({
    getOwner: () => FRIEND_A,
    api: async (url, opts = {}) => {
      const method = opts.method || "GET";
      const body = opts.body ? JSON.parse(opts.body) : undefined;
      const { status, data } = await apiCall(port, method, url, { owner: FRIEND_A, body });
      if (status !== 200) throw Object.assign(new Error(data.error || "api error"), { status });
      return data;
    },
    draw: () => {},
    showNotice: () => {},
    getHostContext: () => ({ PALETTE: { light: "#ffb4d1" } }),
  });

  // Even when a targeted SSE apply arrives for another clientId, runtime refreshes drafts so the plugin appears
  await rt.handleSseEvent(
    { action: "apply", targetClientId: "other-tab-id", plugin: { id: "auto-draft", localDraft: true } },
    "my-tab-id"
  );
  const unifiedBefore = rt.getUnifiedList();
  const serverOnlyRow = unifiedBefore.find((r) => r.id === "auto-draft");
  assert.ok(serverOnlyRow);
  assert.equal(serverOnlyRow.localOnly, true);
  assert.equal(serverOnlyRow.localDraft, true);
  assert.equal(serverOnlyRow.serverDraftOnly, true);
  assert.equal(serverOnlyRow.saved, false);
  assert.equal(serverOnlyRow.installed, false);

  // Plugins pane shows 'черновик' status, [установить], and [удалить черновик] without [опубликовать]
  const pane = {};
  const scrollItems = buildPluginsPaneItems(
    { draw: () => {}, pluginRuntime: rt, state: {} },
    pane,
    100,
    28
  ).find((i) => i.id === "scroll-plugins").items;
  assert.equal(scrollItems.find((i) => i.id === "plg-status-auto-draft")?.text, "черновик");
  assert.equal(scrollItems.find((i) => i.id === "plg-inst-auto-draft")?.text, "[установить]");
  assert.equal(findCardAction(scrollItems, "rm", "auto-draft")?.text, "удалить черновик");
  assert.equal(findCardAction(scrollItems, "pub", "auto-draft"), null);

  // Installing fetches ?source=draft and marks it saved + installed + enabled
  const installedOk = await rt.installFromCatalog("auto-draft");
  assert.equal(installedOk, true);
  const installedRow = rt.getUnifiedList().find((r) => r.id === "auto-draft");
  assert.equal(installedRow.saved, true);
  assert.equal(installedRow.installed, true);
  assert.equal(installedRow.enabled, true);
  assert.equal(installedRow.localDraft, true);
  assert.equal(installedRow.serverDraftOnly, undefined);

  // Newer server draft flags hasUpdate + draftUpdate on locally installed draft
  rt.state.drafts = rt.state.drafts.map((d) =>
    d.id === "auto-draft"
      ? { ...d, sha256: "f".repeat(64), updatedAt: Number(d.updatedAt || 0) + 60_000, description: "обновлённый черновик" }
      : d
  );
  const updatedRow = rt.getUnifiedList().find((r) => r.id === "auto-draft");
  assert.equal(updatedRow.hasUpdate, true);
  assert.equal(updatedRow.draftUpdate, true);
  assert.equal(updatedRow.description, "обновлённый черновик");

  // Removing a server-only draft calls /app/api/plugins/draft/remove and broadcasts drafts_changed
  const sseEvents = [];
  const mockRes = {
    writeHead() {},
    write(chunk) {
      const m = String(chunk).match(/event: plugins\ndata: ([^\n]+)/);
      if (m) sseEvents.push(JSON.parse(m[1]));
    },
    on() {},
  };
  const detach = eventBus.attachClient(FRIEND_A, { headers: {}, on() {} }, mockRes);
  try {
    const removedServerOnly = await rt.removeLocal("only-on-server", { notify: false });
    assert.equal(removedServerOnly, true);
    assert.equal(rt.getUnifiedList().some((r) => r.id === "only-on-server"), false);
    assert.ok(
      sseEvents.some((e) => e.action === "drafts_changed" && e.id === "only-on-server"),
      "draft/remove must broadcast drafts_changed"
    );
    const listAfter = await apiCall(port, "GET", "/app/api/plugins", { owner: FRIEND_A });
    assert.deepEqual(listAfter.data.drafts.map((d) => d.id), ["auto-draft"]);
  } finally {
    detach();
  }
});

test("plugins header shows (обновить: n) only when installed plugins have updates and adapts cleanly across widths", () => {
  let updateAllCalls = 0;
  const rowsWithUpdates = [
    { id: "p1", name: "первый", saved: true, enabled: true, hasUpdate: true },
    { id: "p2", name: "второй", saved: true, enabled: false, hasUpdate: true },
    { id: "p3", name: "третий", saved: true, enabled: true, hasUpdate: false },
    { id: "p4", name: "каталог", saved: false, installed: false, hasUpdate: false },
  ];
  const state = { updatingAll: false, installingId: "" };
  const ctx = {
    draw() {},
    pluginRuntime: {
      state,
      getUnifiedList: () => rowsWithUpdates,
      updateAllInstalled: () => { updateAllCalls += 1; },
    },
  };

  for (const w of [22, 26, 30, 38, 46, 64, 84, 100, 128]) {
    const ui = buildPluginsPaneItems(ctx, {}, w, 24);
    checkHeaderNoOverlap(ui, w);
    assert.equal(ui.find((i) => i.id === "plg-refresh"), undefined);
    const updBtn = ui.find((i) => i.id === "plg-update-all");
    assert.ok(updBtn, `plg-update-all must render at width=${w}`);
    const searchBtn = ui.find((i) => i.id === "plg-search");
    if (searchBtn) assert.ok(updBtn.x < searchBtn.x, `update button must sit left of search at width=${w}`);
  }

  const ui100 = buildPluginsPaneItems(ctx, {}, 100, 24);
  const upd100 = ui100.find((i) => i.id === "plg-update-all");
  assert.equal(upd100.text, "[обновить: 2]");
  assert.equal(upd100.intent, "success");
  assert.equal(upd100.disabled, false);
  upd100.onActivate();
  assert.equal(updateAllCalls, 1);

  // Even when search filters down visible rows, header count reflects all outdated installed plugins
  const filteredPane = { pluginsSearch: { open: true, query: "третий" } };
  const uiFiltered = buildPluginsPaneItems(ctx, filteredPane, 100, 24);
  assert.equal(uiFiltered.find((i) => i.id === "plg-update-all")?.text, "[обновить: 2]");

  // While batch update is running, header button shows progress and disables card install/update actions
  state.updatingAll = true;
  const uiBusy = buildPluginsPaneItems(ctx, {}, 100, 24);
  const updBusy = uiBusy.find((i) => i.id === "plg-update-all");
  assert.equal(updBusy.text, "[обновление…]");
  assert.equal(updBusy.disabled, true);
  const busyScroll = uiBusy.find((i) => i.id === "scroll-plugins").items;
  assert.equal(busyScroll.find((i) => i.id === "plg-upd-p1")?.disabled, true);
  assert.equal(busyScroll.find((i) => i.id === "plg-inst-p4")?.disabled, true);

  // Hidden when there are no updates and not currently updating
  state.updatingAll = false;
  const noUpdatesCtx = {
    draw() {},
    pluginRuntime: {
      state,
      getUnifiedList: () => rowsWithUpdates.map((r) => ({ ...r, hasUpdate: false })),
    },
  };
  const uiZero = buildPluginsPaneItems(noUpdatesCtx, {}, 100, 24);
  assert.equal(uiZero.find((i) => i.id === "plg-update-all"), undefined);
  assert.equal(uiZero.find((i) => i.id === "plg-refresh"), undefined);
});

test("pluginRuntime.updateAllInstalled updates only outdated installed plugins in dependency order and summarizes notices", async () => {
  const store = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  try {
    const notices = [];
    const fetchedIds = [];
    const executed = [];
    globalThis.__updAllLog = (tag) => executed.push(tag);

    const bundles = {
      "dep-base": {
        id: "dep-base",
        name: "база",
        description: "базовый плагин v2",
        authorName: "@me",
        sha256: "b2".repeat(32),
        updatedAt: 2000,
        code: "export default function () { globalThis.__updAllLog('base-v2'); }",
      },
      "dep-child": {
        id: "dep-child",
        name: "дочерний",
        description: "зависимый плагин v2",
        authorName: "@me",
        sha256: "c2".repeat(32),
        updatedAt: 2000,
        code: "// @amadeus requires: dep-base\nexport default function () { globalThis.__updAllLog('child-v2'); }",
      },
      "off-plugin": {
        id: "off-plugin",
        name: "выключенный",
        description: "обновляется выключенным",
        authorName: "@me",
        sha256: "d2".repeat(32),
        updatedAt: 2000,
        code: "export default function () { globalThis.__updAllLog('off-v2'); }",
      },
      "up-to-date": {
        id: "up-to-date",
        name: "свежий",
        description: "без обновлений",
        authorName: "@me",
        sha256: "u1".repeat(32),
        updatedAt: 1000,
        code: "export default function () { globalThis.__updAllLog('up-to-date'); }",
      },
      "not-installed": {
        id: "not-installed",
        name: "не установлен",
        description: "только в каталоге",
        authorName: "@me",
        sha256: "n1".repeat(32),
        updatedAt: 2000,
        code: "export default function () {}",
      },
    };

    const rt = createPluginRuntime({
      api: async (url) => {
        if (url === "/app/api/plugins") {
          return {
            plugins: Object.values(bundles).map(({ code, ...meta }) => ({
              ...meta,
              manifest: meta.id === "dep-child" ? { requires: ["dep-base"] } : undefined,
            })),
            drafts: [],
          };
        }
        const m = /\/app\/api\/plugins\/bundle\?id=([^&]+)/.exec(url);
        if (m) {
          const id = decodeURIComponent(m[1]);
          fetchedIds.push(id);
          return { plugin: bundles[id] };
        }
        throw new Error("unexpected url: " + url);
      },
      draw: () => {},
      showNotice: (msg) => notices.push(msg),
      getHostContext: () => ({}),
    });

    // Install v1 copies: dep-child newer than dep-base locally so default sort would put dep-child first
    await rt.applyBundleLocally(
      { id: "dep-base", name: "база", sha256: "b1".repeat(32), updatedAt: 1000, code: "export default () => {}" },
      { enabled: true, notify: false }
    );
    await rt.applyBundleLocally(
      {
        id: "dep-child",
        name: "дочерний",
        sha256: "c1".repeat(32),
        updatedAt: 1500,
        code: "// @amadeus requires: dep-base\nexport default () => {}",
      },
      { enabled: true, notify: false }
    );
    await rt.applyBundleLocally(
      { id: "off-plugin", name: "выключенный", sha256: "d1".repeat(32), updatedAt: 1200, code: "export default () => {}" },
      { enabled: false, notify: false }
    );
    await rt.applyBundleLocally(
      { id: "up-to-date", name: "свежий", sha256: "u1".repeat(32), updatedAt: 1000, code: "export default () => {}" },
      { enabled: true, notify: false }
    );

    await rt.refreshCatalog();
    const beforeOutdated = rt.getUnifiedList().filter((r) => r.hasUpdate).map((r) => r.id).sort();
    assert.deepEqual(beforeOutdated, ["dep-base", "dep-child", "off-plugin"]);

    const res = await rt.updateAllInstalled();
    assert.deepEqual(res, { updated: 3, total: 3, failed: 0 });
    assert.equal(rt.state.updatingAll, false);
    assert.equal(rt.state.installingId, "");
    // dep-base must be updated before dep-child despite dep-child having newer local updatedAt
    assert.ok(fetchedIds.indexOf("dep-base") < fetchedIds.indexOf("dep-child"));
    assert.equal(fetchedIds.includes("up-to-date"), false);
    assert.equal(fetchedIds.includes("not-installed"), false);
    // off-plugin stays disabled after update
    assert.deepEqual(executed, ["base-v2", "child-v2"]);
    assert.equal(rt.getUnifiedList().find((r) => r.id === "off-plugin")?.enabled, false);
    assert.equal(rt.getUnifiedList().filter((r) => r.hasUpdate).length, 0);
    assert.deepEqual(notices, ["обновлено плагинов: 3"]);
  } finally {
    delete globalThis.__updAllLog;
    globalThis.localStorage = prevStorage;
  }
});

test("hidden plugin tags (preinstalled, recommended) and rollout persist, enforce admin-only API, and survive republish", async (t) => {
  const tmpRoot = makeTempDir("amadeus-plugin-tags-");
  const pluginsDir = path.join(tmpRoot, "plugins");
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  let now = 1_700_000_000_000;
  const reg = createPluginsRegistry({ pluginsDir, clock: () => now });
  reg.publish({
    id: "starter",
    name: "стартовый",
    owner: FRIEND_A,
    code: "export default () => 1;",
    agentsMd: SAMPLE_AGENTS_MD,
  });
  const initialUpdatedAt = reg.list()[0].updatedAt;
  assert.deepEqual(reg.list()[0].tags, []);
  assert.equal(reg.list()[0].rolloutAt, undefined);

  assert.throws(() => reg.setTags("starter", { tags: ["recommended"], isAdmin: false }), { status: 403 });
  assert.throws(() => reg.triggerRollout("starter", { isAdmin: false }), { status: 403 });
  assert.throws(() => reg.setTags("starter", { tags: ["unknown"], isAdmin: true }), { status: 400 });
  assert.throws(() => reg.setTags("missing", { tags: ["recommended"], isAdmin: true }), { status: 404 });

  now += 10_000;
  const tagged = reg.setTags("starter", { tags: ["recommended", "preinstalled"], isAdmin: true });
  assert.deepEqual(tagged.plugin.tags, ["preinstalled", "recommended"]);
  assert.equal(tagged.plugin.updatedAt, initialUpdatedAt, "changing tags must not bump updatedAt");

  now += 5_000;
  const rolled1 = reg.triggerRollout("starter", { isAdmin: true });
  assert.equal(rolled1.rolloutAt, now);
  const rolled2 = reg.triggerRollout("starter", { isAdmin: true });
  assert.equal(rolled2.rolloutAt, now + 1, "consecutive rollouts must stay strictly monotonic");

  // Republishing code preserves tags and rolloutAt
  now += 20_000;
  reg.publish({
    id: "starter",
    name: "стартовый",
    owner: FRIEND_A,
    code: "export default () => 2;",
    agentsMd: SAMPLE_AGENTS_MD,
  });

  const reloaded = createPluginsRegistry({ pluginsDir, clock: () => now });
  const persisted = reloaded.list().find((p) => p.id === "starter");
  assert.deepEqual(persisted.tags, ["preinstalled", "recommended"]);
  assert.equal(persisted.rolloutAt, rolled2.rolloutAt);

  // End-to-end HTTP routes: admin vs non-admin
  const { server, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    dbPath: path.join(tmpRoot, "amadeus.db"),
    pluginsDir,
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ ok: true, devices: [] }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  t.after(async () => {
    shutdown();
    await new Promise((resolve) => server.close(resolve));
  });

  const friendList = await apiCall(port, "GET", "/app/api/plugins", { owner: FRIEND_A });
  assert.equal(friendList.status, 200);
  assert.equal(friendList.data.isAdmin, false);
  assert.equal(friendList.data.plugins[0].canManageTags, false);
  assert.deepEqual(friendList.data.plugins[0].tags, ["preinstalled", "recommended"]);

  const adminList = await apiCall(port, "GET", "/app/api/plugins", { owner: ADMIN_OWNER });
  assert.equal(adminList.status, 200);
  assert.equal(adminList.data.isAdmin, true);
  assert.equal(adminList.data.plugins[0].canManageTags, true);

  const friendTagRes = await apiCall(port, "POST", "/app/api/plugins/tags", {
    owner: FRIEND_A,
    body: { owner: FRIEND_A, id: "starter", tags: [] },
  });
  assert.equal(friendTagRes.status, 403);

  const adminTagRes = await apiCall(port, "POST", "/app/api/plugins/tags", {
    owner: ADMIN_OWNER,
    body: { owner: ADMIN_OWNER, id: "starter", tags: ["recommended"] },
  });
  assert.equal(adminTagRes.status, 200);
  assert.deepEqual(adminTagRes.data.plugin.tags, ["recommended"]);

  const friendRollout = await apiCall(port, "POST", "/app/api/plugins/rollout", {
    owner: FRIEND_A,
    body: { owner: FRIEND_A, id: "starter" },
  });
  assert.equal(friendRollout.status, 403);

  const adminRollout = await apiCall(port, "POST", "/app/api/plugins/rollout", {
    owner: ADMIN_OWNER,
    body: { owner: ADMIN_OWNER, id: "starter" },
  });
  assert.equal(adminRollout.status, 200);
  assert.ok(adminRollout.data.rolloutAt > rolled2.rolloutAt);
});

test("recommended plugins render amber star at right edge of title, sort first by default, and expose admin-only tag menu", async () => {
  const { PALETTE } = await import("./public/modules/constants.js");
  const rows = [
    { id: "newest", name: "самый новый", description: "обычный", updatedAt: 5000, tags: [], canManageTags: true },
    { id: "pick-old", name: "выбор старый", description: "рекомендован", updatedAt: 1000, tags: ["recommended"], canManageTags: true },
    { id: "pick-new", name: "выбор новый и очень длинное название", description: "рекомендован", updatedAt: 3000, tags: ["preinstalled", "recommended"], canManageTags: true },
    { id: "pre-only", name: "скрытый старт", description: "только предустановленный", updatedAt: 4000, tags: ["preinstalled"], canManageTags: false },
  ];

  // Default sort ("recommended" desc): starred first (by updatedAt desc), then non-starred (by updatedAt desc)
  assert.deepEqual(
    filterAndSortPlugins(rows).map((r) => r.id),
    ["pick-new", "pick-old", "newest", "pre-only"]
  );
  // Explicit sort by updated ignores star priority
  assert.deepEqual(
    filterAndSortPlugins(rows, { sort: { by: "updated", dir: "desc" } }).map((r) => r.id),
    ["newest", "pre-only", "pick-new", "pick-old"]
  );

  const toggled = [];
  const rolledOut = [];
  const ctx = {
    draw() {},
    pluginRuntime: {
      state: { isAdmin: true },
      getUnifiedList: () => rows,
      togglePluginTag: (row, tag) => toggled.push([row.id, tag]),
      rolloutPluginToAll: (row) => rolledOut.push(row.id),
    },
  };

  for (const w of [30, 66, 96, 124]) {
    const pane = {};
    const scrollItems = buildPluginsPaneItems(ctx, pane, w, 30).find((i) => i.id === "scroll-plugins").items;
    checkPluginCards(scrollItems, w, rows.length);

    for (const starredId of ["pick-old", "pick-new"]) {
      const box = scrollItems.find((i) => i.id === `plg-card-${starredId}`);
      const lbl = scrollItems.find((i) => i.id === `plg-lbl-${starredId}`);
      const star = scrollItems.find((i) => i.id === `plg-rec-${starredId}`);
      assert.ok(star, `missing star for ${starredId} at width=${w}`);
      assert.equal(star.text, "★");
      assert.equal(star.color, PALETTE.amber);
      assert.equal(star.y, lbl.y, "star must share the title line");
      assert.equal(star.x, box.x + box.width - 3, "star must sit at right edge of card inner width");
    }
    // Non-recommended (including preinstalled-only) have NO star badge
    assert.equal(scrollItems.find((i) => i.id === "plg-rec-newest"), undefined);
    assert.equal(scrollItems.find((i) => i.id === "plg-rec-pre-only"), undefined);
  }

  // Admin menu items vs non-admin card
  const pane = {};
  const scroll = buildPluginsPaneItems(ctx, pane, 100, 30).find((i) => i.id === "scroll-plugins").items;
  assert.equal(findCardAction(scroll, "tag-rec", "pick-new")?.text, "★ рекомендуемый");
  assert.equal(findCardAction(scroll, "tag-pre", "pick-new")?.text, "● предустановленный");
  assert.equal(findCardAction(scroll, "tag-rec", "newest")?.text, "☆ рекомендуемый");
  assert.equal(findCardAction(scroll, "tag-pre", "newest")?.text, "○ предустановленный");
  assert.equal(findCardAction(scroll, "rollout", "newest")?.text, "установить всем");
  // Non-admin row ("pre-only" has canManageTags: false) has no admin actions
  assert.equal(findCardAction(scroll, "tag-rec", "pre-only"), null);
  assert.equal(findCardAction(scroll, "tag-pre", "pre-only"), null);
  assert.equal(findCardAction(scroll, "rollout", "pre-only"), null);

  findCardAction(scroll, "tag-rec", "newest").onActivate();
  findCardAction(scroll, "tag-pre", "pick-new").onActivate();
  assert.deepEqual(toggled, [["newest", "recommended"], ["pick-new", "preinstalled"]]);

  // Rollout asks for inline confirmation before calling rolloutPluginToAll
  findCardAction(scroll, "rollout", "newest").onActivate();
  assert.deepEqual(rolledOut, []);
  const confirmScroll = buildPluginsPaneItems(ctx, pane, 100, 30).find((i) => i.id === "scroll-plugins").items;
  assert.ok(confirmScroll.some((i) => i.id === "plg-prompt-0-newest" && i.text.includes("всем")));
  confirmScroll.find((i) => i.id === "plg-confirm-newest").onActivate();
  assert.deepEqual(rolledOut, ["newest"]);
});

test("preinstalled plugins auto-enable silently only on fresh client start and on admin rollout", async () => {
  const prevStorage = globalThis.localStorage;
  const makeMemoryStorage = () => {
    const map = new Map();
    return {
      map,
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    };
  };

  try {
    const executed = [];
    globalThis.__preinstallLog = (tag) => executed.push(tag);

    let catalog = [
      {
        id: "pre-web",
        name: "старт веб",
        sha256: "a1".repeat(32),
        updatedAt: 1000,
        tags: ["preinstalled"],
        rolloutAt: 0,
        canManageTags: true,
      },
      {
        id: "pre-win-only",
        name: "только вин",
        sha256: "b1".repeat(32),
        updatedAt: 1000,
        tags: ["preinstalled"],
        rolloutAt: 0,
        canManageTags: true,
      },
      {
        id: "normal-mod",
        name: "обычный",
        sha256: "c1".repeat(32),
        updatedAt: 1000,
        tags: [],
        rolloutAt: 0,
        canManageTags: true,
      },
    ];
    const bundles = {
      "pre-web": {
        id: "pre-web",
        name: "старт веб",
        sha256: "a1".repeat(32),
        updatedAt: 1000,
        code: "export default () => { globalThis.__preinstallLog('pre-web'); };",
      },
      "pre-win-only": {
        id: "pre-win-only",
        name: "только вин",
        sha256: "b1".repeat(32),
        updatedAt: 1000,
        code: "// @amadeus platforms windows\nexport default () => { globalThis.__preinstallLog('pre-win-only'); };",
      },
      "normal-mod": {
        id: "normal-mod",
        name: "обычный",
        sha256: "c1".repeat(32),
        updatedAt: 1000,
        code: "export default () => { globalThis.__preinstallLog('normal-mod'); };",
      },
    };

    let modalCalls = 0;
    const makeRt = () =>
      createPluginRuntime({
        getOwner: () => ADMIN_OWNER,
        getClientEnv: () => ({ platform: "web", desktopVersion: "" }),
        requestPluginInstall: async () => {
          modalCalls++;
          return false;
        },
        api: async (url) => {
          if (url === "/app/api/plugins") return { ok: true, isAdmin: true, plugins: catalog, drafts: [] };
          const m = /\/app\/api\/plugins\/bundle\?id=([^&]+)/.exec(url);
          if (m) return { ok: true, plugin: bundles[decodeURIComponent(m[1])] };
          throw new Error("unexpected url: " + url);
        },
        draw: () => {},
        showNotice: () => {},
        getHostContext: () => ({}),
      });

    // 1. Fresh client: installs compatible preinstalled ("pre-web"), skips incompatible ("pre-win-only") and non-preinstalled ("normal-mod"), without modal!
    const freshStorage = makeMemoryStorage();
    globalThis.localStorage = freshStorage;
    const rtFresh = makeRt();
    rtFresh.bootFromLocalDevice();
    await rtFresh.refreshCatalog();

    assert.equal(modalCalls, 0, "preinstalled auto-install must not open permission modal");
    assert.deepEqual(executed, ["pre-web"]);
    assert.equal(rtFresh.getUnifiedList().find((r) => r.id === "pre-web")?.enabled, true);
    assert.equal(rtFresh.getUnifiedList().find((r) => r.id === "pre-win-only")?.saved, undefined);
    assert.equal(rtFresh.getUnifiedList().find((r) => r.id === "normal-mod")?.saved, undefined);

    // User disables pre-web -> subsequent catalog refresh must NOT re-enable it
    await rtFresh.setEnabled("pre-web", false);
    assert.equal(rtFresh.getUnifiedList().find((r) => r.id === "pre-web")?.enabled, false);
    await rtFresh.refreshCatalog();
    assert.equal(rtFresh.getUnifiedList().find((r) => r.id === "pre-web")?.enabled, false);
    rtFresh.stopAll();

    // 2. Existing client (already initialized local index): does NOT retroactively install preinstalled without rollout
    executed.length = 0;
    const existingStorage = makeMemoryStorage();
    existingStorage.setItem("amadeus.devicePlugins.v2", "[]");
    globalThis.localStorage = existingStorage;
    const rtExisting = makeRt();
    rtExisting.bootFromLocalDevice();
    await rtExisting.refreshCatalog();
    assert.deepEqual(executed, []);
    assert.equal(rtExisting.getUnifiedList().find((r) => r.id === "pre-web")?.saved, undefined);

    // 3. Admin triggers "установить всем" (rolloutAt > 0) -> existing client installs & enables it once!
    catalog = catalog.map((p) => (p.id === "normal-mod" ? { ...p, rolloutAt: 5000 } : p));
    await rtExisting.handleSseEvent({ action: "catalog_changed" }, "cli-1");
    assert.deepEqual(executed, ["normal-mod"]);
    assert.equal(rtExisting.getUnifiedList().find((r) => r.id === "normal-mod")?.enabled, true);

    // User removes normal-mod -> reloading catalog with same rolloutAt=5000 does NOT reinstall it
    await rtExisting.removeLocal("normal-mod", { notify: false });
    await rtExisting.refreshCatalog();
    assert.equal(rtExisting.getUnifiedList().find((r) => r.id === "normal-mod")?.saved, undefined);

    // Admin triggers rollout AGAIN (rolloutAt=6000) -> installs again!
    catalog = catalog.map((p) => (p.id === "normal-mod" ? { ...p, rolloutAt: 6000 } : p));
    await rtExisting.refreshCatalog();
    assert.deepEqual(executed, ["normal-mod", "normal-mod"]);
    assert.equal(rtExisting.getUnifiedList().find((r) => r.id === "normal-mod")?.enabled, true);
    rtExisting.stopAll();
  } finally {
    delete globalThis.__preinstallLog;
    globalThis.localStorage = prevStorage;
  }
});

test("local draft of an already published plugin exposes 'обновить в общем списке' for author/admin and preserves metadata", async (t) => {
  const dir = makeTempDir();
  const api = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    openclawDir: dir,
    dbPath: path.join(dir, "test.db"),
    internalKey: INTERNAL_KEY,
    enableTelegramPoller: false,
  });
  await new Promise((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  const port = api.server.address().port;
  const savedStorage = globalThis.localStorage;
  const files = new Map();
  globalThis.localStorage = {
    getItem: (key) => files.get(key) ?? null,
    setItem: (key, v) => files.set(key, v),
    removeItem: (key) => files.delete(key),
  };
  t.after(async () => {
    if (savedStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = savedStorage;
    api.shutdown();
    await new Promise((resolve) => api.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. FRIEND_A publishes v1 with a cover icon and admin tags it as recommended.
  const SAMPLE_ICON_WEBP =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const codeV1 = "export default () => { /* v1 */ };";
  const codeV2 = "export default () => { /* v2 updated lock */ };";
  const pubV1 = await apiCall(port, "POST", "/app/api/plugins/publish", {
    owner: FRIEND_A,
    body: {
      owner: FRIEND_A,
      id: "pod-upd",
      name: "тест апдейт",
      description: "описание версии один",
      icon: SAMPLE_ICON_WEBP,
      code: codeV1,
      agentsMd: SAMPLE_AGENTS_MD,
    },
  });
  assert.equal(pubV1.status, 200);
  await apiCall(port, "POST", "/app/api/plugins/tags", {
    owner: ADMIN_OWNER,
    body: { owner: ADMIN_OWNER, id: "pod-upd", tags: ["recommended"] },
  });

  // 2. Non-author FRIEND_B tries to update -> 403.
  const catListA = (await apiCall(port, "GET", "/app/api/plugins", { owner: FRIEND_A })).data.plugins;
  const v1Version = catListA[0].version;
  const forbidden = await apiCall(port, "POST", "/app/api/plugins/publish", {
    owner: FRIEND_B,
    body: {
      owner: FRIEND_B,
      id: "pod-upd",
      name: "тест апдейт",
      code: codeV2,
      agentsMd: SAMPLE_AGENTS_MD,
      update: true,
      expectedVersion: v1Version,
    },
  });
  assert.equal(forbidden.status, 403);

  // 3. Stale expectedVersion -> 409.
  const stale = await apiCall(port, "POST", "/app/api/plugins/publish", {
    owner: ADMIN_OWNER,
    body: {
      owner: ADMIN_OWNER,
      id: "pod-upd",
      name: "тест апдейт",
      code: codeV2,
      agentsMd: SAMPLE_AGENTS_MD,
      update: true,
      expectedVersion: "0:stale",
    },
  });
  assert.equal(stale.status, 409);

  // 4. Admin installs local draft v2 (without icon) -> UI shows 'обновить в общем списке' and 'черновик' status.
  const runtime = createPluginRuntime({
    draw() {},
    getOwner: () => ADMIN_OWNER,
    async api(url, opts = {}) {
      const { data, status } = await apiCall(port, opts.method || "GET", url, {
        owner: ADMIN_OWNER,
        body: opts.body && JSON.parse(opts.body),
      });
      if (status !== 200) throw new Error(data.error);
      return data;
    },
  });
  const shaV2 = crypto.createHash("sha256").update(codeV2).digest("hex");
  await runtime.applyBundleLocally(
    {
      id: "pod-upd",
      name: "тест апдейт",
      description: "описание версии один",
      code: codeV2,
      agentsMd: SAMPLE_AGENTS_MD,
      sha256: shaV2,
      localDraft: true,
    },
    { enabled: false }
  );
  await runtime.refreshCatalog();

  const pane = {};
  const render = () =>
    buildPluginsPaneItems({ pluginRuntime: runtime, draw() {} }, pane, 56, 30).find(
      (i) => i.id === "scroll-plugins"
    ).items;
  const rowBefore = runtime.getUnifiedList().find((r) => r.id === "pod-upd");
  assert.equal(rowBefore.canPublishUpdate, true);
  const pubBtn = findCardAction(render(), "pub", "pod-upd");
  assert.equal(pubBtn?.text, "обновить в общем списке");
  assert.ok(render().some((i) => i.id === "plg-status-pod-upd" && String(i.text).includes("черновик")));

  // 5. Confirm publishing update -> catalog updates, preserves original author, icon and tags!
  const origPub = runtime.publishLocal;
  let task;
  runtime.publishLocal = (r) => (task = origPub(r));
  pubBtn.onActivate();
  const confirmBtn = findCardAction(render(), "confirm", "pod-upd");
  assert.equal(confirmBtn?.text, "[обновить]");
  confirmBtn.onActivate();
  assert.equal(await task, true);

  const afterList = (await apiCall(port, "GET", "/app/api/plugins", { owner: ADMIN_OWNER })).data.plugins;
  assert.equal(afterList.length, 1);
  assert.equal(afterList[0].sha256, shaV2);
  assert.equal(afterList[0].authorOwner, FRIEND_A);
  assert.deepEqual(afterList[0].tags, ["recommended"]);
  assert.equal(afterList[0].icon, SAMPLE_ICON_WEBP);
  assert.equal(runtime.getUnifiedList().find((r) => r.id === "pod-upd")?.canPublishUpdate, false);
  assert.ok(!findCardAction(render(), "pub", "pod-upd"));
});





