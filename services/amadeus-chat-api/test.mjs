import "./test-nodes.mjs";
import "./test-workspaces.mjs";
import "./test-node-updates.mjs";
import "./test-claude-engine.mjs";
import "./test-enrollment.mjs";
import "./test-web-artifacts.mjs";
import "./test-chat-snapshots.mjs";
import "./test-console.mjs";
import "./test-mcp.mjs";
import "./test-media.mjs";
import "./test-pc-approval.mjs";
import "./test-pc-concurrency.mjs";
import "./test-pane-sheet.mjs";
import "./test-storage-pane.mjs";
import "./test-owner-files.mjs";
import "./test-user-limits.mjs";
import "./test-subagents.mjs";
import "./test-plugins.mjs";
import "./test-sidebar-plugins.mjs";
import "./test-settings-modal.mjs";
import "./test-markdown-blocks.mjs";
import "./test-latex.mjs";
import "./test-clients.mjs";
import "./test-clients-modal.mjs";
import "./test-plugin-manifest.mjs";
import "./test-plugin-db.mjs";
import "./test-plugin-media.mjs";
import "./test-plugin-account.mjs";
import "./test-plugin-llm.mjs";
import "./test-plugin-webview.mjs";
import "./test-plugin-mcp.mjs";
import "./test-mcp-access.mjs";
import "./test-mcp-token-isolation.mjs";
import "./test-wait-for-chat.mjs";
import "./test-safe-restart.mjs";
import "./test-prompt-templates.mjs";
import "./test-draw-performance.mjs";
import "./test-question-answers.mjs";
import "./test-message-bubble-width.mjs";
import "./test-scroll-jump.mjs";
import "./test-sidebar-drag.mjs";
import "./test-project-menu.mjs";
import "./test-links-tray.mjs";
import "./test-media-viewer.mjs";
import "./test-composer-lines.mjs";
import "./test-composer-tokens.mjs";
import "./test-notices-modal.mjs";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openWebLink } from "./public/modules/web-links.js";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { createAgyEngine, parseAgyModelsOutput, parseAgyUsageOutput } from "./agy-engine.mjs";
import { buildCodexThreadConfig, createCodexEngine, normalizeEffort } from "./codex-engine.mjs";
import { VALID_THINKING } from "./create-dialog.mjs";
import { buildThinkPickerPayload } from "./telegram-poller.mjs";
import { createAmadeusDb } from "./db.mjs";
import { createPcApprovals } from "./pc-approvals.mjs";
import { findOnlinePc } from "./pc-workspace-proxy.mjs";
import {
  connectionTokens,
  findWorkspaceDevice,
  formatComposerWorkspace,
  formatWorkspaceBadge,
  formatWorkspaceDetails,
  formatWorkspaceSummary,
  numberDevices,
  pcDisplayName,
  sameWorkspace,
  toggleWorkspaceItem,
  upsertWorkspaceItem,
  workspaceSidebarTag,
} from "./public/modules/workspace.js";
import { PaneLayout } from "./public/modules/pane-layout.js";
import { layoutSidebarNavigation } from "./public/modules/sidebar-navigation.js";
import { groupBranches } from "./public/modules/session-branches.js";
import { paneDropGeometry } from "./public/modules/pane-drag.js";
import { PaneHistory } from "./public/modules/pane-history.js";
import { textWidth } from "./public/framemono/grid.js";
import {
  formatElapsedCompact,
  formatHeaderContext,
  formatNotificationTitle,
  headerContextColor,
  resolveSidebarMetaColumns,
  sessionIndicator,
  sidebarSessionPage,
  sortSidebarSessions,
} from "./public/modules/formatters.js";
import { PALETTE } from "./public/modules/constants.js";
import { createEventBus } from "./event-bus.mjs";
import { runLegacyArchive } from "./legacy-archive.mjs";
import { agentPath, buildSandboxSpawn, formatPromptText, hostFilePath, resolveExecutionWorkspace } from "./sandbox.mjs";
import { createChatApiServer } from "./server.mjs";
import { createTurnFeedback, emojiForTool } from "./telegram-feedback.mjs";

const INTERNAL_KEY = "k".repeat(48);
const ADMIN_OWNER = "332387588";
const USER_OWNER = "187882872";

test("formatElapsedCompact keeps a fixed 5-char width with seconds up to 59m59", () => {
  const base = 1_700_000_000_000;
  const cases = [
    [0, "0м00с"],
    [5, "0м05с"],
    [59, "0м59с"],
    [60, "1м00с"],
    [599, "9м59с"],
    [600, "10м00"],
    [12 * 60 + 34, "12м34"],
    [59 * 60 + 59, "59м59"],
    [60 * 60, "1ч00м"],
    [9 * 3600 + 59 * 60 + 59, "9ч59м"],
    [10 * 3600, "10ч00"],
    [99 * 3600 + 59 * 60, "99ч59"],
    [100 * 3600, "4д04ч"],
    [10 * 86400 + 2 * 3600, "10д02"],
  ];
  assert.equal(formatElapsedCompact(0, base), "");
  for (const [sec, expected] of cases) {
    const actual = formatElapsedCompact(base, base + sec * 1000);
    assert.equal(actual, expected);
    assert.equal(actual.length, 5);
  }
});

test("model menus mark the resolved selection and preserve explicit choices", async () => {
  const { modelPicker, preferredModelId } = await import("./public/modules/model-selection.js");
  const { sessionModelId } = await import("./public/modules/formatters.js");
  const models = [
    { id: "openai/other", isDefault: true, thinkingOptions: ["high"] },
    { id: "agy/other" },
    { id: "openai/gpt-6.3-astra", thinkingOptions: ["low", "medium"] },
    { id: "agy/gemini-4-neon", thinkingOptions: ["low", "medium"] },
  ];
  for (const [engine, index] of [["codex", 2], ["agy", 3]]) {
    const form = {};
    const picker = () => modelPicker(models, engine, form, () => {});
    const menu = picker();
    assert.equal(menu.effectiveModel, models[index].id);
    assert.equal(sessionModelId({ source: engine }, { models }), menu.effectiveModel);
    assert.equal(menu.curThink, "medium");
    assert.deepEqual(menu.modelOptions.map(m => m.text), ["  other", "● " + menu.modelName]);
    assert.deepEqual(menu.thinkOptions.map(m => m.text), ["  low", "● medium"]);
    menu.thinkOptions[0].onActivate();
    assert.equal(picker().curThink, "low");
    picker().modelOptions[0].onActivate();
    assert.equal(picker().effectiveModel, models[index - 2].id);
    if (engine === "codex") assert.equal(picker().curThink, "high");
    assert.equal(preferredModelId(engine, [models[index - 2]]), models[index - 2].id);
    assert.equal(preferredModelId(engine, []), models[index].id);
  }
});

test("composer menus open up, fit narrow frames and target the original session", async () => {
  const { paneComposer, composerMenus } = await import("./public/modules/composer-header.js");
  const models = [
    { id: "openai/gpt-6.3-astra", thinkingOptions: ["low", "persistent"] },
    { id: "openai/other", thinkingOptions: ["high"] },
    { id: "agy/gemini-4-neon", thinkingOptions: ["low", "high"] },
  ];
  const pane = { rightView: "chat", activeKey: "first", models, thinking: "persistent" };
  const session = { key: "first", model: models[0].id };
  const header = paneComposer(pane, session, false, false, false, models[0].thinkingOptions);
  const calls = [];
  const menus = width => composerMenus(header, session, models, { width, x: 4, y: 9 }, (...args) => calls.push(args));
  const { FrameMono } = await import("./public/framemono/index.js");
  assert.equal(FrameMono.prototype.displayText.call({ pressed: null, menuId: null, menuInfo: null }, { id: "m", type: "menu", text: "[high]" }), "(high)");
  assert.equal(FrameMono.prototype.actionOffset({ type: "menu" }), 0);
  for (let width = 18; width <= 80; width++) {
    const items = menus(width);
    const [model, space, effort, , badge] = items;
    assert.equal(items.length, 5);
    assert.equal(space.text, " ");
    assert.equal(badge.type, "button");
    if (width < 26) assert.equal(badge.text, "[среда]");
    assert.ok(model.openUp && model.compact && effort.openUp && effort.compact);
    assert.equal(model.width, textWidth(model.text));
    assert.equal(effort.width, textWidth(effort.text));
    for (const [i, item] of items.entries()) {
      if (i) assert.equal(items[i - 1].x + items[i - 1].width, item.x);
      assert.ok(item.x + item.width <= 4 + width - (width < 26 ? 1 : 2));
    }
  }
  const [model, , effort] = menus(80);
  assert.deepEqual(model.options.map(o => o.text), ["● gpt-6.3-astra", "  other"]);
  assert.deepEqual(effort.options.map(o => o.text), ["  low", "● persistent"]);
  pane.activeKey = "second";
  model.options[1].onActivate();
  effort.options[0].onActivate();
  assert.deepEqual(calls, [[{ model: "openai/other", thinkingLevel: "high" }, "first"], [{ thinkingLevel: "low" }, "first"]]);
  const agy = { engine: "agy", key: "second", model: models[2].id };
  pane.thinking = "high";
  const next = paneComposer(pane, agy, false, false, false, models[2].thinkingOptions);
  agy.workspace = { mode: "pc", bindingId: "pc2", name: "Kurisu" };
  const devices = [{ bindingId: "pc2", number: 2, label: "DESKTOP-U98VK0F" }];
  let opened;
  const layout = width => composerMenus(next, agy, models, { width, x: 0 }, null, devices, s => { opened = s; });
  const [gemini, , high, dot, workspace] = layout(80);
  assert.deepEqual(gemini.options.map(o => o.text), ["● gemini-4-neon"]);
  assert.equal(high.text, "[high]");
  assert.equal(dot.text, " · ");
  assert.equal(workspace.text, "[среда:пк2·DESKTOP…\\Kurisu]");
  assert.equal(layout(55)[4].text, "[пк2·DESKTOP…\\Kurisu]");
  assert.equal(layout(45)[4].text, "[среда]");
  layout(45)[4].onActivate();
  assert.equal(opened, agy);
});

test("static headers and plugin hints follow the active pane", async () => {
  const { paneComposer, applyPluginComposer } = await import("./public/modules/composer-header.js");
  const pane = { rightView: "chat", activeKey: "self" };
  assert.equal(paneComposer(pane, {}, true).title, "самочат");
  assert.equal(paneComposer(pane, {}, false, true).title, "архив");
  assert.equal(paneComposer({ rightView: "console" }).title, "консоль");
  const browser = paneComposer({ rightView: "plugin:browser", pluginTitle: "браузер" });
  assert.equal(browser.title, "браузер");
  const box = { id: "box-composer", width: 32 };
  const input = { id: "composer", disabled: true };
  const items = [box, input, { type: "pane", active: false, composer: { ...browser, title: "другое" } },
    { type: "pane", active: true, composer: { ...browser, title: "(браузер)", placeholder: "адрес вверху" } }];
  applyPluginComposer(items);
  assert.equal(box.title, "браузер");
  assert.equal(input.placeholder, "адрес вверху");
  assert.equal(input.disabled, true);
});

test("codex gpt-6.3-astra defaults and persistent reasoning effort", async () => {
  assert.equal(normalizeEffort("persistent"), "persistent");
  assert.equal(normalizeEffort("ultra"), "ultra");
  assert.equal(normalizeEffort("unknown"), "medium");
  assert.equal(VALID_THINKING.has("persistent"), true);

  const engine = createCodexEngine({ codexBin: "/nonexistent/codex-bin-for-test" });
  const fallback = await engine.listModels();
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].id, "openai/gpt-6.3-astra");
  assert.equal(fallback[0].isDefault, true);
  assert.ok(fallback[0].thinkingOptions.includes("persistent"));
  assert.ok(fallback[0].inputModalities.includes("audio"));

  const picker = buildThinkPickerPayload({
    engine: "codex",
    thinkingLevel: "persistent",
    thinkingOptions: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  });
  const flatBtns = picker.buttons.flat();
  assert.ok(flatBtns.some((b) => b.callback_data === "amadeus:think:persistent" && b.text.includes("●")));
});

function makeTempDir(prefix = "amadeus-v3-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeOpenClawConfig() {
  return {
    agents: {
      defaults: {
        model: { primary: "openai/gpt-6.2-astra" },
        thinkingDefault: "medium",
      },
    },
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
      allowFrom: { telegram: [ADMIN_OWNER, USER_OWNER] },
    },
    channels: {
      telegram: {
        allowFrom: [ADMIN_OWNER, USER_OWNER],
        accounts: {
          default: {
            botToken: "123456:TEST_BOT_TOKEN",
            allowFrom: [ADMIN_OWNER, USER_OWNER],
          },
        },
      },
    },
  };
}

test("a branch follows its highest priority chat and survives parent deletion", () => {
  const db = createAmadeusDb({ dbPath: ":memory:" });
  const root = db.createSession(ADMIN_OWNER);
  const child = db.createSession(ADMIN_OWNER);
  const other = db.createSession(ADMIN_OWNER);
  db.setSessionParent(ADMIN_OWNER, child.key, root.key);
  const ordered = [{ ...child, parentKey: root.key }, other, root];
  const groups = [...groupBranches(ordered).values()];
  assert.deepEqual(groups.map(g => g.root.key), [root.key, other.key]);
  assert.deepEqual(groups[0].children, [ordered[0]]);
  db.deleteSession(root.key, ADMIN_OWNER);
  assert.equal(db.sessionParents(ADMIN_OWNER).size, 0);
  assert.ok(db.getSession(child.key, ADMIN_OWNER));
  assert.equal(groupBranches(ordered.slice(0, 2)).size, 2);
  db.close();
});

async function apiCall(port, method, urlPath, { owner = ADMIN_OWNER, body = undefined, internalOnly = false } = {}) {
  const headers = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    ...(internalOnly ? {} : { "x-amadeus-owner": owner }),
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

test("sidebar navigation scrolls independently after seven rows, including plugin buttons", () => {
  for (const count of [4, 7, 8, 15]) {
    const box = { id: "box-sidebar", x: 0, y: 1, width: 34, height: 30, dividers: [2, 4, 28 - count] };
    const sessions = { id: "scroll-sessions", x: 1, y: 6, width: 33, height: 23 - count,
      sessionRows: 12, contentRows: 12, items: [] };
    const header = { type: "button", x: 2, y: 4, buttonSurface: "sidebar" };
    // Several plugins may choose the same row relative to the last built-in button.
    const buttons = Array.from({ length: count }, (_, i) => ({
      id: "nav-" + i, type: "button", x: 2, y: 30 - count + Math.min(i, 5),
      buttonSurface: "sidebar", onActivate: () => i, onSecondaryActivate: () => i,
    }));
    const items = [box, header, ...buttons, sessions];
    layoutSidebarNavigation(items);
    const nav = items.find(item => item.id === "scroll-sidebar-nav");
    assert.deepEqual(items, [box, header, sessions, nav]);
    assert.equal(nav.height, Math.min(7, count));
    assert.equal(nav.contentRows, count);
    assert.equal(nav.y + nav.height, 30);
    assert.equal(nav.y, sessions.y + sessions.height + 1);
    assert.deepEqual(box.dividers, [2, 4, nav.y - 2]);
    assert.equal(nav.x + nav.width, box.width);
    nav.items.forEach((item, i) => {
      assert.equal(item.y, i);
      assert.equal(item.x + nav.x, 2);
      assert.equal(item.onActivate(), i);
      assert.equal(item.onSecondaryActivate(), i);
    });
  }
});

test("short sidebar separates navigation appended to the dialog list", () => {
  const box = { id: "box-sidebar", x: 0, y: 1, width: 34, height: 10, dividers: [2, 4] };
  const dialog = { type: "button", x: 1, y: 0, buttonSurface: "sidebar" };
  const buttons = Array.from({ length: 9 }, (_, i) => ({
    type: "button", x: 1, y: i + 1, buttonSurface: "sidebar",
  }));
  const sessions = { id: "scroll-sessions", x: 1, y: 6, width: 33, height: 4,
    sessionRows: 1, contentRows: 10, items: [dialog, ...buttons] };
  const items = [box, sessions];
  layoutSidebarNavigation(items);
  assert.deepEqual(sessions.items, [dialog]);
  assert.equal(sessions.contentRows, 1);
  assert.equal(sessions.height, 1);
  assert.deepEqual(box.dividers, [2, 4, 6]);
  assert.equal(items[2].height, 2);
  assert.equal(items[2].contentRows, 9);
});

test("sidebar navigation normalizes active plugin buttons to H3 style without dots or bg", () => {
  const palette = { background: "#130e20", foreground: "#eee2ee", light: "#ffb4d1", activeBg: "#271a40" };
  const box = { id: "box-sidebar", x: 0, y: 1, width: 34, height: 24, dividers: [2, 4, 18] };
  const sessions = { id: "scroll-sessions", x: 1, y: 6, width: 33, height: 12,
    sessionRows: 5, contentRows: 5, items: [] };
  const buttons = [
    { id: "btn-console", type: "button", x: 2, y: 19, text: " консоль", color: palette.foreground, bold: true, hoverColor: palette.foreground, buttonSurface: "sidebar" },
    { id: "btn-plugin-dot-bg", type: "button", x: 2, y: 20, text: "[● браузер]", bg: palette.activeBg, buttonSurface: "sidebar" },
    { id: "btn-plugin-bullet", type: "button", x: 2, y: 21, text: "(• отладка)", buttonSurface: "sidebar" },
    { id: "btn-plugin-bg-only", type: "button", x: 2, y: 22, text: "[инструмент]", bg: palette.activeBg, buttonSurface: "sidebar" },
    { id: "btn-plugin-inactive", type: "button", x: 2, y: 23, text: "[браузер]", buttonSurface: "sidebar" },
  ];
  const items = [box, ...buttons, sessions];
  layoutSidebarNavigation(items, palette);
  const nav = items.find(item => item.id === "scroll-sidebar-nav");
  assert.equal(nav.items.length, 5);
  assert.equal(nav.items[0].text, " консоль");
  assert.equal(nav.items[0].color, palette.foreground);
  assert.equal(nav.items[0].bold, true);
  assert.equal(nav.items[0].hoverColor, palette.foreground);
  assert.equal(nav.items[0].bg, undefined);
  for (const [idx, expected] of [[1, " браузер"], [2, " отладка"], [3, " инструмент"]]) {
    assert.equal(nav.items[idx].text, expected);
    assert.equal(nav.items[idx].bg, undefined);
    assert.equal(nav.items[idx].color, palette.foreground);
    assert.equal(nav.items[idx].bold, true);
    assert.equal(nav.items[idx].hoverColor, palette.foreground);
  }
  assert.equal(nav.items[4].text, "[браузер]");
  assert.equal(nav.items[4].bg, undefined);
  assert.equal(nav.items[4].bold, undefined);
  assert.equal(nav.items[4].color, undefined);
});

test("sidebar clears stale dialog highlight when a bottom navigation view is active", () => {
  const palette = { background: "#130e20", foreground: "#eee2ee", muted: "#9b83ad", dim: "#6e5882", activeBg: "#271a40" };
  const box = { id: "box-sidebar", x: 0, y: 1, width: 34, height: 20, dividers: [2, 4, 15] };
  const dot = { id: "sdot-d1", type: "rich", x: 1, y: 0, width: 2, runs: [{ text: "○ ", color: palette.foreground }] };
  const dialog = { id: "sess-d1", type: "button", x: 3, y: 0, text: "старый диалог", color: palette.foreground, bold: true };
  const sessions = { id: "scroll-sessions", x: 1, y: 6, width: 33, height: 9, sessionRows: 1, contentRows: 1, items: [dot, dialog] };
  const browserBtn = { id: "btn-browser", type: "button", x: 2, y: 16, text: " браузер", color: palette.foreground, bold: true, buttonSurface: "sidebar" };
  layoutSidebarNavigation([box, browserBtn, sessions], palette);
  assert.equal(dialog.bold, false);
  assert.equal(dialog.color, palette.muted);
  assert.equal(dot.runs[0].color, palette.dim);
});

test("sidebar shows six more chats once, then ten per click until the last page", () => {
  assert.deepEqual(sidebarSessionPage(6), { visible: 6, nextLimit: null });
  assert.deepEqual(sidebarSessionPage(7), { visible: 6, nextLimit: 12 });
  assert.deepEqual(sidebarSessionPage(12, 12), { visible: 12, nextLimit: null });
  let limit;
  const counts = [];
  do {
    const page = sidebarSessionPage(35, limit);
    counts.push(page.visible);
    limit = page.nextLimit;
  } while (limit !== null && counts.length < 6);
  assert.deepEqual(counts, [6, 12, 22, 32, 35]);
  assert.equal(limit, null);
});

test("sidebar prioritizes running chats before truncation and preserves pins and recency", () => {
  const sessions = Array.from({ length: 9 }, (_, key) => ({ key, pinned: key < 2 }));
  const active = new Set([1, 3, 8]);
  const order = () => sortSidebarSessions([...sessions], s => active.has(s.key)).map(s => s.key);
  assert.deepEqual(order(), [1, 0, 3, 8, 2, 4, 5, 6, 7]);
  active.delete(3);
  assert.deepEqual(order().slice(0, 6), [1, 0, 8, 2, 3, 4]);
  active.clear();
  assert.deepEqual(order(), sessions.map(s => s.key));
});

test("pane navigation skips empty starts and duplicates, preserves forward visits and isolates windows", () => {
  const history = new PaneHistory();
  const other = new PaneHistory();
  const chat = { view: 'chat', key: 'a' };
  history.visit('chat');
  history.visit('chat', 'a');
  history.visit('chat', 'a');
  assert.deepEqual(history.current, chat);
  assert.equal(history.move('back'), null);
  assert.equal(history.move('forward'), null);

  history.visit('artifacts');
  history.visit('storage');
  assert.equal(history.move('back').view, 'artifacts');
  history.visit('artifacts'); // The view opener runs for history navigation too.
  assert.deepEqual(history.move('back'), chat);
  assert.equal(history.move('back'), null);
  assert.equal(history.move('forward').view, 'artifacts');
  assert.equal(history.move('forward').view, 'storage');
  assert.equal(history.move('forward'), null);
  history.move('back');
  history.visit('chat', 'b');
  assert.equal(history.move('forward'), null);
  assert.equal(history.move('back').view, 'artifacts');
  assert.deepEqual(history.move('back'), chat);
  other.visit('chat', 'b');
  assert.equal(other.move('back'), null);
  assert.equal(other.move('forward'), null);
});

test("deleted conversations leave neither stale destinations nor duplicate arrows", () => {
  const history = new PaneHistory();
  history.visit('chat', 'a');
  history.visit('chat', 'deleted');
  history.visit('chat', 'a');
  history.move('back');
  history.forgetChat('deleted');
  assert.equal(history.move('back').key, 'a');
  assert.equal(history.move('forward'), null);
  history.visit('chat', 'deleted');
  history.forgetChat('deleted');
  history.visit('chat', 'a');
  assert.equal(history.move('back'), null);
  history.visit('storage');
  history.visit('chat', 'a');
  history.forgetChat('a');
  assert.equal(history.move('back').view, 'storage');
  assert.equal(history.move('back'), null);
});

test("divider swaps mirror panes, retain focus and keep split positions", () => {
  for (const [cells, axis, expected] of [
    [[1, 2, 1, 2], "x", [2, 1, 2, 1]],
    [[1, 1, 2, 2], "y", [2, 2, 1, 1]],
    [[1, 1, 2, 3], "x", [1, 1, 3, 2]],
    [[1, 2, 1, 3], "y", [1, 3, 1, 2]],
    [[1, 2, 3, 4], "x", [2, 1, 4, 3]],
    [[1, 2, 3, 4], "y", [3, 4, 1, 2]],
  ]) {
    const layout = new PaneLayout();
    const rect = { x: 0, y: 0, width: 121, height: 61 };
    layout.restore({ cells, active: cells[3], focusCell: 3, ratio: { x: 0.4, y: 0.6 } });
    const before = layout.serialize();
    const line = () => layout.geometry(rect, false).dividers.find(d => d.axis === axis);
    const divider = line();
    layout.swapAcrossDivider(axis);
    assert.deepEqual(layout.cells, expected);
    assert.deepEqual(line(), divider);
    assert.equal(layout.active, before.active);
    assert.equal(layout.cells[layout.focusCell], before.active);
    const restored = new PaneLayout();
    assert.ok(restored.restore(layout.serialize()));
    assert.deepEqual(restored.cells, expected);
    restored.swapAcrossDivider(axis);
    assert.deepEqual(restored.serialize(), before);
  }
});

test("pane layout preserves focus and shares both draggable dividers for every split order", () => {
  const rect = { x: 10, y: 2, width: 93, height: 53 };
  function explore(path) {
    const layout = new PaneLayout();
    for (const choice of path) layout.add(choice);
    const ids = layout.ids;
    assert.equal(ids.length, path.length + 1);
    assert.ok(ids.includes(layout.active));
    const choices = layout.choices();
    assert.equal(choices.length, [4, 6, 2, 0][ids.length - 1]);
    layout.moveDivider('x', rect.x + 35, rect);
    layout.moveDivider('y', rect.y + 22, rect);
    const { panes, dividers } = layout.geometry(rect, false);
    const vertical = dividers.find(d => d.axis === 'x');
    const horizontal = dividers.find(d => d.axis === 'y');
    assert.equal(Boolean(vertical), layout.cells[0] !== layout.cells[1] || layout.cells[2] !== layout.cells[3]);
    assert.equal(Boolean(horizontal), layout.cells[0] !== layout.cells[2] || layout.cells[1] !== layout.cells[3]);
    if (vertical) assert.equal(vertical.x, rect.x + 35);
    if (horizontal) assert.equal(horizontal.y, rect.y + 22);
    for (const pane of panes) {
      if (vertical && pane.y < vertical.y + vertical.height && vertical.y < pane.y + pane.height) {
        assert.ok(pane.x + pane.width === vertical.x || pane.x === vertical.x + 1);
      }
      if (horizontal && pane.x < horizontal.x + horizontal.width && horizontal.x < pane.x + pane.width) {
        assert.ok(pane.y + pane.height === horizontal.y || pane.y === horizontal.y + 1);
      }
    }
    if (ids.length === 4) {
      assert.equal(vertical.y, rect.y + 1);
      assert.equal(vertical.height, rect.height - 2);
      assert.equal(horizontal.x, rect.x + 1);
      assert.equal(horizontal.width, rect.width - 2);
    }
    for (const id of ids) {
      const copy = new PaneLayout();
      for (const choice of path) copy.add(choice);
      copy.active = id;
      copy.remove(id);
      assert.equal(copy.ids.length, Math.max(1, ids.length - 1));
      assert.ok(copy.ids.includes(copy.active));
      for (const remaining of copy.ids) {
        const b = copy.bounds(remaining);
        const count = copy.cells.filter(cell => cell === remaining).length;
        assert.equal((b.endX - b.x) * (b.endY - b.y), count);
      }
    }
    for (const choice of choices) explore([...path, choice]);
  }
  explore([]);
});

test("moving a pane offers only distinct reachable layouts with disjoint hit zones", () => {
  const rect = { x: 5, y: 2, width: 130, height: 60 };
  const visited = new Set();
  function check(path) {
    const layout = new PaneLayout();
    for (const split of path) layout.add(split);
    const original = [...layout.cells];
    if (visited.has(original.join(','))) return;
    visited.add(original.join(','));
    for (const source of layout.ids) {
      const moves = layout.moves(source);
      const originalGeometry = layout.geometry(rect, false);
      const { panes, zones } = paneDropGeometry(moves, originalGeometry);
      assert.deepEqual(panes.map(p => p.id), originalGeometry.panes.map(p => p.id));
      assert.equal(zones.length, moves.length);
      const results = new Set([original.join(',')]);
      for (const [i, zone] of zones.entries()) {
        const { move } = zone;
        assert.ok(zone.width > 0 && zone.height > 0);
        assert.ok(zone.x >= rect.x && zone.y >= rect.y && zone.x + zone.width <= rect.x + rect.width &&
          zone.y + zone.height <= rect.y + rect.height);
        const overlaps = b => zone.x < b.x + b.width && b.x < zone.x + zone.width &&
          zone.y < b.y + b.height && b.y < zone.y + zone.height;
        assert.ok(!zones.slice(0, i).some(overlaps));
        if (move.axis) {
          assert.ok(!panes.some(overlaps), 'extra targets must be outside every frame, including the dragged one');
        } else {
          const { id, ...frame } = panes.find(p => p.id === move.target);
          const { move: ignored, ...hit } = zone;
          assert.deepEqual(hit, frame);
        }
        assert.ok(!results.has(move.cells.join(',')));
        results.add(move.cells.join(','));
        const copy = new PaneLayout();
        for (const split of path) copy.add(split);
        copy.active = source;
        assert.ok(copy.movePane(source, move));
        assert.equal(copy.active, source);
        assert.deepEqual(copy.ids.toSorted(), layout.ids.toSorted());
        for (const id of copy.ids) {
          const b = copy.bounds(id);
          assert.equal((b.endX - b.x) * (b.endY - b.y), copy.cells.filter(n => n === id).length);
        }
      }
      assert.deepEqual(layout.cells, original);
      assert.equal(moves.filter(m => !m.axis).length, layout.ids.length - 1);
      if (layout.ids.length === 4) assert.equal(moves.length, 3);
    }
    for (const choice of layout.choices()) check([...path, choice]);
  }
  check([]);
});

test("two columns can swap or form two rows only when those rows fit", () => {
  const layout = new PaneLayout();
  layout.add({ target: 1, axis: 'x', side: 1 });
  assert.deepEqual(layout.moves(1).map(m => m.cells), [[2, 1, 2, 1], [1, 1, 2, 2], [2, 2, 1, 1]]);
  const top = layout.moves(1)[1];
  layout.fitArea(120, 40, 10);
  assert.deepEqual(layout.moves(1).map(m => m.cells), [[2, 1, 2, 1]]);
  assert.equal(layout.movePane(1, top), false);
  layout.fitArea(40, 60, 10);
  assert.deepEqual(layout.moves(1).map(m => m.cells), [[1, 1, 2, 2], [2, 2, 1, 1]]);
  assert.ok(layout.movePane(1, top));
  assert.deepEqual(layout.cells, [1, 1, 2, 2]);
});

test("sidebar reaches its minimum before hiding and restores after the second column", () => {
  const layout = new PaneLayout();
  const cell = 10;
  const sidebar = (pixels, preferred = 34) => layout.sidebarWidth(Math.floor(pixels / cell), pixels, cell, preferred);
  assert.deepEqual([900, 640, 630, 629, 630, 640, 900].map(w => sidebar(w)), [34, 22, 21, 0, 21, 22, 34]);
  const second = layout.add({ axis: 'x', side: 1, target: 1 });
  const widths = [1200, 1060, 1050, 1049, 840, 839, 420, 839, 840, 1049, 1050, 1060, 1200];
  assert.deepEqual(widths.map(w => sidebar(w)), [34, 22, 21, 0, 0, 0, 0, 0, 0, 0, 21, 22, 34]);
  for (const pixels of widths) {
    const cols = Math.floor(pixels / cell);
    layout.fitArea(cols - 1, 60, cell);
    const width = cols - 1 - sidebar(pixels);
    const { panes } = layout.geometry({ x: 0, y: 0, width, height: 60 }, false);
    assert.deepEqual(panes.map(p => p.id), pixels >= 840 ? [1, second] : [1]);
    if (panes.length === 2) assert.ok(panes.every(p => p.width >= 41));
  }
  layout.remove(second);
  assert.equal(sidebar(900, 42), 41);
  assert.equal(sidebar(630, 42), 21);
  assert.equal(sidebar(1100, 42), 42);
  assert.equal(layout.sidebarWidth(68, 619, 9, 34), 0);
  assert.equal(layout.sidebarWidth(68, 620, 9, 34), 21);
  assert.equal(layout.sidebarWidth(109, 1200, 11, 1), 21);
  assert.equal(layout.sidebarWidth(80, 1600, 20, 1), 21);
});

test("sidebar reveals cdx/agy before workspace tag while keeping title space", () => {
  const titleBudget = (innerW, meta) => innerW - 4 - (meta.rightColW ? meta.rightColW + 1 : 0);

  const narrow = resolveSidebarMetaColumns({ innerW: 19, wsTagWidth: 3, hasAnyTg: false });
  assert.deepEqual([narrow.showDate, narrow.showEngTag, narrow.showWsTag, narrow.rightColW], [false, false, false, 0]);

  const dateOnly = resolveSidebarMetaColumns({ innerW: 24, wsTagWidth: 3, hasAnyTg: false });
  assert.deepEqual([dateOnly.showDate, dateOnly.showEngTag, dateOnly.showWsTag, dateOnly.rightColW], [true, false, false, 5]);
  assert.equal(titleBudget(24, dateOnly), 14);

  const engOnly = resolveSidebarMetaColumns({ innerW: 30, wsTagWidth: 3, hasAnyTg: false });
  assert.deepEqual([engOnly.showDate, engOnly.showEngTag, engOnly.showWsTag, engOnly.rightColW], [true, true, false, 9]);
  assert.equal(titleBudget(30, engOnly), 16);

  const stillEngOnly = resolveSidebarMetaColumns({ innerW: 37, wsTagWidth: 3, hasAnyTg: false });
  assert.deepEqual([stillEngOnly.showDate, stillEngOnly.showEngTag, stillEngOnly.showWsTag, stillEngOnly.rightColW], [true, true, false, 9]);

  const both = resolveSidebarMetaColumns({ innerW: 38, wsTagWidth: 3, hasAnyTg: false });
  assert.deepEqual([both.showDate, both.showEngTag, both.showWsTag, both.rightColW], [true, true, true, 13]);
  assert.equal(titleBudget(38, both), 20);

  const engWithTg = resolveSidebarMetaColumns({ innerW: 33, wsTagWidth: 3, hasAnyTg: true });
  assert.deepEqual([engWithTg.showDate, engWithTg.showEngTag, engWithTg.showWsTag, engWithTg.rightColW], [true, true, false, 12]);
  assert.equal(titleBudget(33, engWithTg), 16);

  const bothWithTg = resolveSidebarMetaColumns({ innerW: 41, wsTagWidth: 3, hasAnyTg: true });
  assert.deepEqual([bothWithTg.showDate, bothWithTg.showEngTag, bothWithTg.showWsTag, bothWithTg.rightColW], [true, true, true, 16]);
  assert.equal(titleBudget(41, bothWithTg), 20);
});

test("sidebar reveals node tag last after date, engine, and workspace tag", () => {
  const titleBudget = (innerW, meta) => innerW - 4 - (meta.rightColW ? meta.rightColW + 1 : 0);
  const pick = (m) => [m.showDate, m.showEngTag, m.showWsTag, m.showNodeTag, m.rightColW];

  const engOnly = resolveSidebarMetaColumns({ innerW: 30, wsTagWidth: 3, nodeWidth: 3, hasAnyTg: false });
  assert.deepEqual(pick(engOnly), [true, true, false, false, 9]);
  assert.equal(titleBudget(30, engOnly), 16);

  const withWs = resolveSidebarMetaColumns({ innerW: 38, wsTagWidth: 3, nodeWidth: 3, hasAnyTg: false });
  assert.deepEqual(pick(withWs), [true, true, true, false, 13]);
  assert.equal(titleBudget(38, withWs), 20);

  const beforeNode = resolveSidebarMetaColumns({ innerW: 45, wsTagWidth: 3, nodeWidth: 3, hasAnyTg: false });
  assert.deepEqual(pick(beforeNode), [true, true, true, false, 13]);

  const withNode = resolveSidebarMetaColumns({ innerW: 46, wsTagWidth: 3, nodeWidth: 3, hasAnyTg: false });
  assert.deepEqual(pick(withNode), [true, true, true, true, 17]);
  assert.equal(titleBudget(46, withNode), 24);

  const wsWithTg = resolveSidebarMetaColumns({ innerW: 41, wsTagWidth: 3, nodeWidth: 3, hasAnyTg: true });
  assert.deepEqual(pick(wsWithTg), [true, true, true, false, 16]);
  assert.equal(titleBudget(41, wsWithTg), 20);

  const beforeNodeTg = resolveSidebarMetaColumns({ innerW: 48, wsTagWidth: 3, nodeWidth: 3, hasAnyTg: true });
  assert.deepEqual(pick(beforeNodeTg), [true, true, true, false, 16]);

  const nodeWithTg = resolveSidebarMetaColumns({ innerW: 49, wsTagWidth: 3, nodeWidth: 3, hasAnyTg: true });
  assert.deepEqual(pick(nodeWithTg), [true, true, true, true, 20]);
  assert.equal(titleBudget(49, nodeWithTg), 24);

  const noWsBeforeNode = resolveSidebarMetaColumns({ innerW: 41, wsTagWidth: 0, nodeWidth: 3, hasAnyTg: false });
  assert.deepEqual(pick(noWsBeforeNode), [true, true, false, false, 9]);

  const noWsWithNode = resolveSidebarMetaColumns({ innerW: 42, wsTagWidth: 0, nodeWidth: 3, hasAnyTg: false });
  assert.deepEqual(pick(noWsWithNode), [true, true, false, true, 13]);
  assert.equal(titleBudget(42, noWsWithNode), 24);
});

test("shrinking and expanding either axis restores the original grid, focus and divider ratios", () => {
  const layout = new PaneLayout();
  layout.add({ axis: 'x', side: 1, target: 1 });
  layout.add({ axis: 'y', side: 1, target: null });
  layout.add({ axis: 'x', side: 1, target: 3 });
  const original = [...layout.cells];
  const full = { x: 0, y: 0, width: 140, height: 70 };
  layout.fitArea(140, 70, 10);
  layout.moveDivider('x', 84, full);
  layout.moveDivider('y', 28, full);
  const geometry = layout.geometry(full, false);
  for (const active of original) {
    layout.active = active;
    for (const [width, height] of [[83, 41], [82, 41], [82, 40], [83, 40], [82, 40], [82, 41], [83, 41]]) {
      layout.fitArea(width, height, 10);
      const { panes, dividers } = layout.geometry({ ...full, width, height }, false);
      const visible = original.filter((id, i) =>
        (width >= 83 || i % 2 === original.indexOf(active) % 2) &&
        (height >= 41 || (i >> 1) === (original.indexOf(active) >> 1)));
      assert.deepEqual(panes.map(p => p.id), visible);
      assert.ok(visible.includes(layout.active));
      assert.ok(panes.every(p => p.width >= 41 && p.height >= 20));
      assert.equal(dividers.length, Number(width >= 83) + Number(height >= 41));
      assert.deepEqual(layout.cells, original);
    }
    layout.fitArea(full.width, full.height, 10);
    assert.deepEqual(layout.geometry(full, false), geometry);
  }
});

test("editing a folded layout keeps hidden neighbours and focus on a spanning pane", () => {
  const layout = new PaneLayout();
  const right = layout.add({ axis: 'x', side: 1, target: 1 });
  layout.active = right;
  layout.fitArea(82, 50, 10);
  const choices = layout.choices();
  assert.deepEqual(choices, [0, 1].map(side => ({ axis: 'y', side, target: right })));
  const lower = layout.add(choices[1]);
  layout.fitArea(83, 40, 10);
  layout.active = lower;
  layout.fitArea(83, 40, 10);
  assert.deepEqual([...new Set(layout.visibleCells)], [1, lower]);
  layout.active = 1;
  layout.fitArea(83, 40, 10);
  assert.deepEqual([...new Set(layout.visibleCells)], [1, lower]);
  layout.remove(lower);
  layout.fitArea(83, 50, 10);
  assert.deepEqual(layout.visibleCells, [1, right, 1, right]);
});

test("editing layout reserves disjoint 3-cell full-length add-pane strips", () => {
  const rect = { x: 10, y: 2, width: 100, height: 54 };
  const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width &&
    a.y < b.y + b.height && b.y < a.y + a.height;
  const visited = new Set();
  function check(path) {
    const layout = new PaneLayout();
    for (const choice of path) layout.add(choice);
    const key = layout.cells.join(',');
    if (visited.has(key)) return;
    visited.add(key);
    const { panes, controls, dividers } = layout.geometry(rect, true);
    assert.equal(controls.length, layout.choices().length);
    for (const [i, c] of controls.entries()) {
      assert.ok(c.x >= rect.x && c.y >= rect.y && c.x + c.width <= rect.x + rect.width &&
        c.y + c.height <= rect.y + rect.height);
      assert.equal(c.axis === 'x' ? c.width : c.height, 3);
      assert.ok(!controls.slice(0, i).some(other => overlaps(c, other)), 'add-pane strips must not overlap each other');
      assert.ok(!panes.some(pane => overlaps(c, pane)), 'add-pane strips must not overlap panes');
      for (const d of dividers) {
        const dRect = d.axis === 'x' ? { x: d.x, y: d.y, width: 1, height: d.height } : { x: d.x, y: d.y, width: d.width, height: 1 };
        assert.ok(!overlaps(c, dRect), 'add-pane strips must not overlap dividers');
      }
      if (c.target === null) {
        assert.equal(c.axis === 'x' ? c.height : c.width, c.axis === 'x' ? rect.height : rect.width);
      } else {
        const pane = panes.find(p => p.id === c.target);
        assert.ok(pane);
        if (c.axis === 'y') assert.equal(c.width, pane.width);
        else if (layout.ids.length > 1) assert.equal(c.height, pane.height);
        else assert.equal(c.height, rect.height);
      }
    }
    for (const choice of layout.choices()) check([...path, choice]);
  }
  check([]);

  const tight = new PaneLayout();
  const { panes, controls } = tight.geometry({ x: 0, y: 0, width: 8, height: 8 }, true);
  assert.equal(controls.length, 4);
  assert.ok(controls.every(c => (c.axis === 'x' ? c.width : c.height) === 1));
  assert.deepEqual(panes[0], { id: 1, x: 1, y: 1, width: 6, height: 6 });
});

test("header context turns amber above 180k tokens and red above 320k tokens", () => {
  assert.equal(headerContextColor(0), PALETTE.muted);
  assert.equal(headerContextColor(180_000), PALETTE.muted);
  assert.equal(headerContextColor(180_001), PALETTE.amber);
  assert.equal(headerContextColor(320_000), PALETTE.amber);
  assert.equal(headerContextColor(320_001), PALETTE.negative);

  const opts = { availWidth: 80, titleWidth: 16, measure: textWidth };
  assert.equal(formatHeaderContext({ contextUsed: 160_000, contextLimit: 200_000 }, opts)?.color, PALETTE.muted);
  assert.equal(formatHeaderContext({ contextUsed: 180_000, contextLimit: 1_000_000 }, opts)?.color, PALETTE.muted);
  assert.equal(formatHeaderContext({ contextUsed: 180_001, contextLimit: 1_000_000 }, opts)?.color, PALETTE.amber);
  assert.equal(formatHeaderContext({ contextUsed: 320_000, contextLimit: 1_000_000 }, opts)?.color, PALETTE.amber);
  assert.equal(formatHeaderContext({ contextUsed: 320_001, contextLimit: 1_000_000 }, opts)?.color, PALETTE.negative);
  assert.equal(formatHeaderContext({ contextUsed: 350_000, contextLimit: 0 }, opts)?.color, PALETTE.negative);
});

test("Google TTS reports only provider-observed quota details", async (t) => {
  const { synthesizeSpeech, getTtsQuotaNotice } = await import("./tts.mjs?quota-test");
  assert.equal(getTtsQuotaNotice(), null);
  const previousKey = process.env.AMADEUS_GOOGLE_TTS_KEY;
  process.env.AMADEUS_GOOGLE_TTS_KEY = "test-only";
  t.after(() => {
    if (previousKey === undefined) delete process.env.AMADEUS_GOOGLE_TTS_KEY;
    else process.env.AMADEUS_GOOGLE_TTS_KEY = previousKey;
  });
  const details = [
    { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [
      { quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier", quotaValue: "10" },
      { quotaId: "GenerateContentInputTokensPerModelPerMinute-FreeTier", quotaValue: "0" },
      { quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier" },
    ] },
    { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "3.5s" },
  ];
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json({ error: { details } }, { status: 429 }));
  const request = () => synthesizeSpeech("тест", new AbortController().signal);
  await assert.rejects(request, { status: 429 });
  const notice = getTtsQuotaNotice();
  assert.deepEqual(notice.limits, [
    { unit: "запросы", period: "сутки", amount: 10 },
    { unit: "токены", period: "мин", amount: 0 },
    { unit: "запросы", period: "мин", amount: null },
  ]);
  assert.equal(notice.retryAt - notice.observedAt, 3500);
  mock.mock.mockImplementation(async () => new Response("", { status: 429, headers: { "Retry-After": "5" } }));
  await assert.rejects(request, { status: 429 });
  const bare = getTtsQuotaNotice();
  assert.deepEqual(bare.limits, []);
  assert.equal(bare.retryAt - bare.observedAt, 5000);
  assert.equal(mock.mock.callCount(), 2);
});

test("PC workspace identity survives reordering, reconnects and duplicate hostnames", () => {
  const a = { mode: "pc", bindingId: "a", deviceId: "old-a", deviceLabel: "studio", name: "project" };
  const b = { ...a, bindingId: "b", deviceId: "b-now" };
  const devices = [
    { bindingId: "b", deviceId: "b-now", label: "studio" },
    { bindingId: "a", deviceId: "a-now", label: "studio" },
  ];
  assert.equal(findWorkspaceDevice(a, devices), devices[1]);
  assert.equal(findWorkspaceDevice(b, devices), devices[0]);
  assert.equal(sameWorkspace(a, b), false);
  assert.equal(sameWorkspace(a, { ...a, deviceId: "a-now" }), true);
  assert.equal(findWorkspaceDevice({ mode: "pc", deviceLabel: "studio" }, devices), null);
  assert.equal(findWorkspaceDevice({ mode: "pc", deviceId: "stale-id", deviceLabel: "studio" }, devices), null);
  const distinct = [
    { bindingId: "b", deviceId: "", label: "Pecarnya-REREMASTERED" },
    { bindingId: "a", deviceId: "a-now", label: "DESKTOP-U98VK0F" },
  ];
  assert.equal(
    findWorkspaceDevice({ mode: "pc", deviceId: "stale-session-id", deviceLabel: "Pecarnya-REREMASTERED" }, distinct),
    distinct[0]
  );
  const online = devices.map(d => ({ binding: d.bindingId, id: d.deviceId, label: d.label }));
  assert.equal(findOnlinePc(online, a), online[1]);
  assert.equal(findOnlinePc(online.slice(0, 1), a), undefined);
  assert.equal(findOnlinePc(online, { deviceLabel: "studio" }), undefined);
  assert.equal(findOnlinePc(online.slice(0, 1), { deviceLabel: "STUDIO" }), online[0]);
});

test("PC numbers follow pairings through reconnects and agree across UI surfaces", () => {
  const pairings = [{ id: "b" }, { id: "a" }];
  const devices = [
    { bindingId: "a", deviceId: "session-a", label: "Studio", online: true },
    { bindingId: "b", deviceId: "", label: "Studio", online: false },
  ];
  const rows = numberDevices(devices, pairings);
  assert.deepEqual(rows.map(d => pcDisplayName(d)), ["пк1·Studio", "пк2·Studio"]);
  assert.equal(pcDisplayName({ bindingId: "a", deviceLabel: "Old name" }, rows), "пк2·Studio");
  assert.equal(pcDisplayName({ deviceLabel: "Studio" }, rows), "Studio");
  const reconnected = numberDevices([{ ...devices[1], deviceId: "new-b", online: true }, devices[0]], pairings);
  assert.equal(pcDisplayName({ deviceId: "new-b" }, reconnected), "пк1·Studio");
  assert.equal(devices[1].label, "Studio");
});

test("footer distinguishes client and PC connections and fits whole tokens", () => {
  const devices = [{ number: 1, online: false }, { number: 2, online: true }];
  const line = (connected, devices, width) => connectionTokens(connected, devices, width).map(t => t.text).join(" ");
  assert.equal(line(true, [], 7), "●клиент");
  assert.equal(line(true, devices, 17), "●клиент ○пк1 ●пк2");
  assert.equal(line(false, devices, 17), "○клиент ?пк1 ?пк2");
  assert.equal(line(true, devices, 15), "●клиент ○пк1 +1");
  const many = Array.from({ length: 64 }, (_, i) => ({ number: i + 1, online: i % 2 === 0 }));
  for (let w = 0; w <= 128; w++) assert.ok(textWidth(line(true, many, w)) <= w);
});

test("a remote PC prompt can be answered once by the window that started its turn", async () => {
  const run = { sessionKey: "chat", owner: "1", approvalClient: "origin" };
  const router = createPcApprovals({ getRun: () => run, notify: () => {} });
  let complete;
  const command = "git status";
  const device = { deviceId: "target", deviceLabel: "studio" };
  const execution = router.track(run, device, command, () => new Promise(resolve => { complete = resolve; }));
  const body = { deviceId: "target", client: "other", command, root: "project" };
  const signal = new AbortController().signal;
  try {
    assert.deepEqual(await router.route("2", body, signal), { local: true });
    assert.deepEqual(await router.route("1", { ...body, deviceId: "another" }, signal), { local: true });
    assert.deepEqual(await router.route("1", { ...body, command: "different" }, signal), { local: true });
    assert.deepEqual(await router.route("1", { ...body, client: "origin" }, signal), { local: true });
    const result = router.route("1", body, signal);
    assert.deepEqual(router.list("1", "other"), []);
    const [prompt] = router.list("1", "origin");
    assert.equal(prompt.command, command);
    assert.equal(prompt.deviceLabel, "studio");
    const answer = { id: prompt.id, decision: "once", client: "origin" };
    assert.equal(router.answer("2", answer), false);
    assert.equal(router.answer("1", { ...answer, client: "other" }), false);
    assert.equal(router.answer("1", { ...answer, decision: "session" }), false);
    assert.equal(router.answer("1", answer), true);
    assert.deepEqual(await result, { decision: "once" });
    assert.equal(router.answer("1", answer), false);
  } finally {
    complete();
    await execution;
  }
});

test("a disconnected or unanswered approval expires closed", async () => {
  const run = { sessionKey: "chat", owner: "1", approvalClient: "origin" };
  const router = createPcApprovals({ getRun: () => run, notify: () => {}, timeoutMs: 15 });
  for (const abort of [true, false]) {
    const controller = new AbortController();
    await router.track(run, { deviceId: "target" }, "pwd", async () => {
      const result = router.route("1", { deviceId: "target", client: "other", command: "pwd" }, controller.signal);
      if (abort) controller.abort();
      assert.deepEqual(await result, { decision: "deny", reason: abort ? "unavailable" : "expired" });
      assert.deepEqual(router.list("1", "origin"), []);
    });
  }
});

test("1. Legacy archive migrator preserves AGY, OpenClaw (incl. zstd), self-chat, projects, and raw snapshots", () => {
  const tmp = makeTempDir("amadeus-archive-");
  const dataDir = path.join(tmp, "data");
  const ocDir = path.join(tmp, "openclaw");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(ocDir, "agents", "main", "agent"), { recursive: true });
  fs.mkdirSync(path.join(ocDir, "state"), { recursive: true });

  // Seed legacy JSON stores
  fs.writeFileSync(
    path.join(dataDir, "state.json"),
    JSON.stringify({
      sessions: {
        "agy:332387588:abc": {
          owner: ADMIN_OWNER,
          telegramMirror: { threadId: 777, enabled: true },
        },
      },
    })
  );
  fs.writeFileSync(
    path.join(dataDir, "agy-sessions.json"),
    JSON.stringify({
      sessions: {
        "agy:332387588:abc": {
          owner: ADMIN_OWNER,
          title: "Старый AGY диалог",
          model: "agy/gemini-4-carbon",
          thinkingLevel: "high",
          conversationId: "conv-uuid-1",
          createdAt: 1700000000000,
          updatedAt: 1700000005000,
          messages: [
            { entryId: "m1", role: "user", text: "Привет AGY", timestamp: 1700000001000 },
            { entryId: "m2", role: "assistant", text: "Ответ AGY", tools: ["read_file"], timestamp: 1700000002000 },
          ],
        },
      },
    })
  );
  fs.writeFileSync(
    path.join(dataDir, "self-chat.json"),
    JSON.stringify({
      owners: {
        [ADMIN_OWNER]: [{ id: "sc_1", role: "user", text: "Моя важная заметка", timestamp: 1700000010000 }],
      },
    })
  );
  fs.writeFileSync(
    path.join(dataDir, "projects.json"),
    JSON.stringify({
      projects: [{ id: "prj_1", owner: ADMIN_OWNER, name: "Kurisu", defaults: {}, createdAt: 1700000000000 }],
    })
  );

  // Seed mock OpenClaw SQLite with both plain JSON and zstd-compressed transcript events
  const ocAgentDb = new DatabaseSync(path.join(ocDir, "agents", "main", "agent", "openclaw-agent.sqlite"));
  ocAgentDb.exec(`
    CREATE TABLE session_nodes (
      session_key TEXT PRIMARY KEY,
      current_session_id TEXT NOT NULL,
      entry_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      created_at INTEGER,
      owner_actor_id TEXT,
      project_id TEXT,
      label TEXT,
      display_name TEXT
    );
    CREATE TABLE session_windows (
      session_id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      model TEXT
    );
    CREATE TABLE transcript_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_json TEXT,
      event_zstd BLOB,
      message_role TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, seq)
    );
  `);
  const ocKey = `agent:main:telegram:direct:${USER_OWNER}:thread:${USER_OWNER}:42`;
  ocAgentDb
    .prepare(
      "INSERT INTO session_nodes VALUES (?, 'win_1', '{}', 1700000020000, 1700000015000, ?, '', 'Старый Codex чат', NULL)"
    )
    .run(ocKey, USER_OWNER);
  ocAgentDb
    .prepare("INSERT INTO session_windows VALUES ('win_1', ?, 1700000015000, 1700000020000, 'gpt-6.2-astra')")
    .run(ocKey);
  ocAgentDb
    .prepare("INSERT INTO transcript_events VALUES ('win_1', 1, ?, NULL, 'user', 1700000016000)")
    .run(JSON.stringify({ role: "user", text: "Сообщение 1 (JSON)" }));
  const zstdBlob = zlib.zstdCompressSync(
    Buffer.from(JSON.stringify({ role: "assistant", text: "Сообщение 2 (ZSTD сжатое)" }), "utf8")
  );
  ocAgentDb
    .prepare("INSERT INTO transcript_events VALUES ('win_1', 2, NULL, ?, 'assistant', 1700000017000)")
    .run(zstdBlob);
  ocAgentDb.close();

  const res1 = runLegacyArchive({ dataDir, openclawDir: ocDir });
  assert.equal(res1.skipped, false);
  assert.equal(res1.stats.agySessions, 1);
  assert.equal(res1.stats.agyMessages, 2);
  assert.equal(res1.stats.openclawSessions, 1);
  assert.equal(res1.stats.openclawEvents, 2);
  assert.equal(res1.stats.selfChatMessages, 1);
  assert.equal(res1.stats.projects, 1);

  // Idempotency check
  const res2 = runLegacyArchive({ dataDir, openclawDir: ocDir });
  assert.equal(res2.skipped, true);

  // Verify decompressed content inside archive DB
  const archDb = new DatabaseSync(res1.archiveDbPath, { open: true, readOnly: true });
  const msgs = archDb
    .prepare("SELECT role, text FROM legacy_messages WHERE session_key = ? ORDER BY seq ASC")
    .all(ocKey);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].text, "Сообщение 1 (JSON)");
  assert.equal(msgs[1].text, "Сообщение 2 (ZSTD сжатое)");
  archDb.close();

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("2. SQLite core recovers interrupted streaming turns, runs FTS5 search, forks, and rewinds cleanly", () => {
  const tmp = makeTempDir("amadeus-db-");
  const dbPath = path.join(tmp, "amadeus.db");

  const db1 = createAmadeusDb({ dbPath });
  const sess = db1.createSession(ADMIN_OWNER, {
    engine: "codex",
    title: "Архитектура Amadeus",
    model: "openai/gpt-6.2-astra",
  });
  assert.equal(sess.capabilities.fork, true);
  assert.equal(sess.capabilities.rewind, true);

  const u1 = db1.appendMessage({
    sessionKey: sess.key,
    owner: ADMIN_OWNER,
    role: "user",
    text: "Как устроен квантовый телепорт?",
  });
  const partial = db1.appendMessage({
    sessionKey: sess.key,
    owner: ADMIN_OWNER,
    role: "assistant",
    text: "Частичный ответ до падения",
    engineTurnId: "turn_01",
    status: "streaming",
  });
  const interruptedSteps = [{ title: "Проверка", status: "in_progress" }];
  db1.updateMessage(partial.entryId, { steps: interruptedSteps });
  db1.close();

  // Re-open DB -> streaming turn must be automatically recovered as 'aborted' (never lost!)
  const db2 = createAmadeusDb({ dbPath });
  const recovered = db2.listMessages(sess.key);
  assert.equal(recovered.length, 2);
  assert.equal(recovered[1].status, "aborted");
  assert.deepEqual(recovered[1].steps, interruptedSteps);
  assert.match(recovered[1].text, /Частичный ответ до падения/);
  assert.match(recovered[1].text, /прервано при перезапуске/);

  // FTS5 search
  const search = db2.searchDialogs(ADMIN_OWNER, "квантовый");
  assert.equal(search.contentMatches.length, 1);
  assert.equal(search.contentMatches[0].sessionKey, sess.key);

  // Fork before u1 vs after assistant
  const u2 = db2.appendMessage({
    sessionKey: sess.key,
    owner: ADMIN_OWNER,
    role: "user",
    text: "Второй вопрос",
  });
  const forkSess = db2.createSession(ADMIN_OWNER, { engine: "codex", title: "Форк" });
  const forked = db2.copyMessagesForFork(sess.key, forkSess.key, ADMIN_OWNER, u2.entryId);
  assert.equal(forked.copiedCount, 2);
  assert.deepEqual(db2.listMessages(forkSess.key)[1].steps, interruptedSteps);
  assert.equal(forked.editorText, "Второй вопрос");
  assert.equal(forked.lastTurnId, "turn_01");

  // Rewind at u1
  db2.recordTgLink({
    entryId: u1.entryId,
    sessionKey: sess.key,
    owner: ADMIN_OWNER,
    tgThreadId: 555,
    tgMessageId: 9001,
    direction: "outbound",
  });
  const rewound = db2.rewindMessagesFromEntry(sess.key, u1.entryId);
  assert.equal(rewound.editorText, "Как устроен квантовый телепорт?");
  assert.equal(rewound.beforeTurnId, "turn_01");
  assert.deepEqual(rewound.tgMessagesToDelete, [{ tgThreadId: 555, tgMessageId: 9001 }]);
  assert.equal(db2.listMessages(sess.key).length, 0);

  db2.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("3. EventBus replays missed SSE events by afterSeq and emits resync on ring overflow", async () => {
  const bus = createEventBus({ ringSize: 3, pingIntervalMs: 60_000 });
  const s1 = bus.broadcast(ADMIN_OWNER, "status", { text: "one" });
  const s2 = bus.broadcast(ADMIN_OWNER, "status", { text: "two" });
  const s3 = bus.broadcast(ADMIN_OWNER, "status", { text: "three" });
  assert.equal(s1, 1);
  assert.equal(s3, 3);

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    bus.attachClient(ADMIN_OWNER, req, res, { afterSeq: Number(u.searchParams.get("afterSeq") || 0) });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;

  // Replay from afterSeq=1 -> should immediately yield seq 2 and seq 3
  const chunks = await new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/events?afterSeq=${s1}`, (res) => {
      let acc = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        acc += c;
        if (acc.includes(`id: ${s3}`)) {
          req.destroy();
          resolve(acc);
        }
      });
    });
  });
  assert.match(chunks, /id: 2\nevent: status/);
  assert.match(chunks, /id: 3\nevent: status/);

  // Overflow ring buffer (ringSize=3) -> afterSeq=1 should emit resync
  bus.broadcast(ADMIN_OWNER, "status", { text: "four" });
  bus.broadcast(ADMIN_OWNER, "status", { text: "five" });
  const overflowOut = await new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/events?afterSeq=1`, (res) => {
      let acc = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        acc += c;
        if (acc.includes('"resync"')) {
          req.destroy();
          resolve(acc);
        }
      });
    });
  });
  assert.match(overflowOut, /"action":"resync"/);

  await new Promise((r) => srv.close(r));
});

test("4. AGY CLI parsers and bwrap sandbox builder work deterministically", () => {
  const models = parseAgyModelsOutput(
    [
      "gemini-4-neon-low\tGemini 4 Neon (Low)",
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
    ].join("\n")
  );
  assert.equal(models.length, 2);
  assert.equal(models[0].id, "agy/gemini-4-neon");
  assert.deepEqual(models[0].thinkingOptions, ["low", "high"]);
  assert.equal(models[0].variants.high, "gemini-4-neon-high");

  const usage = parseAgyUsageOutput("Gemini\tPro Quota\t84.2%\t2026-12-04T00:00:00Z\n");
  assert.equal(usage.length, 1);
  assert.equal(usage[0].remainingPercent, 84);
  assert.equal(usage[0].usedPercent, 16);

  const tmp = makeTempDir("amadeus-sbx-");
  const spec = buildSandboxSpawn({
    owner: ADMIN_OWNER,
    binPath: process.execPath,
    binArgs: ["--version"],
    userBase: tmp,
    sandboxEnabled: false,
  });
  assert.equal(spec.sandboxed, false);
  assert.equal(spec.command, process.execPath);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("sandbox maps a private workspace, projects and attachments in both directions", {
  skip: process.platform !== "linux" || process.env.AMADEUS_SANDBOX === "0",
}, t => {
  const base = makeTempDir("amadeus-repo-");
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const owner = "987600001";
  const root = path.join(base, owner);
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, "note.txt");
  fs.writeFileSync(file, "inside");
  const external = path.join(base, "external");
  fs.mkdirSync(external);
  fs.symlinkSync(external, path.join(project, "link"));
  const session = { owner, workspace: { mode: "vm", absPath: project } };
  // Exercise the path contract even on builders without bubblewrap.
  const env = resolveExecutionWorkspace({ session, userBase: base, bwrapBin: process.execPath });
  assert.equal(env.cwd, "/repo/project");
  assert.ok(env.workspaceHint.includes("/repo/project"));
  const prompt = formatPromptText({ session, workspaceEnv: env, text: "read", attachmentPaths: [{ name: "note.txt", absPath: file }] });
  assert.ok(prompt.includes("/repo/project/note.txt"));
  assert.ok(!prompt.includes(base) && !prompt.includes(owner));
  assert.equal(hostFilePath(env.mounts, "/repo/project/note.txt"), file);
  assert.equal(hostFilePath(env.mounts, "/repo/project/link"), null);
  assert.equal(agentPath(env.mounts, root + "-other/note"), root + "-other/note");
  const externalEnv = resolveExecutionWorkspace({ session: { owner, workspace: { mode: "vm", absPath: external } },
    userBase: base, isAdmin: true, bwrapBin: process.execPath });
  assert.equal(externalEnv.cwd, "/repo");
  assert.equal(agentPath(externalEnv.mounts, file), "/files/project/note.txt");
  const spec = buildSandboxSpawn({ owner, binPath: "/usr/bin/sh", binArgs: ["-c", 'pwd; cat /repo/project/note.txt; test ! -e "$1"', "sh", root],
    userBase: base, bwrapBin: process.execPath, sandboxEnabled: true });
  assert.ok(spec.sandboxed);
  assert.ok(spec.args.some((arg, i, args) => arg === "--bind" && args[i + 1] === root && args[i + 2] === "/repo"));
  if (fs.existsSync("/usr/bin/bwrap") && spawnSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", "--", "/bin/true"]).status === 0) {
    const run = spawnSync("/usr/bin/bwrap", spec.args, { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "/repo\ninside");
  }
});

test("engine prompts bootstrap once, follow workspace changes and recover across reloads", {
  skip: process.platform === "win32", timeout: 20_000,
}, async (t) => {
  const tmp = makeTempDir("amadeus-prompt-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bin = path.join(tmp, "engine.cjs");
  const capture = path.join(tmp, "prompt.json");
  fs.writeFileSync(bin, `#!${process.execPath}
if (!process.argv.includes("app-server") && !process.argv.includes("acp")) process.exit(0);
const send = (msg) => console.log(JSON.stringify(msg));
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  const sid = params?.threadId || params?.sessionId;
  if (sid === "lost") return send({ id, error: { code: -1, message: "missing session" } });
  if (method === "thread/start" || method === "thread/resume") {
    const servers = params.config?.mcp_servers || {};
    require("node:fs").writeFileSync(require("node:path").join(__dirname, "loaded.json"),
      JSON.stringify({ pid: process.pid, pc: servers.pc?.env?.TARGET, tools: Object.keys(servers) }));
  }
  if (method === "thread/start" || method === "session/new") {
    const tid = require("node:crypto").randomUUID();
    return send({ id, result: { thread: { id: tid }, sessionId: tid } });
  }
  if (method === "thread/read") {
    const file = require("node:path").join(__dirname, "rollout-" + sid + "_" + require("node:crypto").randomUUID() + ".jsonl");
    require("node:fs").writeFileSync(file, JSON.stringify({ type: "event_msg", payload: {
      type: "token_count", info: { last_token_usage: { total_tokens: 321 }, model_context_window: 16000 }
    } }) + "\\n" + JSON.stringify({ type: "response_item", payload: "x".repeat(160000) }) + "\\n");
    return send({ id, result: { thread: { id: sid, path: file } } });
  }
  if (method === "session/load") {
    send({ id, result: {} });
    setImmediate(() => send({ method: "session/update", params: { sessionId: sid,
      update: { sessionUpdate: "usage_update", used: 321, size: 16000 } } }));
    return;
  }
  const automatic = method === "turn/start" && params.input[0].text.endsWith("auto-compaction-test");
  if (method === "thread/compact/start" || automatic) {
    send({ id, result: {} });
    const event = (method, extra) => send({ method, params: { threadId: sid, turnId: "cmp", ...extra } });
    event("turn/started", { turn: { id: "cmp" } });
    if (automatic) event("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 1200 } } });
    event("item/started", { item: { type: "contextCompaction" } });
    event("thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: 999999 } } });
    event("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 0 }, total: { totalTokens: 999999 } } });
    event("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 240 }, modelContextWindow: 128000 } });
    event("item/completed", { item: { type: "contextCompaction" } });
    event("thread/compacted", {});
    setImmediate(() => event("turn/completed", { turn: { id: "cmp", status: "completed" } }));
    return;
  }
  if (method === "session/prompt" && params.prompt[0].text === "/compact") {
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 240, size: 128000 } } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (method === "turn/start" || method === "session/prompt") {
    if (method === "turn/start") send({ method: "thread/name/updated", params: { threadId: sid, threadName: "Test title" } });
    else send({ method: "session/update", params: { sessionId: sid,
      update: { sessionUpdate: "session_info_update", title: "Test title" } } });
    require("node:fs").writeFileSync(${JSON.stringify(capture)}, JSON.stringify(params.input || params.prompt));
    send({ id, result: { turn: { id: "turn" } } });
    if (method === "turn/start") send({ method: "turn/completed", params: { threadId: sid, turn: { status: "completed" } } });
    return;
  }
  send({ id, result: {} });
});
`, { mode: 0o700 });

  for (const kind of ["codex", "agy"]) {
    const titles = [];
    const onSessionTitle = (...args) => titles.push(args);
    const launch = () => kind === "codex" ? createCodexEngine({ codexBin: bin, userBase: tmp, onSessionTitle })
      : createAgyEngine({ agyBin: bin, userBase: tmp, lockPath: path.join(tmp, "agy.lock"), onSessionTitle });
    let engine = launch();
    const dbPath = path.join(tmp, kind + ".db");
    let db = createAmadeusDb({ dbPath });
    const session = db.createSession(USER_OWNER, { engine: kind });
    const workspaceEnv = { cwd: tmp, unsandboxed: true, workspaceHint: "workspace A",
      mcpAmadeus: { name: "amadeus", command: bin, args: [], envMap: {}, envList: [] } };
    try {
      async function prompt(attachments = [], status = "complete") {
        const previousPromptContext = db.getPromptContext(session.key);
        const entry = db.appendMessage({ sessionKey: session.key, owner: USER_OWNER, role: "assistant", text: "", status: "streaming" });
        const result = await engine.runTurn({ session, workspaceEnv, text: "да", attachments, previousPromptContext,
          onPromptContext: (promptContext) => db.updateMessage(entry.entryId, { promptContext }),
        });
        assert.equal(result.status, "complete");
        db.updateMessage(entry.entryId, { status });
        session.engineThreadId = result.engineThreadId;
        return JSON.parse(fs.readFileSync(capture, "utf8"))[0].text;
      }
      const initial = await prompt();
      assert.match(initial, /amadeus\.suggest_chat_title/);
      assert.deepEqual(titles, [[USER_OWNER, session.engineThreadId, "Test title"]]);
      const usageSnapshot = await engine.readContextUsage({ session, workspaceEnv });
      assert.equal(usageSnapshot.contextUsed, 321);
      assert.equal(usageSnapshot.contextLimit, 16000);
      assert.match(initial, /амадеус это моя утилита для облегчения доступа к моим пет репозиториям/);
      assert.match(initial, /read_persona/);
      assert.match(initial, /workspace A/);
      assert.equal(initial.includes("amadeus.update_steps"), kind === "codex");
      assert.equal(await prompt(), "да");
      engine.shutdownAll();
      engine = launch();
      db.close();
      db = createAmadeusDb({ dbPath });
      assert.equal(await prompt(), "да");
      if (kind === "codex") {
        const thread = session.engineThreadId;
        const loaded = () => JSON.parse(fs.readFileSync(path.join(tmp, "loaded.json"), "utf8"));
        const original = loaded();
        workspaceEnv.mcpPc = { name: "pc", command: bin, args: [], envMap: { TARGET: "desktop" } };
        await prompt();
        const first = loaded();
        assert.notEqual(first.pid, original.pid);
        assert.equal(first.pc, "desktop");
        await prompt();
        assert.equal(loaded().pid, first.pid);
        workspaceEnv.mcpPc.envMap.TARGET = "pecarnya";
        await prompt();
        const second = loaded();
        assert.notEqual(second.pid, first.pid);
        assert.equal(second.pc, "pecarnya");
        workspaceEnv.mcpUser = [{ name: "localhost", command: bin, args: [], envMap: {} }];
        await prompt();
        const plugin = loaded();
        assert.notEqual(plugin.pid, second.pid);
        assert.ok(plugin.tools.includes("localhost"));
        delete workspaceEnv.mcpPc;
        delete workspaceEnv.mcpUser;
        await prompt();
        assert.deepEqual(loaded().tools, ["amadeus"]);
        assert.notEqual(loaded().pid, plugin.pid);
        assert.equal(session.engineThreadId, thread);
      }
      workspaceEnv.senderPc = "pc2";
      assert.match(await prompt(), /Пользователь пишет с pc2/);
      assert.equal(await prompt(), "да");
      workspaceEnv.senderPc = "pc1";
      assert.match(await prompt(), /Пользователь пишет с pc1/);
      workspaceEnv.senderPc = "";
      assert.match(await prompt(), /компьютер пользователя неизвестен/);
      assert.equal(await prompt(), "да");
      workspaceEnv.workspaceHint = "workspace B";
      assert.equal(await prompt(), "workspace B\n\nда");
      workspaceEnv.workspaceHint = "";
      assert.match(await prompt(), /^\[Рабочая среда Amadeus не подключена\.\]/);
      const file = await prompt([{ name: "note.txt", absPath: path.join(tmp, "note.txt") }]);
      assert.match(file, /^\[Attached files in workspace:/);
      assert.doesNotMatch(file, /read_persona/);
      workspaceEnv.workspaceHint = "workspace C";
      await prompt([], "aborted");
      assert.match(await prompt(), /read_persona/);
      const usage = [];
      const resets = [];
      const compact = () => engine.runTurn({ session, workspaceEnv, compact: true, text: "/compact",
        onTokenUsage: ({ contextUsed }) => usage.push(contextUsed),
        onPromptContext: value => resets.push(value) });
      assert.equal((await compact()).status, "complete");
      assert.deepEqual(usage, kind === "codex" ? [0, 240] : [240]);
      assert.deepEqual(resets, [null]);
      if (kind === "codex") {
        const events = [];
        const res = await engine.runTurn({ session, workspaceEnv, text: "auto-compaction-test",
          onCompaction: sizes => events.push(sizes) });
        assert.equal(res.status, "complete");
        assert.deepEqual(events, [{ before: 1200, after: 240 }]);
      }
      session.engineThreadId = "lost";
      await assert.rejects(compact(), /missing session/);
      assert.match(await prompt(), /read_persona/);
      assert.equal(await prompt(), "да");
    } finally {
      engine.shutdownAll();
      db.close();
    }
  }
});

test("waiting AGY messages survive restart outside history and can be reordered or withdrawn by their owner", async t => {
  const tmp = makeTempDir("amadeus-waiting-messages-");
  const userBase = path.join(tmp, "repos");
  fs.mkdirSync(path.join(userBase, ADMIN_OWNER), { recursive: true });
  fs.writeFileSync(path.join(userBase, ADMIN_OWNER, "note.txt"), "attachment");
  const adminMetaPath = path.join(tmp, "admin-users.json");
  fs.writeFileSync(adminMetaPath, JSON.stringify({ [ADMIN_OWNER]: { agy: true } }));
  const tickets = [];
  const ran = [];
  let finish;
  const engine = {
    listModels: async () => [],
    reserveTurn(controller, work) {
      const result = Promise.withResolvers();
      const cancel = () => result.reject(controller.signal.reason);
      controller.signal.addEventListener("abort", cancel, { once: true });
      tickets.push(() => {
        controller.signal.removeEventListener("abort", cancel);
        if (!controller.signal.aborted) result.resolve(work({ controller }));
        return result.promise;
      });
      return result.promise;
    },
    async runTurn({ text }, reservation) {
      assert.ok(reservation.controller);
      ran.push(text);
      if (finish) await finish.promise;
      return { status: "complete", text: "ответ" };
    },
  };
  async function openServer() {
    const app = createChatApiServer({
      dbPath: path.join(tmp, "db"), openclawDir: tmp, openclawConfig: makeOpenClawConfig(),
      internalKey: INTERNAL_KEY, agyEngine: engine, vmOpts: { userBase }, adminMetaPath,
      enableTelegramPoller: false,
    });
    await new Promise(ok => app.server.listen(0, "127.0.0.1", ok));
    return app;
  }
  let app = await openServer();
  t.after(async () => {
    await new Promise(ok => app.server.close(ok));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const key = app.db.createSession(ADMIN_OWNER, { engine: "agy", title: "новый диалог" }).key;
  const call = (method, endpoint, body, owner = ADMIN_OWNER) =>
    apiCall(app.server.address().port, method, "/app/api/sessions/" + endpoint, { body, owner });
  const send = async (message, attachments) => {
    const response = await call("POST", "send", { sessionKey: key, message, attachments });
    assert.equal(response.data.queued, true);
    assert.equal(response.data.entryId, null);
    return response.data.runId;
  };
  const history = async () => (await call("GET", "history?key=" + encodeURIComponent(key))).data;
  const change = (id, action, owner) => call("POST", "queued", { sessionKey: key, id, action }, owner);
  const first = await send("первое");
  const second = await send("второе");
  const file = await send("", [{ relPath: "note.txt", mime: "text/plain" }]);
  let h = await history();
  assert.equal(h.hasActiveRun, false);
  assert.deepEqual(h.messages, []);
  assert.equal(app.db.getSession(key, ADMIN_OWNER).title, "новый диалог");
  assert.deepEqual(h.queued.map(m => m.id), [first, second, file]);
  assert.equal(h.queued[2].attachments[0].relPath, "note.txt");
  assert.equal((await change(file, "cancel", USER_OWNER)).status, 409);
  assert.equal((await change(file, "cancel")).status, 200);
  assert.equal((await change(second, "send")).status, 200);
  assert.deepEqual((await history()).queued.map(m => m.id), [second, first]);

  await new Promise(ok => app.server.close(ok));
  tickets.length = 0;
  app = await openServer();
  assert.deepEqual((await history()).queued.map(m => m.id), [second, first]);
  finish = Promise.withResolvers();
  const running = tickets.shift()();
  h = await history();
  assert.equal(h.activeRunId, second);
  assert.deepEqual(h.messages.map(m => m.text), ["второе"]);
  assert.deepEqual(h.queued.map(m => m.id), [first]);
  assert.equal((await change(second, "cancel")).status, 409);
  finish.resolve();
  await running;
  await tickets.shift()();
  h = await history();
  assert.deepEqual(h.queued, []);
  assert.deepEqual(ran, ["второе", "первое"]);
  assert.deepEqual(h.messages.map(m => m.text), ["второе", "ответ", "первое", "ответ"]);
});

test("AGY runs three distinct dialogs, serializes each dialog and reads limits while all slots are busy", {
  skip: process.platform !== "linux", timeout: 20_000,
}, async t => {
  const tmp = makeTempDir("amadeus-agy-queue-");
  const agyBin = path.join(tmp, "fake-agy.cjs");
  const log = path.join(tmp, "events");
  const release = path.join(tmp, "release");
  fs.writeFileSync(agyBin, `#!${process.execPath}
const fs = require("node:fs");
const log = ${JSON.stringify(log)};
const release = ${JSON.stringify(release)};
const record = value => fs.appendFileSync(log, value + "\\n");
const mode = process.argv[2];
if (mode !== "-p") {
  const guards = [log + ".1", log + ".2", log + ".3"];
  const guard = guards.find(file => {
    try { fs.writeFileSync(file, "", { flag: "wx" }); return true; }
    catch (err) { if (err.code !== "EEXIST") throw err; }
  });
  if (guard) process.on("exit", () => fs.unlinkSync(guard));
  else record("OVERLAP");
}
record(mode);
if (mode === "models") console.log("test-model\\ttest");
else if (mode === "-p") console.log("group\\tlabel\\t75%");
else {
  process.on("SIGTERM", () => setTimeout(() => process.exit(0), 80));
  const send = msg => console.log(JSON.stringify(msg));
  require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
    const { method, id, params } = JSON.parse(line);
    if (method === "session/prompt") {
      const label = params.prompt[0].text.split("\\n").at(-1);
      record("prompt " + label);
      if (label === "first" || label === "second" || label === "third") {
        while (!fs.existsSync(release + label)) await new Promise(ok => setTimeout(ok, 10));
      }
      send({ method: "session/update", params: { sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: label } } } });
      if (label === "crash") return process.exit(1);
    }
    if (method === "session/load") send({ method: "session/update", params: {
      sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 4, size: 20 }
    } });
    send({ id, result: method === "session/new" ? { sessionId: "thread" } : { stopReason: "end_turn" } });
  });
}
`, { mode: 0o700 });
  const config = { agyBin, userBase: tmp, lockPath: path.join(tmp, "lock") };
  const engine = createAgyEngine(config);
  t.after(async () => {
    await engine.shutdownAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const workspaceEnv = { cwd: tmp, unsandboxed: true };
  const turn = (key, owner, onStatus) => engine.runTurn({
    session: { key, owner, model: "test-model" }, workspaceEnv, text: key, onStatus,
  });
  const running = Promise.withResolvers();
  const first = turn("first", ADMIN_OWNER, status => { if (status === "думает…") running.resolve(); });
  await running.promise;
  const reserved = (key, text, onStatus) => engine.reserveTurn(new AbortController(), reservation =>
    engine.runTurn({ session: { key, owner: ADMIN_OWNER, model: "test-model" }, workspaceEnv, text, onStatus }, reservation), key);
  const followup = reserved("first", "followup");
  const secondReady = Promise.withResolvers();
  const second = reserved("second", "second", status => { if (status === "думает…") secondReady.resolve(); });
  await secondReady.promise;
  const thirdReady = Promise.withResolvers();
  const third = reserved("third", "third", status => { if (status === "думает…") thirdReady.resolve(); });
  await thirdReady.promise;
  const fourth = turn("fourth", USER_OWNER);
  const cancelled = turn("cancelled", USER_OWNER);
  const limits = Promise.all([engine.getRateLimits({ force: true }), engine.getRateLimits({ force: true })]);
  // A separate Node process cannot see the service's in-memory FIFO.
  const probe = `
    import { createAgyEngine } from ${JSON.stringify(new URL("./agy-engine.mjs", import.meta.url).href)};
    const engine = createAgyEngine(${JSON.stringify(config)});
    try { console.log(JSON.stringify(await engine.listModels())); }
    finally { await engine.shutdownAll(); }
  `;
  const catalog = new Promise((resolve, reject) => {
    execFile(process.execPath, ["--input-type=module", "-e", probe], { timeout: 15_000 }, (err, out) => {
      if (err) reject(err);
      else resolve(out);
    });
  });
  const context = engine.readContextUsage({ session: { key: "context", owner: USER_OWNER, engineThreadId: "t" }, workspaceEnv });
  assert.equal(await engine.abortTurn("cancelled"), true);
  assert.equal((await cancelled).status, "aborted");
  assert.equal((await engine.listModels())[0].id, "agy/test-model");
  for (const result of await limits) assert.equal(result.items[0].remainingPercent, 75);
  const busyEvents = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.equal(busyEvents.filter(s => s === "acp").length, 3);
  assert.equal(busyEvents.filter(s => s === "-p").length, 1);
  assert.ok(!busyEvents.includes("prompt fourth"));
  fs.writeFileSync(release + "second", "");
  assert.equal((await second).text, "second");
  assert.equal((await fourth).text, "fourth");
  assert.ok(!fs.readFileSync(log, "utf8").includes("prompt followup"));
  fs.writeFileSync(release + "third", "");
  assert.equal((await third).text, "third");
  fs.writeFileSync(release + "first", "");
  assert.equal((await first).text, "first");
  assert.equal((await followup).text, "followup");
  assert.equal(JSON.parse(await catalog).length, 1);
  assert.equal((await context).contextUsed, 4);
  assert.equal((await turn("crash", USER_OWNER)).status, "error");
  assert.equal((await turn("after", ADMIN_OWNER)).status, "complete");
  const events = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.deepEqual(events.filter(s => s.startsWith("prompt ")), ["prompt first", "prompt second", "prompt third", "prompt fourth", "prompt followup", "prompt crash", "prompt after"]);
  assert.ok(!events.includes("OVERLAP"), events.join(", "));
});

test("AGY session/load history is not delivered as a new reply", {
  skip: process.platform === "win32",
  timeout: 15_000,
}, async (t) => {
  const tmp = makeTempDir("amadeus-agy-replay-");
  const agyBin = path.join(tmp, "agy.cjs");
  fs.writeFileSync(agyBin, `#!${process.execPath}
if (process.argv[2] !== "acp") process.exit(0);
const input = require("node:readline").createInterface({ input: process.stdin });
const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const sessionId = "test-thread";
function chunk(text) {
  return { method: "session/update", params: {
    sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  } };
}
let resumed = false;
input.on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "session/load") {
    resumed = true;
    const batch = [chunk("old answer"), { id, result: {} }, chunk("scheduled reminder")];
    console.log(batch.map((msg) => JSON.stringify({ jsonrpc: "2.0", ...msg })).join("\\n"));
    return;
  }
  if (method === "session/prompt") send(chunk(resumed ? "current answer" : "old answer"));
  send({ id, result: method === "session/new" ? { sessionId } : {} });
});
`, { mode: 0o700 });

  const background = Promise.withResolvers();
  const engine = createAgyEngine({ agyBin, userBase: tmp, lockPath: path.join(tmp, "agy.lock"), onBackgroundTurn: background.resolve });
  t.after(() => {
    engine.shutdownAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const session = { owner: USER_OWNER, key: "chat", model: "test-model" };
  const workspaceEnv = { cwd: tmp, unsandboxed: true };
  const first = await engine.runTurn({ session, workspaceEnv, text: "first question" });
  assert.equal(first.text, "old answer");
  const resumed = await engine.runTurn({
    session: { ...session, engineThreadId: first.engineThreadId },
    workspaceEnv: { ...workspaceEnv, cwd: os.tmpdir() },
    text: "second question",
  });
  assert.equal(resumed.text, "current answer");
  const reminder = await background.promise;
  assert.equal(reminder.sessionKey, session.key);
  assert.equal(reminder.text, "scheduled reminder");
});

test("Telegram turn feedback coalesces drafts, respects flood waits and stops with the turn", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 10000 });
  const calls = [];
  let rejectDraft = true;
  const feedback = createTurnFeedback({
    owner: ADMIN_OWNER, threadId: 17, messageId: 23,
    call: async (method, body, signal) => {
      calls.push({ method, body, signal });
      if (method === "sendMessageDraft" && rejectDraft) {
        rejectDraft = false;
        return { ok: false, status: 429, retryAfter: 2 };
      }
      return { ok: true };
    },
  });
  const tick = async (ms) => {
    await new Promise(setImmediate);
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
  const drafts = () => calls.filter((c) => c.method === "sendMessageDraft");
  const reactions = () => calls.filter((c) => c.method === "setMessageReaction")
    .map((c) => c.body.reaction[0].emoji);

  feedback.writing("пер");
  feedback.writing("первая");
  feedback.writing("первая строка\nMEDIA: /tmp/private.png");
  await tick(1900);
  assert.equal(drafts().length, 1);
  await tick(100);
  assert.deepEqual(drafts().map((c) => c.body.text), ["пер", "первая строка"]);
  assert.equal(drafts()[0].body.draft_id, drafts()[1].body.draft_id);
  feedback.tool();
  await tick(1100);
  assert.deepEqual(reactions(), ["👀", "✍", "👨‍💻"]);

  feedback.writing("аб😀" + "я".repeat(4094));
  await tick(950);
  assert.ok(drafts().at(-1).body.text.isWellFormed());
  assert.equal(drafts().at(-1).body.text, "…" + "я".repeat(4094));
  assert.equal(calls.filter((c) => c.method === "sendChatAction").length, 2);

  feedback.writing("отложенный черновик");
  feedback.finish("aborted");
  assert.ok(calls.find((c) => c.method === "sendChatAction").signal.aborted);
  await tick(5000);
  assert.equal(reactions().at(-1), "😴");
  assert.ok(!drafts().some((c) => c.body.text === "отложенный черновик"));
  const afterStop = calls.length;
  await tick(10000);
  assert.equal(calls.length, afterStop);
});

test("Telegram shows thinking before the first token and settles an outstanding draft before delivery", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const drafts = [];
  let release;
  const feedback = createTurnFeedback({
    owner: ADMIN_OWNER, threadId: 19,
    call: async (method, body) => {
      if (method !== "sendMessageDraft") return { ok: true };
      drafts.push(body);
      if (!body.text) return { ok: false, status: 400 };
      return new Promise((resolve) => { release = () => resolve({ ok: true }); });
    },
  });
  t.mock.timers.tick(1600);
  await new Promise(setImmediate);
  assert.equal(drafts[0].text, "");
  feedback.writing("начало");
  t.mock.timers.tick(1000);
  await new Promise(setImmediate);
  assert.equal(drafts[1].text, "начало");
  assert.equal(drafts[1].draft_id, drafts[0].draft_id);
  feedback.writing("новая версия");
  let settled = false;
  const done = feedback.finish("complete").then(() => { settled = true; });
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.equal(settled, false);
  release();
  await done;
  assert.equal(drafts.length, 2);
});

test("5. Full HTTP + SSE + Bi-directional Telegram + Capability Gating integration", async () => {
  const tmp = makeTempDir("amadeus-srv-");
  const tgCalls = [];
  let nextTgMsgId = 100;

  const mockFetch = async (url, init) => {
    const method = String(url).split("/").pop();
    const body = init?.body ? JSON.parse(init.body) : {};
    tgCalls.push({ method, body });
    if (method === "sendMessageDraft" && tgCalls.some((c) => c.method === "setMessageReaction")) {
      return Response.json({ ok: false, description: "drafts unavailable" }, { status: 400 });
    }
    if (method === "createForumTopic") {
      return new Response(JSON.stringify({ ok: true, result: { message_thread_id: 4242 } }), { status: 200 });
    }
    if (method === "sendMessage") {
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++nextTgMsgId } }), { status: 200 });
    }
    if (method === "editForumTopic" || method === "deleteMessage" || method === "sendChatAction") {
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  };

  let codexTurnTrigger = null;
  let rolloutTimestamp = 0;
  const mockCodexEngine = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [
      {
        id: "openai/gpt-6.2-astra",
        shortId: "gpt-6.2-astra",
        name: "GPT-6.2 Astra",
        provider: "openai",
        engine: "codex",
        reasoning: true,
        thinkingOptions: ["low", "medium", "high"],
        isDefault: true,
      },
    ],
    getRateLimits: async () => ({
      ok: true,
      updatedAt: Date.now(),
      providers: [{ provider: "openai", displayName: "Codex", plan: "pro", windows: [{ label: "7д", usedPercent: 10, remainingPercent: 90, resetAt: Date.now() + 3600_000 }] }],
    }),
    readContextUsage: async () => ({ contextUsed: 1199, contextLimit: 128000, reportedAt: rolloutTimestamp }),
    runTurn: async ({ text, onThreadReady, onDelta, onTokenUsage, onSteps, compact }) => {
      if (compact) {
        await codexTurnTrigger?.();
        onTokenUsage({ contextUsed: 240, contextLimit: 128000 });
        return { status: "complete" };
      }
      onThreadReady?.({ engineThreadId: "thr_codex_1", engineCwd: tmp });
      if (codexTurnTrigger) {
        onSteps([{ title: "Проверка", status: "in_progress" }]);
        await codexTurnTrigger();
        onSteps([{ title: "Проверка", status: "done" }]);
      }
      onDelta?.("Привет! ");
      onDelta?.(`Привет! Ответ на: ${text}`);
      onTokenUsage?.({ contextUsed: 1200, contextLimit: 128000, inputTokens: 200, outputTokens: 50 });
      return {
        status: "complete",
        text: `Привет! Ответ на: ${text}`,
        engineThreadId: "thr_codex_1",
        engineTurnId: "turn_codex_1",
        tools: ["bash: ls"],
        execs: [{ command: "ls", cwd: tmp, exitCode: 0, output: "README.md" }],
        diffs: [],
        generatedPaths: [],
      };
    },
    abortTurn: async () => true,
    answerQuestion: async () => ({ ok: true, mode: "rpc" }),
    forkSession: async () => ({ engineThreadId: "thr_codex_forked" }),
    rewindSession: async () => ({ ok: true, resetThread: false }),
    compactSession: async () => ({ ok: true }),
    shutdownAll: () => {},
  };

  const mockAgyEngine = {
    name: "agy",
    isAvailable: () => true,
    listModels: async () => [
      {
        id: "agy/gemini-4-carbon",
        shortId: "agy:gemini-4-carbon",
        name: "AGY · Gemini 4 Carbon",
        provider: "agy",
        engine: "agy",
        reasoning: true,
        thinkingOptions: ["low", "medium", "high"],
      },
    ],
    getRateLimits: async () => ({
      ok: true,
      updatedAt: Date.now(),
      items: [{ group: "Gemini", label: "Carbon", remainingPercent: 92, usedPercent: 8, resetAt: 0 }],
    }),
    readContextUsage: async () => ({ contextUsed: 420, contextLimit: 1000 }),
    runTurn: async ({ text, onThreadReady, onDelta, onTokenUsage, compact }) => {
      if (compact) return { status: "complete" };
      onThreadReady?.({ engineThreadId: "acp_sess_1", engineCwd: tmp });
      onTokenUsage({ contextUsed: 420, contextLimit: 1000 });
      onDelta?.(`AGY ответ: ${text}`);
      return {
        status: "complete",
        text: `AGY ответ: ${text}`,
        engineThreadId: "acp_sess_1",
        engineTurnId: "",
        tools: [],
        execs: [],
        diffs: [],
        generatedPaths: [],
      };
    },
    abortTurn: async () => true,
    answerQuestion: async () => ({ ok: true, mode: "rpc" }),
    shutdownAll: () => {},
  };

  const adminMetaPath = path.join(tmp, "admin-users.json");
  fs.writeFileSync(adminMetaPath, JSON.stringify({ [ADMIN_OWNER]: { agy: true } }));

  const { server, shutdown, chatOrchestrator, pcWorkspaceProxy, db } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    openclawDir: tmp,
    dbPath: path.join(tmp, "amadeus.db"),
    adminMetaPath,
    selfChatPath: path.join(tmp, "self-chat.json"),
    projectsPath: path.join(tmp, "projects.json"),
    artifactsPath: path.join(tmp, "artifacts.json"),
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [], requests: [] }),
    vmOpts: { userBase: path.join(tmp, "user-repos") },
    codexEngine: mockCodexEngine,
    agyEngine: mockAgyEngine,
    fetchImpl: mockFetch,
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    const limits = await apiCall(port, "GET", "/app/api/limits?source=personal");
    assert.equal(limits.status, 200);
    assert.equal(limits.data.tts, null);

    // A. Create Codex session (auto-creates Telegram topic 4242!)
    const created = await apiCall(port, "POST", "/app/api/sessions", {
      body: { title: "", engine: "codex" },
    });
    assert.equal(created.status, 200);
    assert.equal(created.data.telegramCreated, true);
    const codexKey = created.data.session.key;
    assert.equal(created.data.session.title, "новый диалог");
    assert.equal(created.data.session.tgThreadId, 4242);
    assert.equal(created.data.session.capabilities.rewind, true);
    const listedChat = async () => {
      const list = await apiCall(port, "GET", "/app/api/sessions");
      return list.data.sessions.find(session => session.key === codexKey);
    };
    assert.deepEqual(sessionIndicator(await listedChat()), { text: "○", color: PALETTE.dim });
    // Empty dialog marked unread can be cleared with entryId: ""
    assert.equal((await apiCall(port, "POST", "/app/api/sessions/patch", {
      body: { sessionKey: codexKey, unread: true },
    })).data.session.unread, true);
    assert.equal((await apiCall(port, "POST", "/app/api/sessions/read", {
      body: { sessionKey: codexKey, entryId: "" },
    })).data.cleared, true);
    assert.equal((await listedChat()).unread, false);

    assert.equal((await listedChat()).contextUsed, null);
    const context = (key, verify = false, owner = ADMIN_OWNER) =>
      apiCall(port, "GET", `/app/api/sessions/context?key=${encodeURIComponent(key)}&verify=${Number(verify)}`, { owner });
    assert.equal((await context(codexKey)).data.contextUsed, 0);
    assert.equal((await context(codexKey, true, USER_OWNER)).status, 404);
    const compactChat = key => apiCall(port, "POST", "/app/api/sessions/compact", { body: { sessionKey: key } });
    assert.equal((await compactChat(codexKey)).status, 409);

    // B. Hold turn mid-flight and verify /history IMMEDIATELY shows user message & hasActiveRun=true!
    let releaseTurn;
    codexTurnTrigger = () => new Promise((r) => { releaseTurn = r; });

    const sent = await apiCall(port, "POST", "/app/api/sessions/send", {
      body: { sessionKey: codexKey, message: "Проверка мгновенной записи" },
    });
    assert.equal(sent.status, 200);
    assert.ok(sent.data.runId);
    assert.ok(sent.data.entryId);

    const midHist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(codexKey)}`);
    assert.equal(midHist.status, 200);
    assert.equal(midHist.data.hasActiveRun, true);
    assert.equal((await context(codexKey, true)).data.contextUsed, null);
    const working = await listedChat();
    assert.equal(working.lastTurnStatus, "streaming");
    assert.deepEqual(sessionIndicator(working, { isWorking: working.hasActiveRun, blinkOn: true }),
      { text: "●", color: PALETTE.amber });
    assert.equal(midHist.data.messages.length, 1);
    assert.equal(working.title, "новый диалог");
    const titleToken = pcWorkspaceProxy.mintToken({
      owner: ADMIN_OWNER, purpose: "legacy-chat", sessionKey: codexKey,
    });
    const suggest = async title => {
      const response = await fetch(`http://127.0.0.1:${port}/internal/legacy-chat`, {
        method: "POST", headers: { Authorization: "Bearer " + titleToken, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "suggest_chat_title", title }),
      });
      assert.equal(response.status, 200);
      return (await response.json()).applied;
    };
    assert.equal(await suggest("  "), false);
    assert.equal(await suggest("Сохранение   сообщений"), true);
    assert.equal(await suggest("Второе название"), false);
    assert.equal((await listedChat()).title, "Сохранение сообщений");
    assert.ok(tgCalls.some(({ method, body }) => method === "editForumTopic"
      && body.message_thread_id === 4242 && body.name === "Сохранение сообщений"));

    const unnamed = db.createSession(ADMIN_OWNER, { engine: "agy", engineThreadId: "title-thread" });
    const nativeTitle = (owner, engine) => chatOrchestrator.handleEngineTitle(engine, owner, "title-thread", "Тест заголовка");
    assert.equal(nativeTitle(USER_OWNER, "agy"), false);
    assert.equal(nativeTitle(ADMIN_OWNER, "codex"), false);
    assert.equal(nativeTitle(ADMIN_OWNER, "agy"), true);
    assert.equal(db.getSession(unnamed.key, ADMIN_OWNER).title, "Тест заголовка");
    db.patchSession(unnamed.key, ADMIN_OWNER, { title: "новый диалог" });
    assert.equal(nativeTitle(ADMIN_OWNER, "agy"), false);
    assert.equal(db.getSession(unnamed.key, ADMIN_OWNER).title, "новый диалог");
    assert.equal(midHist.data.messages[0].text, "Проверка мгновенной записи");

    const activeCheck = await apiCall(port, "GET", "/internal/active-runs", { internalOnly: true });
    assert.equal(activeCheck.data.totalActive, 1);

    assert.ok(tgCalls.some(({ method, body }) => method === "sendChatAction"
      && body.chat_id === Number(ADMIN_OWNER) && body.message_thread_id === 4242 && body.action === "typing"));

    releaseTurn();
    codexTurnTrigger = null;

    // Wait for background turn & TG mirror to settle
    await new Promise((r) => setTimeout(r, 120));

    const doneHist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(codexKey)}`);
    assert.equal(doneHist.data.hasActiveRun, false);
    assert.equal(doneHist.data.messages.length, 2);
    assert.deepEqual(doneHist.data.messages[1].steps, [{ title: "Проверка", status: "done" }]);
    assert.equal(doneHist.data.messages[0].steps, undefined);
    assert.equal(doneHist.data.messages[1].text, "Привет! Ответ на: Проверка мгновенной записи");

    const readEntry = entryId => apiCall(port, "POST", "/app/api/sessions/read", {
      body: { sessionKey: codexKey, entryId },
    });
    assert.deepEqual(sessionIndicator(await listedChat()), { text: "●", color: PALETTE.green });
    assert.equal((await readEntry(doneHist.data.messages[0].entryId)).data.cleared, false);
    assert.deepEqual(sessionIndicator(await listedChat()), { text: "●", color: PALETTE.green });
    assert.equal((await readEntry(doneHist.data.messages[1].entryId)).data.cleared, true);
    const read = await listedChat();
    assert.deepEqual(sessionIndicator(read), { text: "○", color: PALETTE.dim });
    assert.deepEqual(sessionIndicator({ ...read, pinned: true }), { text: "☆", color: PALETTE.dim });
    assert.deepEqual(sessionIndicator({ ...read, pinned: true, unread: true }), { text: "★", color: PALETTE.green });

    // Manual mark unread/read via /app/api/sessions/patch (without bumping updatedAt)
    const markedUnread = await apiCall(port, "POST", "/app/api/sessions/patch", {
      body: { sessionKey: codexKey, unread: true },
    });
    assert.equal(markedUnread.status, 200);
    assert.equal(markedUnread.data.session.unread, true);
    assert.equal(markedUnread.data.session.updatedAt, read.updatedAt);
    assert.deepEqual(sessionIndicator(await listedChat()), { text: "●", color: PALETTE.green });
    // Empty entryId must NOT clear unread on a non-empty dialog
    assert.equal((await readEntry("")).data.cleared, false);
    assert.equal((await listedChat()).unread, true);
    // Manual mark read via /app/api/sessions/patch
    const markedRead = await apiCall(port, "POST", "/app/api/sessions/patch", {
      body: { sessionKey: codexKey, unread: false },
    });
    assert.equal(markedRead.status, 200);
    assert.equal(markedRead.data.session.unread, false);
    assert.equal((await listedChat()).unread, false);

    // Verify outbound TG echo + assistant reply were sent & linked
    const sendMsgCalls = tgCalls.filter((c) => c.method === "sendMessage");
    const firstDraft = tgCalls.find(({ method }) => method === "sendMessageDraft");
    assert.ok(firstDraft.body.draft_id > 0);
    assert.equal(firstDraft.body.text, "Привет!");
    assert.equal(firstDraft.body.message_thread_id, 4242);
    assert.ok(tgCalls.indexOf(firstDraft) < tgCalls.indexOf(sendMsgCalls[1]));
    assert.equal(sendMsgCalls.length, 2);
    assert.match(sendMsgCalls[0].body.text, /💻 Из Amadeus:/);
    assert.match(sendMsgCalls[1].body.text, /Привет! Ответ на:/);

    // Manual telegram-sync should see 0 unsynced messages (zero duplicates!)
    const reSync = await apiCall(port, "POST", "/app/api/sessions/telegram-sync", {
      body: { sessionKey: codexKey },
    });
    assert.equal(reSync.data.syncedCount, 0);
    assert.equal(reSync.data.mode, "up_to_date");

    // C. Inbound Telegram message into topic 4242 -> claimed, deduplicated, answered!
    const inbound1 = await apiCall(port, "POST", "/internal/telegram/inbound", {
      internalOnly: true,
      body: {
        owner: ADMIN_OWNER,
        threadId: 4242,
        text: "Вопрос из Телеграма",
        messageId: 7777,
      },
    });
    assert.equal(inbound1.data.claimed, true);
    await new Promise((r) => setTimeout(r, 120));

    const receivedReaction = tgCalls.find(({ method }) => method === "setMessageReaction");
    assert.deepEqual(receivedReaction?.body, {
      chat_id: Number(ADMIN_OWNER), message_id: 7777, reaction: [{ type: "emoji", emoji: "👀" }],
    });

    // Duplicate webhook/update with same messageId=7777 is ignored!
    const inboundDup = await apiCall(port, "POST", "/internal/telegram/inbound", {
      internalOnly: true,
      body: {
        owner: ADMIN_OWNER,
        threadId: 4242,
        text: "Вопрос из Телеграма",
        messageId: 7777,
      },
    });
    assert.equal(inboundDup.data.deduplicated, true);

    const afterTgHist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(codexKey)}`);
    assert.equal(afterTgHist.data.messages.length, 4);
    assert.equal(tgCalls.filter((c) => c.method === "sendMessage" && c.body.text ===
      "Привет! Ответ на: Вопрос из Телеграма").length, 1);

    // Acceptance is only the start. Persist a single technical result after the engine finishes.
    assert.equal((await context(codexKey)).data.contextUsed, 1200);
    assert.equal((await context(codexKey, true)).data.contextUsed, 1199);
    const gate = Promise.withResolvers();
    codexTurnTrigger = () => gate.promise;
    assert.equal((await compactChat(codexKey)).status, 200);
    assert.equal((await compactChat(codexKey)).status, 409);
    assert.equal((await context(codexKey, true)).data.contextUsed, null);
    gate.resolve();
    codexTurnTrigger = null;
    const compactHistory = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(codexKey)}`);
    const note = compactHistory.data.messages.at(-1);
    assert.equal(note.kind, "compaction");
    assert.equal(note.role, "system");
    assert.match(note.text.replace(/\s/g, ""), /до:1199ток.→после:240ток./);
    assert.equal(compactHistory.data.messages.length, 5);
    assert.equal((await listedChat()).contextUsed, 240);
    assert.ok((await listedChat()).contextMeasuredAt > 0);
    codexTurnTrigger = () => { throw new Error("test compact failure"); };
    assert.equal((await compactChat(codexKey)).status, 200);
    codexTurnTrigger = null;
    const failedHistory = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(codexKey)}`);
    const failure = failedHistory.data.messages.at(-1);
    assert.equal(failure.status, "error");
    assert.equal(failure.kind, "compaction");
    assert.match(failure.text, /не удалось сжать контекст/);
    assert.equal((await listedChat()).contextUsed, 240);

    // D. AGY session enforces capability gating (no destructive rewind/fork)
    const agyCreated = await apiCall(port, "POST", "/app/api/sessions", {
      body: { title: "AGY тест", engine: "agy", mirrorTelegram: false },
    });
    assert.equal(agyCreated.status, 200);
    const agyKey = agyCreated.data.session.key;
    assert.equal(agyCreated.data.session.capabilities.rewind, false);
    assert.equal(agyCreated.data.session.capabilities.fork, false);

    const agySend = await apiCall(port, "POST", "/app/api/sessions/send", {
      body: { sessionKey: agyKey, message: "Привет Карбон" },
    });
    assert.equal(agySend.status, 200);
    await new Promise((r) => setTimeout(r, 100));

    assert.equal((await compactChat(agyKey)).status, 200);
    const agyHistory = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(agyKey)}`);
    assert.match(agyHistory.data.messages.at(-1).text, /до: 420 ток. → после: нет замера/);
    const sessionsAfter = await apiCall(port, "GET", "/app/api/sessions");
    const agySession = sessionsAfter.data.sessions.find(s => s.key === agyKey);
    assert.equal(agySession.title, "AGY тест");
    assert.equal(agySession.contextUsed, null);

    const agyRewindAttempt = await apiCall(port, "POST", "/app/api/sessions/rewind", {
      body: { sessionKey: agyKey, entryId: agySend.data.entryId },
    });
    assert.equal(agyRewindAttempt.status, 400);

    // A buffered rollout from before a model change must not resurrect its counter.
    rolloutTimestamp = 1;
    const changedModel = await apiCall(port, "POST", "/app/api/sessions/patch", {
      body: { sessionKey: codexKey, model: "openai/another-model" },
    });
    assert.equal(changedModel.status, 200);
    assert.equal((await context(codexKey, true)).data.contextUsed, null);

    // E. Codex native fork & rewind work cleanly (and delete rewound TG messages!)
    const codexFork = await apiCall(port, "POST", "/app/api/sessions/fork", {
      body: { sessionKey: codexKey, entryId: sent.data.entryId, title: "Ветка Codex" },
    });
    assert.equal(codexFork.status, 200);
    assert.equal(codexFork.data.editorText, "Проверка мгновенной записи");

    const codexRewind = await apiCall(port, "POST", "/app/api/sessions/rewind", {
      body: { sessionKey: codexKey, entryId: sent.data.entryId },
    });
    assert.equal(codexRewind.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(tgCalls.some((c) => c.method === "deleteMessage"));

    // Introductions follow the dialog across moves, but only reach the engine once per group.
    const post = async (route, body) => {
      const response = await apiCall(port, "POST", "/app/api/" + route, { body });
      assert.equal(response.status, 200);
      return response.data;
    };
    const firstGroup = (await post("projects", { name: "one", introWords: "first intro" })).project.id;
    const secondGroup = (await post("projects", { name: "two" })).project.id;
    await post("projects/patch", { id: secondGroup, introWords: "second intro" });
    const newDialog = async options => (await post("sessions", {
      projectId: firstGroup, mirrorTelegram: false, ...options,
    })).session.key;
    const checkPrompt = async (sessionKey, intro = "") => {
      await post("sessions/send", { sessionKey, message: "question" });
      const hist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sessionKey)}`);
      assert.equal(hist.data.messages.at(-2).text, "question");
      assert.equal(hist.data.messages.at(-1).text, "Привет! Ответ на: " + intro + "question");
    };
    const visiting = await newDialog({});
    await checkPrompt(visiting, "first intro\n\n");
    await checkPrompt(visiting);
    await post("sessions/move", { sessionKey: visiting, projectId: secondGroup });
    await checkPrompt(visiting, "second intro\n\n");
    await post("sessions/move", { sessionKey: visiting, projectId: firstGroup });
    await checkPrompt(visiting);
    await checkPrompt(await newDialog({ readIntroWords: false }));
    await post("projects/patch", { id: firstGroup, introWords: "  " });
    const emptyGroupVisitor = await newDialog({});
    await checkPrompt(emptyGroupVisitor);
    await post("projects/patch", { id: firstGroup, introWords: "added later" });
    await checkPrompt(emptyGroupVisitor);

    // F. Cross-owner isolation check
    const crossRead = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(agyKey)}`, {
      owner: USER_OWNER,
    });
    assert.equal(crossRead.status, 404);

    // G. Per-owner help seen tracking in DB (/app/api/me + POST /app/api/help/seen)
    const meBefore = await apiCall(port, "GET", "/app/api/me");
    assert.equal(meBefore.status, 200);
    assert.equal(meBefore.data.helpSeenId, 0);
    const mark4 = await apiCall(port, "POST", "/app/api/help/seen", { body: { seenId: 4 } });
    assert.equal(mark4.status, 200);
    assert.equal(mark4.data.helpSeenId, 4);
    const markOlder = await apiCall(port, "POST", "/app/api/help/seen", { body: { seenId: 2 } });
    assert.equal(markOlder.status, 200);
    assert.equal(markOlder.data.helpSeenId, 4);
    const meAfter = await apiCall(port, "GET", "/app/api/me");
    assert.equal(meAfter.data.helpSeenId, 4);
    const otherMe = await apiCall(port, "GET", "/app/api/me", { owner: USER_OWNER });
    assert.equal(otherMe.status, 200);
    assert.equal(otherMe.data.helpSeenId, 0);
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("6. Legacy v2 read-only dialogs, MCP read_legacy_chat tool, and per-chat server drafts", async () => {
  const tmp = makeTempDir("amadeus-legacy-drafts-");
  const v2DataDir = path.join(tmp, "v2-data");
  const ocDir = path.join(tmp, "openclaw");
  fs.mkdirSync(v2DataDir, { recursive: true });
  fs.mkdirSync(path.join(ocDir, "agents", "main", "agent"), { recursive: true });
  fs.mkdirSync(path.join(ocDir, "state"), { recursive: true });

  // Seed archived AGY session for ADMIN_OWNER + archived OpenClaw session for USER_OWNER
  fs.writeFileSync(
    path.join(v2DataDir, "agy-sessions.json"),
    JSON.stringify({
      sessions: {
        "agy:332387588:old1": {
          owner: ADMIN_OWNER,
          title: "Архивный план рефакторинга",
          model: "agy/gemini-4-carbon",
          thinkingLevel: "high",
          conversationId: "conv-legacy-1",
          createdAt: 1701000000000,
          updatedAt: 1701000009000,
          messages: [
            { entryId: "lm1", role: "user", text: "Какой порт у amadeus-chat-api?", timestamp: 1701000001000 },
            { entryId: "lm2", role: "assistant", text: "Сервис слушает порт 24785.", tools: ["read_file"], timestamp: 1701000005000 },
          ],
        },
      },
    })
  );

  const ocAgentDb = new DatabaseSync(path.join(ocDir, "agents", "main", "agent", "openclaw-agent.sqlite"));
  ocAgentDb.exec(`
    CREATE TABLE session_nodes (
      session_key TEXT PRIMARY KEY,
      current_session_id TEXT NOT NULL,
      entry_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      created_at INTEGER,
      owner_actor_id TEXT,
      project_id TEXT,
      label TEXT,
      display_name TEXT
    );
    CREATE TABLE session_windows (
      session_id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      model TEXT
    );
    CREATE TABLE transcript_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_json TEXT,
      event_zstd BLOB,
      message_role TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, seq)
    );
  `);
  const userOcKey = `agent:main:telegram:direct:${USER_OWNER}:thread:${USER_OWNER}:99`;
  ocAgentDb
    .prepare(
      `INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at, created_at, owner_actor_id, label)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(userOcKey, "win_u99", JSON.stringify({ model: "gpt-6.2" }), 1701000020000, 1701000010000, USER_OWNER, "Секретный чат юзера");
  ocAgentDb
    .prepare(`INSERT INTO session_windows (session_id, session_key, created_at, updated_at, model) VALUES (?, ?, ?, ?, ?)`)
    .run("win_u99", userOcKey, 1701000010000, 1701000020000, "gpt-6.2");
  ocAgentDb
    .prepare(`INSERT INTO transcript_events (session_id, seq, event_json, message_role, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run("win_u99", 1, JSON.stringify({ role: "user", content: [{ type: "text", text: "Привет из v2 OpenClaw" }] }), "user", 1701000011000);
  ocAgentDb
    .prepare(`INSERT INTO transcript_events (session_id, seq, event_json, message_role, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(
      "win_u99",
      2,
      JSON.stringify({
        role: "assistant",
        content: [{ type: "toolCall", id: "tc1", name: "exec", arguments: { command: "pwd" } }],
      }),
      "assistant",
      1701000015000
    );
  ocAgentDb
    .prepare(`INSERT INTO transcript_events (session_id, seq, event_json, message_role, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(
      "win_u99",
      3,
      JSON.stringify({
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "exec",
        content: [{ type: "text", text: "/home/user" }],
        details: { exitCode: 0 },
      }),
      "toolResult",
      1701000016000
    );
  ocAgentDb
    .prepare(`INSERT INTO transcript_events (session_id, seq, event_json, message_role, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run("win_u99", 4, JSON.stringify({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Текущая папка /home/user" }] }), "assistant", 1701000019000);
  ocAgentDb.close();

  const archiveDbPath = path.join(tmp, "amadeus-legacy-archive.db");
  runLegacyArchive({
    archiveDbPath,
    dataDir: v2DataDir,
    openclawDir: ocDir,
    openclawConfig: makeOpenClawConfig(),
  });

  const mcpSpecsBySession = new Map();
  const optionalModels = Array.from({ length: 12 }, (_, i) => ({
    id: `openai/example-${i}`, shortId: `example-${i}`, name: `Example ${i}`, engine: "codex",
  }));
  const mockCodexEngine = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [
      { id: "openai/gpt-6.2-astra", shortId: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai", engine: "codex", thinkingOptions: ["medium"], isDefault: true },
      ...optionalModels,
    ],
    getRateLimits: async () => ({ ok: true, updatedAt: Date.now(), providers: [] }),
    runTurn: async ({ session, text, workspaceEnv, onThreadReady }) => {
      onThreadReady?.({ engineThreadId: "thr_mcp_test", engineCwd: tmp });
      if (session?.key && workspaceEnv?.mcpAmadeus) {
        mcpSpecsBySession.set(session.key, workspaceEnv.mcpAmadeus);
      }
      return {
        status: "complete",
        text: `Проверил: ${text}`,
        engineThreadId: "thr_mcp_test",
        engineTurnId: "turn_mcp_1",
        tools: [],
        execs: [],
        diffs: [],
        generatedPaths: [],
      };
    },
    abortTurn: async () => true,
    answerQuestion: async () => ({ ok: true }),
    forkSession: async () => ({ engineThreadId: "thr_f" }),
    rewindSession: async () => ({ ok: true, resetThread: false }),
    compactSession: async () => ({ ok: true }),
    shutdownAll: () => {},
  };

  const { server, pcWorkspaceProxy, chatOrchestrator, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    openclawDir: ocDir,
    dbPath: path.join(tmp, "amadeus.db"),
    legacyArchiveDbPath: archiveDbPath,
    adminMetaPath: path.join(tmp, "admin-users.json"),
    selfChatPath: path.join(tmp, "self-chat.json"),
    projectsPath: path.join(tmp, "projects.json"),
    artifactsPath: path.join(tmp, "artifacts.json"),
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [], requests: [] }),
    vmOpts: { userBase: path.join(tmp, "user-repos") },
    codexEngine: mockCodexEngine,
    agyEngine: { name: "agy", isAvailable: () => true, listModels: async () => [{ id: "agy/example", name: "Example" }] },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1, message_thread_id: 999 } }), { status: 200 }),
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    // 1. Both owners see ONLY their own archived v2 sessions with legacy=true and copyable snippet
    const adminSessionsRes = await apiCall(port, "GET", "/app/api/sessions", { owner: ADMIN_OWNER });
    assert.equal(adminSessionsRes.status, 200);
    const adminLegacy = adminSessionsRes.data.sessions.find((s) => s.legacy);
    assert.ok(adminLegacy, "Admin should see archived AGY session");
    assert.equal(adminLegacy.title, "Архивный план рефакторинга");
    assert.match(adminLegacy.legacySnippet, /^amadeus:\/\/legacy\/leg_[a-f0-9]{10}$/);

    const userSessionsRes = await apiCall(port, "GET", "/app/api/sessions", { owner: USER_OWNER });
    const userLegacy = userSessionsRes.data.sessions.find((s) => s.legacy);
    assert.ok(userLegacy, "User should see archived OpenClaw session");
    assert.equal(userLegacy.title, "Секретный чат юзера");
    assert.equal(adminLegacy.lastTurnStatus, null);
    assert.equal(userLegacy.lastTurnStatus, "complete");
    assert.deepEqual(sessionIndicator(userLegacy), { text: "○", color: PALETTE.dim });
    assert.ok(!adminSessionsRes.data.sessions.some((s) => s.key === userLegacy.key));

    // 2. History reconstructs both AGY and merged OpenClaw tool+text turns cleanly
    const adminHist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(adminLegacy.key)}`, { owner: ADMIN_OWNER });
    assert.equal(adminHist.status, 200);
    assert.equal(adminHist.data.legacy, true);
    assert.equal(adminHist.data.messages.length, 2);
    assert.equal(adminHist.data.messages[1].text, "Сервис слушает порт 24785.");

    const userHist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(userLegacy.key)}`, { owner: USER_OWNER });
    assert.equal(userHist.status, 200);
    assert.equal(userHist.data.messages.length, 2);
    assert.equal(userHist.data.messages[1].text, "Текущая папка /home/user");
    assert.equal(userHist.data.messages[1].execs.length, 1);
    assert.equal(userHist.data.messages[1].execs[0].cmd, "pwd");

    // 3. Legacy session rejects /send with 400, supports rename/pin override, and hides on /delete without mutating archive DB
    const legacySend = await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER,
      body: { sessionKey: adminLegacy.key, message: "Нельзя писать в архив" },
    });
    assert.equal(legacySend.status, 400);

    const legacyPatch = await apiCall(port, "POST", "/app/api/sessions/patch", {
      owner: ADMIN_OWNER,
      body: { sessionKey: adminLegacy.key, title: "Переименованный архив", pinned: true },
    });
    assert.equal(legacyPatch.status, 200);
    assert.equal(legacyPatch.data.session.title, "Переименованный архив");
    assert.equal(legacyPatch.data.session.pinned, true);

    const project = (await apiCall(port, "POST", "/app/api/projects", { owner: ADMIN_OWNER,
      body: { name: "agent project", defaults: { model: "openai/example-2", mirrorTelegram: false } },
    })).data.project;
    // 4. Create two v3 chats + test per-chat server drafts isolation, switching, and auto-clear on send
    const c1 = await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "Чат А", engine: "codex", projectId: project.id, model: "example-3", mirrorTelegram: false },
    });
    const c2 = await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "Чат Б", engine: "codex", mirrorTelegram: false },
    });
    const keyA = c1.data.session.key;
    const keyB = c2.data.session.key;
    const selfKey = `self:${ADMIN_OWNER}`;

    await apiCall(port, "POST", "/app/api/sessions/draft", {
      owner: ADMIN_OWNER,
      body: { sessionKey: keyA, draftText: "Недописанная мысль в чате А", clientId: "tab1" },
    });
    await apiCall(port, "POST", "/app/api/sessions/draft", {
      owner: ADMIN_OWNER,
      body: { sessionKey: keyB, draftText: "Другой черновик для Б", clientId: "tab1" },
    });
    await apiCall(port, "POST", "/app/api/sessions/draft", {
      owner: ADMIN_OWNER,
      body: { sessionKey: selfKey, draftText: "Черновик в самочате", clientId: "tab1" },
    });

    const listWithDrafts = await apiCall(port, "GET", "/app/api/sessions", { owner: ADMIN_OWNER });
    assert.equal(listWithDrafts.data.drafts[keyA], "Недописанная мысль в чате А");
    assert.equal(listWithDrafts.data.drafts[keyB], "Другой черновик для Б");
    assert.equal(listWithDrafts.data.drafts[selfKey], "Черновик в самочате");

    const userDraftsCheck = await apiCall(port, "GET", "/app/api/sessions", { owner: USER_OWNER });
    assert.deepEqual(userDraftsCheck.data.drafts, {});

    const histA = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(keyA)}`, { owner: ADMIN_OWNER });
    assert.equal(histA.data.draftText, "Недописанная мысль в чате А");

    // Sending in Chat A clears Chat A's draft on server while preserving Chat B and self-chat drafts!
    await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER,
      body: { sessionKey: keyA, message: "Недописанная мысль в чате А" },
    });
    await new Promise((r) => setTimeout(r, 100));

    const afterSendDrafts = await apiCall(port, "GET", "/app/api/sessions", { owner: ADMIN_OWNER });
    assert.equal(afterSendDrafts.data.drafts[keyA] || "", "");
    assert.equal(afterSendDrafts.data.drafts[keyB], "Другой черновик для Б");
    assert.equal(afterSendDrafts.data.drafts[selfKey], "Черновик в самочате");

    // 4b. Create a neighbor dialog cloning settings + initialDraft ("Прочти этот диалог: *ссылка*\n")
    const chatARef = c1.data.session.chatRef;
    assert.match(chatARef, /^amadeus:\/\/chat\/[a-f0-9]{16}$/);
    const neighborCreated = await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: {
        title: "Чат А - вопрос",
        parentKey: keyA,
        engine: "codex",
        model: "openai/gpt-6.2-astra",
        thinkingLevel: "medium",
        readOnly: true,
        autoApprove: true,
        mirrorTelegram: false,
        initialDraft: `Прочти этот диалог: ${chatARef}\n`,
      },
    });
    assert.equal(neighborCreated.status, 200);
    assert.equal(neighborCreated.data.session.title, "Чат А - вопрос");
    assert.equal(neighborCreated.data.session.readOnly, true);
    assert.equal(neighborCreated.data.session.autoApprove, true);
    assert.equal(neighborCreated.data.draftText, `Прочти этот диалог: ${chatARef}\n`);
    const neighborHist = await apiCall(
      port,
      "GET",
      `/app/api/sessions/history?key=${encodeURIComponent(neighborCreated.data.session.key)}`,
      { owner: ADMIN_OWNER }
    );
    assert.equal(neighborHist.data.draftText, `Прочти этот диалог: ${chatARef}\n`);

    const userV3 = await apiCall(port, "POST", "/app/api/sessions", {
      owner: USER_OWNER,
      body: { title: "Личный v3 чат юзера", engine: "codex", mirrorTelegram: false },
    });

    // 5. End-to-end stdio MCP `amadeus-pc-mcp.mjs` test with real workspaceEnv.mcpAmadeus spec for Chat A!
    const specA = mcpSpecsBySession.get(keyA);
    assert.ok(specA?.envMap?.AMADEUS_LEGACY_TOKEN, "resolveExecutionWorkspace should inject mcpAmadeus with legacy-chat token");
    assert.equal(pcWorkspaceProxy.verifyAuthHeader(`Bearer ${specA.envMap.AMADEUS_LEGACY_TOKEN}`), null);
    const liveTokenA = pcWorkspaceProxy.mintToken({ owner: ADMIN_OWNER, sessionKey: keyA, purpose: "legacy-chat" });
    const callMcp = (requests) =>
      new Promise((resolve, reject) => {
        const proc = spawn(specA.command, specA.args, {
          env: {
            ...process.env,
            ...specA.envMap,
            AMADEUS_LEGACY_TOKEN: liveTokenA,
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        const lines = [];
        let outBuf = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk) => {
          outBuf += chunk;
          let nl;
          while ((nl = outBuf.indexOf("\n")) !== -1) {
            const line = outBuf.slice(0, nl).trim();
            outBuf = outBuf.slice(nl + 1);
            if (line) lines.push(JSON.parse(line));
          }
        });
        proc.on("error", reject);
        proc.on("close", () => resolve(lines));
        for (const r of requests) {
          proc.stdin.write(JSON.stringify(r) + "\n");
        }
        proc.stdin.end();
      });

    const chatBRef = c2.data.session.chatRef;
    const mcpResponses = await callMcp([
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_chat", arguments: { ref: chatARef } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_chat", arguments: { ref: chatARef } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_legacy_chat", arguments: { ref: adminLegacy.legacySnippet } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "read_chat", arguments: { ref: userLegacy.legacyRef } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "read_chat", arguments: { ref: userV3.data.session.chatRef } } },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "send_to_chat", arguments: { ref: chatARef, message: "Пишу сам себе", waitForReply: true } } },
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "send_to_chat", arguments: { ref: chatBRef, message: "Привет из чата А!", waitForReply: true } } },
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "read_chat", arguments: { ref: chatBRef } } },
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "read_persona", arguments: {} } },
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "suggest_chat_title", arguments: { title: "Inactive" } } },
    ]);
    assert.equal(mcpResponses.length, 11);
    const createdPage = await apiCall(port, "POST", "/app/api/web-artifacts", {
      owner: ADMIN_OWNER,
      body: { operation: "publish", slug: "mcp-demo", html: "<p>preview</p>" },
    });
    assert.equal(createdPage.status, 200);
    const pageId = createdPage.data.page.id;
    const pagePath = createdPage.data.page.path;
    assert.equal((await apiCall(port, "GET", pagePath)).status, 200);
    assert.equal((await apiCall(port, "POST", "/app/api/web-artifacts", { owner: USER_OWNER, body: { operation: "unpublish", id: pageId } })).status, 404);
    assert.equal((await apiCall(port, "POST", "/app/api/web-artifacts", { owner: ADMIN_OWNER, body: { operation: "unpublish", id: pageId } })).status, 200);
    assert.equal((await apiCall(port, "GET", pagePath)).status, 404);
    assert.deepEqual(JSON.parse(mcpResponses[10].result.content[0].text), { ok: true, applied: false });
    assert.match(mcpResponses[9].result.content[0].text, /Макисе Курису/);
    const listedTools = mcpResponses[0].result.tools.map((t) => t.name);
    assert.deepEqual(listedTools, [
      "read_chat",
      "search_messages",
      "send_to_chat",
      "wait_for_chat",
      "set_timer",
      "cancel_wait",
      "create_chat",
      "list_models",
      "get_chat_info",
      "list_mcps",
      "request_mcp",
      "suggest_chat_title",
      "read_persona",
    ]);
    const readChatToolDef = mcpResponses[0].result.tools.find((t) => t.name === "read_chat");
    const searchMessagesToolDef = mcpResponses[0].result.tools.find((t) => t.name === "search_messages");
    const sendChatToolDef = mcpResponses[0].result.tools.find((t) => t.name === "send_to_chat");
    const waitChatToolDef = mcpResponses[0].result.tools.find((t) => t.name === "wait_for_chat");
    assert.equal(readChatToolDef.annotations?.readOnlyHint, true);
    assert.equal(readChatToolDef.annotations?.openWorldHint, false);
    assert.equal(searchMessagesToolDef.annotations?.readOnlyHint, true);
    assert.equal(searchMessagesToolDef.annotations?.openWorldHint, false);
    assert.equal(sendChatToolDef.annotations?.readOnlyHint, false);
    assert.equal(sendChatToolDef.annotations?.openWorldHint, false);
    assert.equal(waitChatToolDef.annotations?.readOnlyHint, true);
    assert.equal(waitChatToolDef.annotations?.openWorldHint, false);

    // Verify Codex thread config marks internal Amadeus & PC MCP servers as approved under approvalPolicy='never'
    const cdxCfg = buildCodexThreadConfig({
      mcpAmadeus: specA,
      mcpPc: { name: "pc", command: process.execPath, args: ["amadeus-pc-mcp.mjs"], envMap: { AMADEUS_PC_TOKEN: "tok" } },
    });
    assert.equal(cdxCfg.features?.default_mode_request_user_input, true);
    assert.equal(cdxCfg.mcp_servers.amadeus.default_tools_approval_mode, "approve");
    assert.equal(cdxCfg.mcp_servers.amadeus.tool_timeout_sec, 7200);
    assert.equal(cdxCfg.mcp_servers.pc.default_tools_approval_mode, "approve");

    // 1st call -> full load + chat metadata (activeModel, state)
    const ownV3Res = JSON.parse(mcpResponses[1].result.content[0].text);
    assert.equal(ownV3Res.ok, true);
    assert.equal(ownV3Res.mode, "initial_full");
    assert.equal(ownV3Res.chat.activeModel, "openai/example-3");
    assert.equal(ownV3Res.chat.state, "idle");
    assert.equal(ownV3Res.messages.length, 2);
    assert.match(ownV3Res.messages[0].text, /Недописанная мысль в чате А/);

    // 2nd call -> incremental load with 0 new messages!
    const secondReadSame = JSON.parse(mcpResponses[2].result.content[0].text);
    assert.equal(secondReadSame.ok, true);
    assert.equal(secondReadSame.mode, "incremental_new");
    assert.equal(secondReadSame.newMessagesCount, 0);
    assert.equal(secondReadSame.messages.length, 0);

    const ownLegacyRes = JSON.parse(mcpResponses[3].result.content[0].text);
    assert.equal(ownLegacyRes.ok, true);
    assert.ok(!Object.hasOwn(ownLegacyRes.chat, "engine"));
    assert.equal(ownLegacyRes.chat.state, "archived_readonly");
    assert.equal(ownLegacyRes.messages.length, 2);
    assert.match(ownLegacyRes.messages[1].text, /24785/);

    const crossLegacyRes = JSON.parse(mcpResponses[4].result.content[0].text);
    assert.equal(crossLegacyRes.ok, false, "Agent must NOT be able to read another owner's legacy chat");

    const crossV3Res = JSON.parse(mcpResponses[5].result.content[0].text);
    assert.equal(crossV3Res.ok, false, "Agent must NOT be able to read another owner's v3 chat");

    // Self-send blocked (`capturedMcpSpec` belongs to keyA -> chatARef)
    const selfSendRes = JSON.parse(mcpResponses[6].result.content[0].text);
    assert.equal(selfSendRes.ok, false);

    // send_to_chat(waitForReply=true) from Chat A -> Chat B registers an event-driven wait immediately!
    const sendWaitRes = JSON.parse(mcpResponses[7].result.content[0].text);
    assert.equal(sendWaitRes.ok, true);
    assert.equal(sendWaitRes.sent, true);
    assert.equal(sendWaitRes.waiting, true);
    assert.ok(sendWaitRes.waitId);

    const readBAfterWait = JSON.parse(mcpResponses[8].result.content[0].text);
    assert.equal(readBAfterWait.ok, true);
    assert.equal(readBAfterWait.mode, "incremental_new");

    const tool = async (name, args = {}) => {
      const [response] = await callMcp([{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }]);
      return JSON.parse(response.result.content[0].text);
    };
    const info = await tool("get_chat_info");
    assert.equal(info.chat.ref, chatARef);
    assert.equal(info.chat.projectId, project.id);
    assert.equal(info.chat.model, "openai/example-3");
    assert.ok(!Object.hasOwn(info.chat, "engine"));
    const page = await tool("list_models", { query: "EXAMPLE" });
    assert.equal(page.models.length, 10);
    assert.equal(page.nextOffset, 10);
    const tail = await tool("list_models", { query: "example", offset: page.nextOffset });
    assert.deepEqual(tail.models.map((m) => m.id), ["openai/example-10", "openai/example-11"]);
    assert.doesNotMatch(JSON.stringify(mcpResponses[0].result.tools), /openai\/example-/);

    const empty = await tool("create_chat", { title: "empty" });
    assert.equal(empty.sent, false);
    assert.equal(empty.chat.activeModel, info.chat.model);
    assert.notEqual(empty.chat.ref, chatARef);
    const sessions = async () => (await apiCall(port, "GET", "/app/api/sessions", { owner: ADMIN_OWNER })).data.sessions;
    const afterEmpty = await sessions();
    const emptySession = afterEmpty.find((s) => s.chatRef === empty.chat.ref);
    assert.equal(emptySession.projectId, project.id);
    const neighborKey = neighborCreated.data.session.key;
    assert.equal(emptySession.parentKey, keyA);
    assert.equal(emptySession.muted, true);
    assert.equal(emptySession.pinned, false);
    const neighborSession = afterEmpty.find(s => s.key === neighborKey);
    assert.equal(neighborSession.parentKey, keyA);
    assert.equal(neighborSession.muted, false);
    assert.equal((await apiCall(port, "POST", "/app/api/sessions/patch", {
      owner: ADMIN_OWNER, body: { sessionKey: emptySession.key, pinned: true },
    })).status, 409);
    assert.equal((await apiCall(port, "POST", "/app/api/sessions/patch", {
      owner: ADMIN_OWNER, body: { sessionKey: keyA, muted: true },
    })).status, 409);
    const unmutedEmpty = await apiCall(port, "POST", "/app/api/sessions/patch", {
      owner: ADMIN_OWNER, body: { sessionKey: emptySession.key, muted: false },
    });
    assert.equal(unmutedEmpty.status, 200);
    assert.equal(unmutedEmpty.data.session.muted, false);
    const mutedNeighbor = await apiCall(port, "POST", "/app/api/sessions/patch", {
      owner: ADMIN_OWNER, body: { sessionKey: neighborKey, muted: true },
    });
    assert.equal(mutedNeighbor.status, 200);
    assert.equal(mutedNeighbor.data.session.muted, true);
    assert.equal((await sessions()).find(s => s.key === neighborKey).muted, true);
    const move = (sessionKey, parentKey) => apiCall(port, "POST", "/app/api/sessions/branch", {
      owner: ADMIN_OWNER, body: { sessionKey, parentKey },
    });
    assert.equal((await move(keyA, emptySession.key)).status, 409);
    assert.equal((await move(keyA, keyB)).status, 409);
    assert.equal((await move(keyB, keyB)).status, 409);
    assert.equal((await move(keyB, userV3.data.session.key)).status, 404);
    assert.equal((await move(userV3.data.session.key, keyB)).status, 404);
    assert.equal((await apiCall(port, "POST", "/app/api/sessions/patch", {
      owner: ADMIN_OWNER, body: { sessionKey: keyB, pinned: true },
    })).status, 200);
    assert.equal((await move(keyB, neighborKey)).status, 200);
    const attachedB = (await sessions()).find(s => s.key === keyB);
    assert.equal(attachedB.parentKey, keyA);
    assert.equal(attachedB.pinned, false);
    assert.equal(attachedB.muted, false);
    assert.equal((await apiCall(port, "POST", "/app/api/sessions/patch", {
      owner: ADMIN_OWNER, body: { sessionKey: keyB, muted: true },
    })).status, 200);
    assert.equal((await move(keyB, "")).status, 200);
    const detachedB = (await sessions()).find(s => s.key === keyB);
    assert.equal(detachedB.parentKey, "");
    assert.equal(detachedB.muted, false);
    const emptyHistory = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(emptySession.key)}`, { owner: ADMIN_OWNER });
    assert.equal(emptyHistory.data.messages.length, 0);

    const foreign = (await apiCall(port, "POST", "/app/api/projects", { owner: USER_OWNER, body: { name: "private" } })).data.project;
    for (const args of [{ model: "missing" }, { projectId: foreign.id }, { engine: "missing" }, { waitForReply: true }]) {
      assert.equal((await tool("create_chat", args)).ok, false);
    }
    assert.equal((await tool("list_models", { engine: "agy" })).ok, false);
    assert.equal((await tool("create_chat", { engine: "agy" })).ok, false);
    assert.equal((await sessions()).length, afterEmpty.length);
    fs.writeFileSync(path.join(tmp, "admin-users.json"), JSON.stringify({ [ADMIN_OWNER]: { agy: true } }));
    const switched = await tool("create_chat", { engine: "agy" });
    const other = await tool("read_chat", { ref: switched.chat.ref });
    assert.equal(other.chat.activeModel, "example");
    assert.ok(!Object.hasOwn(other.chat, "engine"));
    assert.deepEqual(switched.chat, other.chat);
    const child = await tool("create_chat", { projectId: null, model: "example-7", message: "child task", waitForReply: true });
    assert.equal(child.chat.activeModel, "openai/example-7");
    assert.equal(child.waiting, true);
    assert.ok(child.waitId);
    await new Promise((r) => setTimeout(r, 80));
    const childSession = (await sessions()).find((s) => s.chatRef === child.chat.ref);
    assert.equal(childSession.projectId, "");
    assert.equal(childSession.muted, true);
    assert.equal(childSession.tgThreadId, null);
    assert.equal(childSession.tgMirrorEnabled, false);
    const tgEnabledProj = (await apiCall(port, "POST", "/app/api/projects", {
      owner: ADMIN_OWNER,
      body: { name: "tg-enabled-subagent-proj", defaults: { mirrorTelegram: true } },
    })).data.project;
    const subInTgProj = await tool("create_chat", { projectId: tgEnabledProj.id, title: "sub-no-tg" });
    assert.equal(subInTgProj.ok, true);
    const subInTgProjSess = (await sessions()).find((s) => s.chatRef === subInTgProj.chat.ref);
    assert.equal(subInTgProjSess.projectId, tgEnabledProj.id);
    assert.equal(subInTgProjSess.muted, true);
    assert.equal(subInTgProjSess.tgThreadId, null);
    assert.equal(subInTgProjSess.tgMirrorEnabled, false);
    const childHist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(childSession.key)}`, { owner: ADMIN_OWNER });
    assert.ok(childHist.data.messages.some((m) => m.role === "assistant" && m.text.includes(chatARef) && /child task$/.test(m.text)));
    const background = await tool("create_chat", { message: "background task" });
    assert.equal(background.sent, true);
    assert.equal(background.waited, false);
    assert.match(background.chat.ref, /^amadeus:/);

    // Verify Chat B history stores origin={source:'agent', sessionTitle:'Чат А'} for UI `@kurisu · из: Чат А` header!
    const histB = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(keyB)}`, { owner: ADMIN_OWNER });
    assert.equal(histB.data.messages[0].origin?.source, "agent");
    assert.equal(histB.data.messages[0].origin?.sessionTitle, "Чат А");

    // Add a large message to Chat B & verify incremental `tooLarge` -> `messageIndex` -> `fromMessage`/`toMessage` selection!
    const bigText = "Длинный отчёт. ".repeat(120); // ~1800 chars
    await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER,
      body: { sessionKey: keyB, message: bigText },
    });
    await new Promise((r) => setTimeout(r, 100));

    const budgetMcp = await callMcp([
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "read_chat", arguments: { ref: chatBRef, _testMaxChars: 1000 } },
      },
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "read_chat", arguments: { ref: chatBRef, fromMessage: 3, toMessage: 4 } },
      },
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "read_chat", arguments: { ref: chatBRef } },
      },
    ]);
    const tooLargeRes = JSON.parse(budgetMcp[0].result.content[0].text);
    assert.equal(tooLargeRes.ok, true);
    assert.equal(tooLargeRes.mode, "incremental_new");
    assert.equal(tooLargeRes.tooLarge, true);
    assert.equal(tooLargeRes.selectionRequired, true);
    assert.equal(tooLargeRes.messageIndex.length, 2);
    assert.equal(tooLargeRes.messageIndex[0].num, 3);
    assert.equal(tooLargeRes.messageIndex[1].num, 4);

    const selectedSliceRes = JSON.parse(budgetMcp[1].result.content[0].text);
    assert.equal(selectedSliceRes.ok, true);
    assert.equal(selectedSliceRes.mode, "selected_range");
    assert.equal(selectedSliceRes.messages.length, 2);
    assert.equal(selectedSliceRes.messages[0].num, 3);

    const afterSelectRes = JSON.parse(budgetMcp[2].result.content[0].text);
    assert.equal(afterSelectRes.newMessagesCount, 0, "Reading through final message advances cursor");

    // 6. Deleting legacy session hides it in UI overrides without removing row from amadeus-legacy-archive.db
    const delLegacy = await apiCall(port, "POST", "/app/api/sessions/delete", {
      owner: ADMIN_OWNER,
      body: { sessionKey: adminLegacy.key },
    });
    assert.equal(delLegacy.status, 200);
    const afterDelList = await apiCall(port, "GET", "/app/api/sessions", { owner: ADMIN_OWNER });
    assert.ok(!afterDelList.data.sessions.some((s) => s.key === adminLegacy.key));

    const checkArchiveDb = new DatabaseSync(archiveDbPath, { open: true, readOnly: true });
    const rawCount = checkArchiveDb.prepare(`SELECT COUNT(*) AS cnt FROM legacy_sessions WHERE owner = ?`).get(ADMIN_OWNER).cnt;
    checkArchiveDb.close();
    assert.equal(rawCount, 1, "Read-only archive DB must remain untouched");
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("vm Amadeus (host) environment is admin-only and disables bwrap sandbox", async () => {
  assert.equal(sameWorkspace({ mode: "host" }, { mode: "host", name: "vm Amadeus" }), true);
  assert.equal(sameWorkspace({ mode: "host" }, { mode: "none" }), false);

  const tmp = makeTempDir("amadeus-host-ws-");
  const userBase = path.join(tmp, "user-repos");
  const capturedRuns = [];

  const fakeCodex = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [
      { id: "openai/gpt-6.2-astra", shortId: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai", engine: "codex", reasoning: true, thinkingOptions: ["medium"], isDefault: true },
    ],
    getRateLimits: async () => ({ ok: true, providers: [] }),
    runTurn: async ({ session, workspaceEnv }) => {
      capturedRuns.push({ sessionKey: session.key, owner: session.owner, workspaceEnv });
      return { status: "complete", text: "ok", engineThreadId: "thr_host", engineTurnId: "trn_1", tools: [], execs: [], diffs: [], generatedPaths: [] };
    },
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    forkSession: async () => ({ engineThreadId: "" }),
    rewindSession: async () => ({ ok: true }),
    compactSession: async () => ({ ok: true }),
    shutdownAll: () => {},
  };

  const fakeAgy = {
    name: "agy",
    isAvailable: () => false,
    listModels: async () => [],
    getRateLimits: async () => ({ ok: false, items: [] }),
    runTurn: async () => ({ status: "complete", text: "", engineThreadId: "", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] }),
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    shutdownAll: () => {},
  };

  const { server, pcWorkspaceProxy, chatOrchestrator, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    openclawDir: tmp,
    dbPath: path.join(tmp, "amadeus.db"),
    projectsPath: path.join(tmp, "projects.json"),
    internalKey: INTERNAL_KEY,
    vmOpts: { userBase },
    pilot: async () => ({ devices: [], bindings: [] }),
    codexEngine: fakeCodex,
    agyEngine: fakeAgy,
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    const adminEnv = resolveExecutionWorkspace({
      session: { owner: ADMIN_OWNER, key: "v3:codex:test:1", workspace: { mode: "host", name: "vm Amadeus" } },
      userBase,
      isAdmin: true,
    });
    assert.equal(adminEnv.unsandboxed, true);
    assert.equal(adminEnv.cwd, path.join(userBase, ADMIN_OWNER));
    assert.match(adminEnv.workspaceHint, /vm Amadeus/);

    const userEnv = resolveExecutionWorkspace({
      session: { owner: USER_OWNER, key: "v3:codex:test:2", workspace: { mode: "host", name: "vm Amadeus" } },
      userBase,
      isAdmin: false,
    });
    assert.equal(userEnv.unsandboxed, false);
    assert.equal(userEnv.cwd, userEnv.mounts.length ? "/repo" : path.join(userBase, USER_OWNER));
    assert.equal(userEnv.workspaceHint, "");

    const directSpawn = buildSandboxSpawn({
      owner: ADMIN_OWNER,
      binPath: "/usr/bin/env",
      binArgs: ["true"],
      userBase,
      sandboxEnabled: false,
    });
    assert.equal(directSpawn.sandboxed, false);
    assert.equal(directSpawn.command, "/usr/bin/env");
    assert.deepEqual(directSpawn.args, ["true"]);

    const meAdmin = await apiCall(port, "GET", "/app/api/me", { owner: ADMIN_OWNER });
    assert.equal(meAdmin.status, 200);
    assert.equal(meAdmin.data.isAdmin, true);
    assert.equal(meAdmin.data.role, "admin");

    const meUser = await apiCall(port, "GET", "/app/api/me", { owner: USER_OWNER });
    assert.equal(meUser.status, 200);
    assert.equal(meUser.data.isAdmin, false);
    assert.equal(meUser.data.role, "user");

    const adminHostSess = await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "Host test", workspace: { mode: "host" }, mirrorTelegram: false },
    });
    assert.equal(adminHostSess.status, 200);
    assert.deepEqual(adminHostSess.data.session.workspace, { mode: "host", name: "vm Amadeus" });

    const adminNormalSess = await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "Normal test", mirrorTelegram: false },
    });
    assert.equal(adminNormalSess.status, 200);
    const bindAdmin = await apiCall(port, "POST", "/app/api/sessions/workspace", {
      owner: ADMIN_OWNER,
      body: { sessionKey: adminNormalSess.data.session.key, mode: "host" },
    });
    assert.equal(bindAdmin.status, 200);
    assert.deepEqual(bindAdmin.data.workspace, { mode: "host", name: "vm Amadeus" });

    const userAttemptCreate = await apiCall(port, "POST", "/app/api/sessions", {
      owner: USER_OWNER,
      body: { title: "User try host", workspace: { mode: "host" }, mirrorTelegram: false },
    });
    assert.equal(userAttemptCreate.status, 200);
    assert.deepEqual(userAttemptCreate.data.session.workspace, { mode: "none" });

    const bindUser = await apiCall(port, "POST", "/app/api/sessions/workspace", {
      owner: USER_OWNER,
      body: { sessionKey: userAttemptCreate.data.session.key, mode: "host" },
    });
    assert.equal(bindUser.status, 403);

    const adminProj = await apiCall(port, "POST", "/app/api/projects", {
      owner: ADMIN_OWNER,
      body: { name: "ops", defaults: { workspace: { mode: "host" } } },
    });
    assert.equal(adminProj.status, 200);
    assert.deepEqual(adminProj.data.project.defaults.workspace, { mode: "host", name: "vm Amadeus" });

    const userProj = await apiCall(port, "POST", "/app/api/projects", {
      owner: USER_OWNER,
      body: { name: "ops", defaults: { workspace: { mode: "host" } } },
    });
    assert.equal(userProj.status, 403);

    await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER,
      body: { sessionKey: adminHostSess.data.session.key, message: "hello host" },
    });
    await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: USER_OWNER,
      body: { sessionKey: userAttemptCreate.data.session.key, message: "hello user" },
    });
    await new Promise((r) => setTimeout(r, 100));

    const hostRun = capturedRuns.find((r) => r.sessionKey === adminHostSess.data.session.key);
    assert.ok(hostRun);
    assert.equal(hostRun.workspaceEnv.unsandboxed, true);
    assert.equal(hostRun.workspaceEnv.cwd, path.join(userBase, ADMIN_OWNER));

    const userRun = capturedRuns.find((r) => r.sessionKey === userAttemptCreate.data.session.key);
    assert.ok(userRun);
    assert.equal(userRun.workspaceEnv.unsandboxed, false);
    assert.equal(userRun.workspaceEnv.cwd, userEnv.cwd);
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("сервер Amadeus (vm) environment requires EXEC ВМ right without deleting user files", async () => {
  const EXEC_OWNER = "1905779604";
  const tmp = makeTempDir("amadeus-vm-exec-");
  const userBase = path.join(tmp, "user-repos");
  const capturedRuns = [];

  const ocCfg = makeOpenClawConfig();
  ocCfg.channels.telegram.allowFrom.push(EXEC_OWNER);
  ocCfg.channels.telegram.accounts.default.allowFrom.push(EXEC_OWNER);
  ocCfg.commands.allowFrom.telegram.push(EXEC_OWNER);
  ocCfg.bindings.unshift({
    type: "route",
    agentId: "exec",
    match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: EXEC_OWNER } },
  });

  const userDir = path.join(userBase, USER_OWNER);
  const keepFile = path.join(userDir, "keep-me.txt");
  fs.mkdirSync(path.join(userDir, "sub"), { recursive: true });
  fs.writeFileSync(keepFile, "precious-data", "utf8");

  const fakeCodex = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [
      { id: "openai/gpt-6.2-astra", shortId: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai", engine: "codex", reasoning: true, thinkingOptions: ["medium"], isDefault: true },
    ],
    getRateLimits: async () => ({ ok: true, providers: [] }),
    runTurn: async ({ session, workspaceEnv }) => {
      capturedRuns.push({ sessionKey: session.key, owner: session.owner, workspaceEnv });
      return { status: "complete", text: "ok", engineThreadId: "thr_vm", engineTurnId: "trn_vm", tools: [], execs: [], diffs: [], generatedPaths: [] };
    },
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    forkSession: async () => ({ engineThreadId: "" }),
    rewindSession: async () => ({ ok: true }),
    compactSession: async () => ({ ok: true }),
    shutdownAll: () => {},
  };

  const fakeAgy = {
    name: "agy",
    isAvailable: () => false,
    listModels: async () => [],
    getRateLimits: async () => ({ ok: false, items: [] }),
    runTurn: async () => ({ status: "complete", text: "", engineThreadId: "", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] }),
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    shutdownAll: () => {},
  };

  const { server, db, telegramPoller, shutdown } = createChatApiServer({
    openclawConfig: ocCfg,
    openclawDir: tmp,
    dbPath: path.join(tmp, "amadeus.db"),
    projectsPath: path.join(tmp, "projects.json"),
    internalKey: INTERNAL_KEY,
    vmOpts: { userBase },
    pilot: async () => ({ devices: [], bindings: [] }),
    codexEngine: fakeCodex,
    agyEngine: fakeAgy,
    enableTelegramPoller: false,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) }),
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    // 1. resolveExecutionWorkspace respects allowVm flag
    const deniedEnv = resolveExecutionWorkspace({
      session: { owner: USER_OWNER, key: "v3:codex:u:1", workspace: { mode: "vm", rootId: "personal", relPath: "sub", absPath: path.join(userDir, "sub") } },
      userBase,
      isAdmin: false,
      allowVm: false,
    });
    assert.equal(deniedEnv.workspaceHint, "");
    assert.equal(deniedEnv.cwd, deniedEnv.mounts.length ? "/repo" : userDir);

    const allowedEnv = resolveExecutionWorkspace({
      session: { owner: USER_OWNER, key: "v3:codex:u:1", workspace: { mode: "vm", rootId: "personal", relPath: "sub", absPath: path.join(userDir, "sub") } },
      userBase,
      isAdmin: false,
      allowVm: true,
    });
    assert.match(allowedEnv.workspaceHint, /Amadeus VM workspace/);

    // 2. /app/api/me exposes vmEnabled === exec right
    const meUser = await apiCall(port, "GET", "/app/api/me", { owner: USER_OWNER });
    assert.equal(meUser.status, 200);
    assert.equal(meUser.data.vmEnabled, false);
    assert.equal(meUser.data.consoleEnabled, false);

    const meExec = await apiCall(port, "GET", "/app/api/me", { owner: EXEC_OWNER });
    assert.equal(meExec.status, 200);
    assert.equal(meExec.data.vmEnabled, true);
    assert.equal(meExec.data.isAdmin, false);

    // 3. Non-exec user cannot activate or browse/mkdir сервер Amadeus
    const userCreateVm = await apiCall(port, "POST", "/app/api/sessions", {
      owner: USER_OWNER,
      body: { title: "Try vm", workspace: { mode: "vm", rootId: "personal", relPath: "." }, mirrorTelegram: false },
    });
    assert.equal(userCreateVm.status, 200);
    assert.deepEqual(userCreateVm.data.session.workspace, { mode: "none" });

    const userBindVm = await apiCall(port, "POST", "/app/api/sessions/workspace", {
      owner: USER_OWNER,
      body: { sessionKey: userCreateVm.data.session.key, mode: "vm", rootId: "personal", relPath: "." },
    });
    assert.equal(userBindVm.status, 403);

    const userProjVm = await apiCall(port, "POST", "/app/api/projects", {
      owner: USER_OWNER,
      body: { name: "vm-proj", defaults: { workspace: { mode: "vm", rootId: "personal", relPath: "." } } },
    });
    assert.equal(userProjVm.status, 403);

    const userVmDirs = await apiCall(port, "GET", "/app/api/vm/dirs?root=personal&path=.", { owner: USER_OWNER });
    assert.equal(userVmDirs.status, 403);

    const userVmMkdir = await apiCall(port, "POST", "/app/api/vm/mkdir", {
      owner: USER_OWNER,
      body: { rootId: "personal", parentRel: ".", name: "nope" },
    });
    assert.equal(userVmMkdir.status, 403);

    // 4. Pre-existing saved vm session for a user without exec is hidden on read and does NOT activate VM on turn
    const preExisting = db.createSession(USER_OWNER, {
      engine: "codex",
      title: "Old VM chat",
      model: "openai/gpt-6.2-astra",
      thinkingLevel: "medium",
      workspace: { mode: "vm", rootId: "personal", relPath: "sub", absPath: path.join(userDir, "sub"), name: "sub" },
    });

    const listed = await apiCall(port, "GET", "/app/api/sessions", { owner: USER_OWNER });
    assert.equal(listed.status, 200);
    const listedOld = listed.data.sessions.find((s) => s.key === preExisting.key);
    assert.ok(listedOld);
    assert.deepEqual(listedOld.workspace, { mode: "none" });

    const histOld = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(preExisting.key)}`, { owner: USER_OWNER });
    assert.equal(histOld.status, 200);
    assert.deepEqual(histOld.data.workspace, { mode: "none" });

    await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: USER_OWNER,
      body: { sessionKey: preExisting.key, message: "hello without exec" },
    });
    await new Promise((r) => setTimeout(r, 100));
    const oldRun = capturedRuns.find((r) => r.sessionKey === preExisting.key);
    assert.ok(oldRun);
    assert.equal(oldRun.workspaceEnv.workspaceHint, "");

    // Existing user files remain untouched
    assert.equal(fs.readFileSync(keepFile, "utf8"), "precious-data");

    // 5. Exec user CAN activate, bind, project-default, and browse/mkdir сервер Amadeus (but still not vm Amadeus/host)
    const execDirs = await apiCall(port, "GET", "/app/api/vm/dirs?root=personal&path=.", { owner: EXEC_OWNER });
    assert.equal(execDirs.status, 200);

    const execMkdir = await apiCall(port, "POST", "/app/api/vm/mkdir", {
      owner: EXEC_OWNER,
      body: { rootId: "personal", parentRel: ".", name: "work" },
    });
    assert.equal(execMkdir.status, 200);

    const execSess = await apiCall(port, "POST", "/app/api/sessions", {
      owner: EXEC_OWNER,
      body: { title: "Exec vm", workspace: { mode: "vm", rootId: "personal", relPath: "work" }, mirrorTelegram: false },
    });
    assert.equal(execSess.status, 200);
    assert.equal(execSess.data.session.workspace.mode, "vm");

    const execProj = await apiCall(port, "POST", "/app/api/projects", {
      owner: EXEC_OWNER,
      body: { name: "exec-vm", defaults: { workspace: { mode: "vm", rootId: "personal", relPath: "work" } } },
    });
    assert.equal(execProj.status, 200);
    assert.equal(execProj.data.project.defaults.workspace.mode, "vm");

    const execHost = await apiCall(port, "POST", "/app/api/sessions/workspace", {
      owner: EXEC_OWNER,
      body: { sessionKey: execSess.data.session.key, mode: "host" },
    });
    assert.equal(execHost.status, 403);

    // 6. Telegram poller does not auto-attach сервер Amadeus for non-exec users
    await telegramPoller.processUpdate({
      update_id: 9001,
      message: {
        message_id: 501,
        from: { id: Number(USER_OWNER), username: "noexecuser" },
        chat: { id: Number(USER_OWNER), type: "private" },
        text: "привет из телеги",
      },
    });
    const tgSess = db.findSessionByTgThread(USER_OWNER, 0);
    assert.ok(tgSess);
    assert.deepEqual(tgSess.workspace, { mode: "none" });
    await new Promise((r) => setTimeout(r, 120));
    const tgRun = capturedRuns.find((r) => r.sessionKey === tgSess.key);
    assert.ok(tgRun);
    assert.equal(tgRun.workspaceEnv.workspaceHint, "");
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("multi-workspace checkboxes, multi-PC MCP routing, and binary-safe file transfer work end-to-end", async () => {
  // 1. Frontend multi-workspace helpers
  const devices = [
    { bindingId: "b1", deviceId: "11111111-1111-4111-8111-111111111111", label: "Pecarnya", number: 1, online: true },
    { bindingId: "b2", deviceId: "22222222-2222-4222-8222-222222222222", label: "DESKTOP-U98VK0F", number: 2, online: true },
  ];
  const pc1 = { mode: "pc", bindingId: "b1", deviceId: devices[0].deviceId, deviceLabel: "Pecarnya", name: "alpha" };
  const pc2 = { mode: "pc", bindingId: "b2", deviceId: devices[1].deviceId, deviceLabel: "DESKTOP-U98VK0F", name: "beta" };
  const host = { mode: "host", name: "vm Amadeus" };

  let ws = { mode: "none" };
  assert.equal(formatWorkspaceSummary(ws, devices), "без среды");
  ws = toggleWorkspaceItem(ws, pc1, devices);
  assert.equal(ws.mode, "pc");
  ws = toggleWorkspaceItem(ws, pc2, devices);
  assert.equal(ws.mode, "multi");
  assert.equal(ws.items.length, 2);
  ws = toggleWorkspaceItem(ws, host, devices);
  assert.equal(ws.items.length, 3);
  assert.equal(sameWorkspace(ws, { mode: "multi", items: [host, pc2, pc1] }), true);
  assert.equal(formatWorkspaceSummary(ws, devices), "пк1·Pecarnya + пк2·DESKTOP-U98VK0F + vm Amadeus");
  assert.equal(formatWorkspaceBadge(ws, devices), "[среда:пк1 + пк2 + vm Amadeus]");
  assert.equal(formatComposerWorkspace(ws, devices), "пк1·alpha + пк2·beta + vm Amadeus");
  assert.equal(formatComposerWorkspace({ ...pc1, localPath: "C:\\work\\Kurisu\\" }, devices), "пк1·Kurisu");
  assert.equal(formatComposerWorkspace({ ...pc1, name: pc1.deviceLabel }, devices), "пк1");
  assert.deepEqual(formatWorkspaceDetails({ mode: "none" }, devices), [
    { kind: "heading", text: "без среды", tone: "muted" },
    { kind: "detail", prefix: "└ ", text: "файлы и папки не подключены", tone: "dim" },
  ]);
  assert.deepEqual(
    formatWorkspaceDetails(
      {
        mode: "multi",
        items: [
          { ...pc1, localPath: "C:\\work\\Kurisu", shareId: "s1" },
          { ...pc1, localPath: "C:\\work\\Other", shareId: "s2" },
          { mode: "vm", relPath: "projects/demo" },
          host,
        ],
      },
      devices
    ),
    [
      { kind: "heading", text: "пк1·Pecarnya", tone: "foreground" },
      { kind: "detail", prefix: "├ ", text: "C:\\work\\Kurisu", tone: "muted" },
      { kind: "detail", prefix: "└ ", text: "C:\\work\\Other", tone: "muted" },
      { kind: "heading", text: "сервер Amadeus", tone: "foreground" },
      { kind: "detail", prefix: "└ ", text: "/projects/demo", tone: "muted" },
      { kind: "heading", text: "vm Amadeus", tone: "foreground" },
      { kind: "detail", prefix: "└ ", text: "хост-машина без ограничений", tone: "amber" },
    ]
  );
  assert.deepEqual(formatWorkspaceDetails({ ...pc1, name: pc1.deviceLabel }, devices), [
    { kind: "heading", text: "пк1·Pecarnya", tone: "foreground" },
    { kind: "detail", prefix: "└ ", text: "папка не выбрана", tone: "dim" },
  ]);
  assert.deepEqual(workspaceSidebarTag(pc2, devices), { text: "пк2", hasHost: false });
  assert.deepEqual(workspaceSidebarTag({ mode: "vm" }), { text: "срв", hasHost: false });
  assert.deepEqual(workspaceSidebarTag(ws), { text: "3ср", hasHost: true });

  ws = upsertWorkspaceItem(ws, { ...pc1, localPath: "C:\\work\\alpha" }, devices);
  assert.equal(ws.items.find((i) => i.bindingId === "b1").localPath, "C:\\work\\alpha");
  ws = toggleWorkspaceItem(ws, host, devices);
  ws = toggleWorkspaceItem(ws, pc2, devices);
  assert.equal(ws.mode, "pc");
  ws = toggleWorkspaceItem(ws, pc1, devices);
  assert.deepEqual(ws, { mode: "none" });
  assert.equal(formatWorkspaceSummary(ws, devices), "без среды");

  // 2. End-to-end backend + real amadeus-pc-mcp.mjs over HTTP bridge with 2 PCs + сервер Amadeus + vm Amadeus
  const tmp = makeTempDir("amadeus-multi-ws-");
  const userBase = path.join(tmp, "user-repos");
  const mountsRoot = path.join(tmp, "mounts");
  const hostDropDir = path.join(tmp, "host-drop");
  fs.mkdirSync(hostDropDir, { recursive: true });

  const dev1Id = devices[0].deviceId;
  const dev2Id = devices[1].deviceId;
  const pc1Root = path.join(mountsRoot, dev1Id, "project");
  const pc2Root = path.join(mountsRoot, dev2Id, "project");
  fs.mkdirSync(path.join(pc1Root, "bundle", "nested"), { recursive: true });
  fs.mkdirSync(path.join(pc1Root, "bundle", ".git"), { recursive: true });
  fs.mkdirSync(pc2Root, { recursive: true });

  const binaryPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x42]);
  fs.writeFileSync(path.join(pc1Root, "logo.png"), binaryPayload);
  fs.writeFileSync(path.join(pc1Root, "hello.txt"), "from pc1\n", "utf8");
  fs.writeFileSync(path.join(pc1Root, "bundle", "nested", "data.txt"), "nested-ok", "utf8");
  fs.writeFileSync(path.join(pc1Root, "bundle", ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  fs.writeFileSync(path.join(pc1Root, "bundle", ".env"), "SECRET=nope\n", "utf8");
  fs.writeFileSync(path.join(pc2Root, "hello.txt"), "from pc2\n", "utf8");

  const vmSubdir = path.join(userBase, ADMIN_OWNER, "shared");
  fs.mkdirSync(vmSubdir, { recursive: true });

  let capturedMcpSpec = null;
  let capturedHint = "";
  let capturedSender;
  let turnGate = null;
  const fakeCodex = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [
      { id: "openai/gpt-6.2-astra", shortId: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai", engine: "codex", reasoning: true, thinkingOptions: ["medium"], isDefault: true },
    ],
    getRateLimits: async () => ({ ok: true, providers: [] }),
    runTurn: async ({ workspaceEnv }) => {
      capturedMcpSpec = workspaceEnv.mcpPc;
      capturedHint = workspaceEnv.workspaceHint;
      capturedSender = workspaceEnv.senderPc;
      turnGate = Promise.withResolvers();
      await turnGate.promise;
      return { status: "complete", text: "ok", engineThreadId: "thr_m", engineTurnId: "trn_m", tools: [], execs: [], diffs: [], generatedPaths: [] };
    },
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    forkSession: async () => ({ engineThreadId: "" }),
    rewindSession: async () => ({ ok: true }),
    compactSession: async () => ({ ok: true }),
    shutdownAll: () => {},
  };
  const fakeAgy = {
    name: "agy",
    isAvailable: () => false,
    listModels: async () => [],
    getRateLimits: async () => ({ ok: false, items: [] }),
    runTurn: async () => ({ status: "complete", text: "", engineThreadId: "", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] }),
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    shutdownAll: () => {},
  };

  const { server, pcWorkspaceProxy, chatOrchestrator, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    openclawDir: tmp,
    dbPath: path.join(tmp, "amadeus.db"),
    projectsPath: path.join(tmp, "projects.json"),
    internalKey: INTERNAL_KEY,
    vmOpts: { userBase },
    mountsRoot,
    pilot: async ({ action }) => {
      if (action === "devices") {
        return {
          devices: [
            { id: dev1Id, binding: "b1", label: "Pecarnya", shares: [{ name: "alpha" }] },
            { id: dev2Id, binding: "b2", label: "DESKTOP-U98VK0F", shares: [{ name: "beta" }] },
          ],
        };
      }
      if (action === "bindings") {
        return {
          bindings: [
            { id: "b1", label: "Pecarnya" },
            { id: "b2", label: "DESKTOP-U98VK0F" },
          ],
        };
      }
      return {};
    },
    codexEngine: fakeCodex,
    agyEngine: fakeAgy,
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  const callPcMcp = (mcpSpec, rpcCalls) =>
    new Promise((resolve, reject) => {
      const child = spawn(mcpSpec.command, mcpSpec.args, {
        env: { ...process.env, ...mcpSpec.envMap },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (c) => { out += c; });
      child.on("error", reject);
      child.on("close", () => {
        const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        // JSON-RPC replies can arrive in any order.
        const replies = lines.map(l => JSON.parse(l));
        const byId = new Map(replies.map(reply => [reply.id, reply]));
        if (replies.length !== rpcCalls.length || rpcCalls.some(call => !byId.has(call.id))) {
          return reject(new Error("Unexpected PC MCP response IDs"));
        }
        resolve(rpcCalls.map(call => byId.get(call.id)));
      });
      for (const req of rpcCalls) child.stdin.write(JSON.stringify(req) + "\n");
      child.stdin.end();
    });

  try {
    // Non-admin cannot bind multi containing host
    const userSess = await apiCall(port, "POST", "/app/api/sessions", {
      owner: USER_OWNER,
      body: { title: "User multi", mirrorTelegram: false },
    });
    const forbiddenMulti = await apiCall(port, "POST", "/app/api/sessions/workspace", {
      owner: USER_OWNER,
      body: { sessionKey: userSess.data.session.key, mode: "multi", items: [pc1, host] },
    });
    assert.equal(forbiddenMulti.status, 403);

    // Admin binds PC1 + PC2 + сервер Amadeus/shared + vm Amadeus
    const adminSess = await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "Admin multi", mirrorTelegram: false },
    });
    const bindRes = await apiCall(port, "POST", "/app/api/sessions/workspace", {
      owner: ADMIN_OWNER,
      body: {
        sessionKey: adminSess.data.session.key,
        mode: "multi",
        items: [pc2, pc1, { mode: "vm", rootId: "personal", relPath: "shared" }, host],
      },
    });
    assert.equal(bindRes.status, 200);
    assert.equal(bindRes.data.workspace.mode, "multi");
    assert.equal(bindRes.data.workspace.items.length, 4);

    await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER,
      body: { sessionKey: adminSess.data.session.key, message: "sync", clientDeviceId: dev1Id },
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(capturedMcpSpec);
    assert.equal(capturedMcpSpec.envMap.AMADEUS_PC_MULTI, "1");
    assert.equal(capturedMcpSpec.envMap.AMADEUS_PC_TRANSFER, "1");
    assert.match(capturedHint, /pc\.transfer/);
    assert.equal(capturedSender, "pc1");

    const mcpRes = await callPcMcp(capturedMcpSpec, [
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "status", arguments: {} } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read", arguments: { path: "hello.txt" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read", arguments: { pc: "pc1", path: "hello.txt" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "read", arguments: { pc: "пк2", path: "hello.txt" } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "transfer", arguments: { from: "pc1", to: "pc2", paths: ["logo.png"], destDir: "assets" } } },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "transfer", arguments: { from: "pc2", to: "vm", paths: ["hello.txt"], destPath: "renamed.txt" } } },
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "transfer", arguments: { from: "pc1", to: "pc2", paths: ["bundle"], destDir: "imported" } } },
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "transfer", arguments: { from: "pc1", to: "host", paths: ["logo.png"], destDir: hostDropDir } } },
    ]);

    const tools = mcpRes[0].result.tools;
    const readTool = tools.find((t) => t.name === "read");
    const transferTool = tools.find((t) => t.name === "transfer");
    assert.ok(readTool.inputSchema.required.includes("pc"));
    assert.ok(transferTool);

    const statusPayload = JSON.parse(mcpRes[1].result.content[0].text);
    assert.equal(statusPayload.ok, true);
    assert.equal(statusPayload.multi, true);
    assert.equal(statusPayload.pcs.length, 2);
    assert.match(capturedHint, /pc2 = DESKTOP-U98VK0F[\s\S]*pc1 = Pecarnya/);
    assert.deepEqual(statusPayload.pcs.map(p => p.pc), ["pc2", "pc1"]);
    assert.equal(statusPayload.pcs[0].connected, true);
    assert.equal(statusPayload.pcs[1].connected, true);

    const missingPcRead = JSON.parse(mcpRes[2].result.content[0].text);
    assert.equal(missingPcRead.ok, false);
    assert.match(missingPcRead.error, /Multiple PCs/);

    const readPc1 = JSON.parse(mcpRes[3].result.content[0].text);
    assert.equal(readPc1.ok, true);
    assert.match(readPc1.content, /from pc1/);

    const readPc2 = JSON.parse(mcpRes[4].result.content[0].text);
    assert.equal(readPc2.ok, true);
    assert.match(readPc2.content, /from pc2/);

    // Binary transfer PC1 -> PC2
    const xferBin = JSON.parse(mcpRes[5].result.content[0].text);
    assert.equal(xferBin.ok, true);
    assert.equal(xferBin.filesCopied, 1);
    assert.deepEqual(fs.readFileSync(path.join(pc2Root, "assets", "logo.png")), binaryPayload);

    // Rename transfer PC2 -> VM (сервер Amadeus/shared)
    const xferVm = JSON.parse(mcpRes[6].result.content[0].text);
    assert.equal(xferVm.ok, true);
    assert.equal(fs.readFileSync(path.join(vmSubdir, "renamed.txt"), "utf8"), "from pc2\n");

    // Folder transfer skips .git and blocks .env
    const xferDir = JSON.parse(mcpRes[7].result.content[0].text);
    assert.equal(xferDir.ok, true);
    assert.equal(xferDir.filesCopied, 1);
    assert.equal(fs.readFileSync(path.join(pc2Root, "imported", "bundle", "nested", "data.txt"), "utf8"), "nested-ok");
    assert.equal(fs.existsSync(path.join(pc2Root, "imported", "bundle", ".git")), false);
    assert.equal(fs.existsSync(path.join(pc2Root, "imported", "bundle", ".env")), false);

    // Host transfer PC1 -> vm Amadeus absolute path
    const xferHost = JSON.parse(mcpRes[8].result.content[0].text);
    assert.equal(xferHost.ok, true);
    assert.deepEqual(fs.readFileSync(path.join(hostDropDir, "logo.png")), binaryPayload);

    // Read-only session blocks transfer
    await apiCall(port, "POST", "/app/api/sessions/patch", {
      owner: ADMIN_OWNER,
      body: { sessionKey: adminSess.data.session.key, readOnly: true },
    });
    const roRes = await callPcMcp(capturedMcpSpec, [
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "transfer", arguments: { from: "pc1", to: "pc2", paths: ["hello.txt"] } } },
    ]);
    const roPayload = JSON.parse(roRes[0].result.content[0].text);
    assert.equal(roPayload.ok, false);
    assert.equal(roPayload.readOnlyBlocked, true);

    const sessionKey = adminSess.data.session.key;
    const previous = capturedMcpSpec;
    const change = await apiCall(port, "POST", "/app/api/sessions/workspace", {
      owner: ADMIN_OWNER, body: { sessionKey, ...pc2 },
    });
    assert.equal(change.status, 200);
    const stale = await callPcMcp(previous, ["status", "read", "exec", "transfer"].map((name, i) => ({
      jsonrpc: "2.0", id: 20 + i, method: "tools/call", params: { name, arguments: { pc: "pc1" } },
    })));
    assert.equal(stale.length, 4);
    for (const reply of stale) assert.equal(JSON.parse(reply.result.content[0].text).staleWorkspace, true);
    turnGate?.resolve();
    turnGate = null;
    for (let i = 0; i < 60 && chatOrchestrator.getActiveRun(sessionKey); i++) await new Promise(r => setTimeout(r, 15));
    await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER, body: { sessionKey, message: "check pc2", clientDeviceId: dev1Id },
    });
    await new Promise(r => setTimeout(r, 120));
    assert.match(capturedHint, /pc2 = DESKTOP-U98VK0F/);
    assert.equal(capturedSender, "");
    const single = await callPcMcp(capturedMcpSpec, [
      { jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: "status", arguments: {} } },
      { jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "read", arguments: { pc: "pc1", path: "hello.txt" } } },
    ]);
    assert.equal(JSON.parse(single[0].result.content[0].text).pc, "pc2");
    assert.equal(JSON.parse(single[1].result.content[0].text).ok, false);
  } finally {
    turnGate?.resolve();
    turnGate = null;
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Telegram status reactions classify tools, trigger stall timers, and work in DM root (threadId=0)", async (t) => {
  assert.equal(emojiForTool("search_web"), "⚡");
  assert.equal(emojiForTool("mcp_pc_exec"), "👨‍💻");
  assert.equal(emojiForTool("transfer"), "🔥");
  assert.equal(emojiForTool(""), "👨‍💻");

  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const calls = [];
  const feedback = createTurnFeedback({
    owner: ADMIN_OWNER,
    threadId: 0,
    messageId: 42,
    stallSoftMs: 2500,
    stallHardMs: 5000,
    call: async (method, body) => {
      calls.push({ method, body });
      return { ok: true };
    },
  });
  const tick = async (ms) => {
    await new Promise(setImmediate);
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
  const emojis = () =>
    calls.filter((c) => c.method === "setMessageReaction").map((c) => c.body.reaction[0].emoji);

  // DM root must NOT send message_thread_id
  const firstTyping = calls.find((c) => c.method === "sendChatAction");
  assert.ok(firstTyping);
  assert.equal("message_thread_id" in firstTyping.body, false);

  feedback.tool("search_web");
  await tick(1200);
  feedback.tool("transfer");
  await tick(1200);
  assert.deepEqual(emojis(), ["👀", "⚡", "🔥"]);

  // Silence triggers soft stall (🥱) then hard stall (😨)
  await tick(2600);
  assert.equal(emojis().at(-1), "🥱");
  await tick(2600);
  assert.equal(emojis().at(-1), "😨");

  feedback.finish("complete");
  await tick(1200);
  assert.equal(emojis().at(-1), "👍");
});

test("Standalone Telegram poller handles DM, topics, commands, voice STT, status reactions, and access approval without OpenClaw", async () => {
  const tmp = makeTempDir("amadeus-tg-poller-");
  const userBase = path.join(tmp, "user-repos");
  const tgCalls = [];
  let nextMsgId = 500;

  const mockFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("/file/bot")) {
      return new Response(Buffer.from("FAKE_AUDIO_BYTES"), { status: 200 });
    }
    const m = u.match(/\/bot[^/]+\/([A-Za-z0-9_]+)/);
    const method = m ? m[1] : "";
    const body = typeof opts.body === "string" ? JSON.parse(opts.body) : {};
    tgCalls.push({ method, body: opts.body instanceof FormData ? opts.body : body });
    if (method === "getFile") {
      return Response.json({ ok: true, result: { file_path: "voice/sample.ogg", file_size: 16 } });
    }
    if (method === "sendMessage") {
      return Response.json({ ok: true, result: { message_id: ++nextMsgId } });
    }
    return Response.json({ ok: true, result: true });
  };

  const seenPrompts = [];
  const fakeCodex = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [
      { id: "openai/gpt-6.2-astra", shortId: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai", engine: "codex", reasoning: true, thinkingOptions: ["low", "medium", "high"], isDefault: true },
      { id: "openai/gpt-5-mini", shortId: "gpt-5-mini", name: "GPT-5 Mini", provider: "openai", engine: "codex", reasoning: true, thinkingOptions: ["low", "medium"], isDefault: false },
    ],
    getRateLimits: async () => ({
      ok: true,
      providers: [{ displayName: "Codex", plan: "pro", windows: [{ label: "5ч", remainingPercent: 88, resetAt: 0 }] }],
    }),
    runTurn: async ({ text, onTool, onDelta }) => {
      seenPrompts.push(text);
      onTool?.("search_web");
      onDelta?.(`ответ: ${text}`);
      return {
        status: "complete",
        text: `ответ: ${text}`,
        engineThreadId: "thr_tg_1",
        engineTurnId: "trn_tg_1",
        tools: ["search_web"],
        execs: [],
        diffs: [],
        generatedPaths: [],
      };
    },
    abortTurn: async () => true,
    answerQuestion: async () => ({ ok: false }),
    forkSession: async () => ({ engineThreadId: "" }),
    rewindSession: async () => ({ ok: true }),
    compactSession: async () => ({ ok: true }),
    shutdownAll: () => {},
  };
  const fakeAgy = {
    name: "agy",
    isAvailable: () => false,
    listModels: async () => [],
    getRateLimits: async () => ({ ok: false, items: [] }),
    runTurn: async () => ({ status: "complete", text: "", engineThreadId: "", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] }),
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    shutdownAll: () => {},
  };

  const cfg = makeOpenClawConfig();
  const { server, db, telegramPoller, shutdown } = createChatApiServer({
    openclawConfig: cfg,
    openclawDir: tmp,
    dbPath: path.join(tmp, "amadeus.db"),
    projectsPath: path.join(tmp, "projects.json"),
    accessRequestsPath: path.join(tmp, "access-requests.json"),
    internalKey: INTERNAL_KEY,
    vmOpts: { userBase },
    pilot: async ({ action }) => action === "invite" ? { invite: "test-invite" } : { devices: [], bindings: [] },
    distRoot: tmp,
    codexEngine: fakeCodex,
    agyEngine: fakeAgy,
    fetchImpl: mockFetch,
    enableTelegramPoller: false,
    transcribeAudio: async () => ({ ok: true, text: "привет из голосового" }),
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    // 1. Non-allowed user sends /start -> recorded in amadeus.db tg_users -> admin approves via inline button!
    const NEW_USER = "777000111";
    await telegramPoller.processUpdate({
      update_id: 1001,
      message: {
        message_id: 10,
        from: { id: Number(NEW_USER), is_bot: false, username: "newbie_dev", first_name: "Newbie" },
        chat: { id: Number(NEW_USER), type: "private" },
        text: "/start",
      },
    });
    assert.equal(db.findOwnerByTgUsername("@newbie_dev"), NEW_USER);
    assert.equal(db.getTgKv("poller_offset"), "1001");

    const accReqRes = await apiCall(port, "POST", "/app/auth/request-access", {
      internalOnly: true,
      body: { target: "@newbie_dev" },
    });
    assert.equal(accReqRes.status, 200);
    assert.equal(accReqRes.data.hasTelegramId, true);

    await telegramPoller.processUpdate({
      update_id: 1002,
      callback_query: {
        id: "cb_acc_1",
        from: { id: Number(ADMIN_OWNER), is_bot: false, username: "admin" },
        message: { message_id: 501, chat: { id: Number(ADMIN_OWNER), type: "private" } },
        data: `amadeus:acc:approve:${accReqRes.data.id}`,
      },
    });
    const allowedRes = await apiCall(port, "GET", "/internal/allowed-users", { internalOnly: true });
    assert.equal(allowedRes.status, 200);
    assert.ok(allowedRes.data.users.includes(NEW_USER));
    const platforms = ["amadeus:win", "amadeus:mac", "amadeus:android", "amadeus:ios"];
    const messagesForNewUser = tgCalls.filter(c => c.method === "sendMessage" && String(c.body.chat_id) === NEW_USER);
    assert.equal(messagesForNewUser.length, 2);
    assert.equal(messagesForNewUser[0].body.text, "нет доступа");
    assert.deepEqual(
      messagesForNewUser[0].body.reply_markup.inline_keyboard.flat().map(b => b.callback_data),
      ["amadeus:acc:request"]
    );
    assert.deepEqual(messagesForNewUser[1].body.reply_markup.inline_keyboard.flat().map(b => b.callback_data), platforms);

    // 1b. Non-allowed user requests access via Telegram inline button -> lands in admin panel & admin Telegram -> resolved in admin panel
    const TG_REQ_USER = "777000222";
    await telegramPoller.processUpdate({
      update_id: 10021,
      message: {
        message_id: 110,
        from: { id: Number(TG_REQ_USER), is_bot: false, username: "tg_requester", first_name: "Requester" },
        chat: { id: Number(TG_REQ_USER), type: "private" },
        text: "/start",
      },
    });
    const reqPromptMsg = tgCalls.filter(c => c.method === "sendMessage" && String(c.body.chat_id) === TG_REQ_USER);
    assert.equal(reqPromptMsg.length, 1);
    assert.equal(reqPromptMsg[0].body.text, "нет доступа");
    assert.deepEqual(
      reqPromptMsg[0].body.reply_markup.inline_keyboard.flat().map(b => b.callback_data),
      ["amadeus:acc:request"]
    );

    const adminNotifsBefore = tgCalls.filter(c => c.method === "sendMessage" && String(c.body.chat_id) === ADMIN_OWNER).length;
    await telegramPoller.processUpdate({
      update_id: 10022,
      callback_query: {
        id: "cb_req_user_1",
        from: { id: Number(TG_REQ_USER), is_bot: false, username: "tg_requester", first_name: "Requester" },
        message: { message_id: 111, chat: { id: Number(TG_REQ_USER), type: "private" } },
        data: "amadeus:acc:request",
      },
    });

    // User's prompt message is edited to "запрос отправлен" without buttons
    const reqUserEdits = tgCalls.filter(c => c.method === "editMessageText" && String(c.body.chat_id) === TG_REQ_USER);
    assert.ok(reqUserEdits.some(c => c.body.text === "запрос отправлен" && c.body.reply_markup.inline_keyboard.length === 0));

    // Admins receive Telegram card with approve/deny buttons
    const adminNotifsAfter = tgCalls.filter(c => c.method === "sendMessage" && String(c.body.chat_id) === ADMIN_OWNER);
    assert.equal(adminNotifsAfter.length, adminNotifsBefore + 1);
    const adminCard = adminNotifsAfter[adminNotifsAfter.length - 1];
    assert.match(adminCard.body.text, /@tg_requester/);
    const cardCallbacks = adminCard.body.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
    assert.ok(cardCallbacks.some(cb => cb.startsWith("amadeus:acc:approve:")));
    assert.ok(cardCallbacks.some(cb => cb.startsWith("amadeus:acc:deny:")));

    // Request also appears in admin panel API (/admin/api/users & /admin/api/access-requests)
    const adminUsersRes = await apiCall(port, "GET", "/admin/api/users", { owner: ADMIN_OWNER });
    assert.equal(adminUsersRes.status, 200);
    const pendingInUsers = adminUsersRes.data.accessRequests.find(r => r.telegramId === TG_REQ_USER);
    assert.ok(pendingInUsers, "access request from Telegram button must appear in /admin/api/users");
    const adminReqsRes = await apiCall(port, "GET", "/admin/api/access-requests", { owner: ADMIN_OWNER });
    assert.equal(adminReqsRes.status, 200);
    assert.ok(adminReqsRes.data.accessRequests.some(r => r.id === pendingInUsers.id));

    // Admin approves from admin panel -> user allowed, admin Telegram message edited, user notified with platform buttons
    const resolveApproveRes = await apiCall(port, "POST", "/admin/api/users/access-requests/resolve", {
      owner: ADMIN_OWNER,
      body: { id: pendingInUsers.id, decision: "approve" },
    });
    assert.equal(resolveApproveRes.status, 200);
    assert.equal(resolveApproveRes.data.status, "approved");
    assert.equal(resolveApproveRes.data.accessRequests.some(r => r.id === pendingInUsers.id), false);
    const allowedAfterPanel = await apiCall(port, "GET", "/internal/allowed-users", { internalOnly: true });
    assert.ok(allowedAfterPanel.data.users.includes(TG_REQ_USER));
    assert.ok(
      tgCalls.some(c => c.method === "editMessageText" && String(c.body.chat_id) === ADMIN_OWNER && /одобрен/i.test(c.body.text))
    );
    const approvedUserMsgs = tgCalls.filter(c => c.method === "sendMessage" && String(c.body.chat_id) === TG_REQ_USER);
    assert.deepEqual(
      approvedUserMsgs[approvedUserMsgs.length - 1].body.reply_markup.inline_keyboard.flat().map(b => b.callback_data),
      platforms
    );

    // 1c. Denying from admin panel removes pending request and does not allow user
    const TG_DENY_USER = "777000333";
    await telegramPoller.processUpdate({
      update_id: 10023,
      callback_query: {
        id: "cb_req_user_2",
        from: { id: Number(TG_DENY_USER), is_bot: false, username: "tg_denied", first_name: "Denied" },
        message: { message_id: 121, chat: { id: Number(TG_DENY_USER), type: "private" } },
        data: "amadeus:acc:request",
      },
    });
    const denyReqsRes = await apiCall(port, "GET", "/admin/api/access-requests", { owner: ADMIN_OWNER });
    const denyReq = denyReqsRes.data.accessRequests.find(r => r.telegramId === TG_DENY_USER);
    assert.ok(denyReq);
    const resolveDenyRes = await apiCall(port, "POST", "/admin/api/users/access-requests/resolve", {
      owner: ADMIN_OWNER,
      body: { id: denyReq.id, decision: "deny" },
    });
    assert.equal(resolveDenyRes.status, 200);
    assert.equal(resolveDenyRes.data.status, "denied");
    assert.equal(resolveDenyRes.data.accessRequests.some(r => r.id === denyReq.id), false);
    const allowedAfterDeny = await apiCall(port, "GET", "/internal/allowed-users", { internalOnly: true });
    assert.equal(allowedAfterDeny.data.users.includes(TG_DENY_USER), false);

    // Manual admin upsert granting access also sends installer buttons once, without duplicating on edits
    const MANUAL_USER = "555555555";
    const manualDenied = await apiCall(port, "POST", "/admin/api/users/upsert", {
      owner: ADMIN_OWNER,
      body: { id: MANUAL_USER, username: "manual_dev", allowed: false },
    });
    assert.equal(manualDenied.status, 200);
    assert.equal(tgCalls.filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === MANUAL_USER).length, 0);

    const manualGranted = await apiCall(port, "POST", "/admin/api/users/upsert", {
      owner: ADMIN_OWNER,
      body: { id: MANUAL_USER, username: "manual_dev", allowed: true },
    });
    assert.equal(manualGranted.status, 200);
    const manualMsgs1 = tgCalls.filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === MANUAL_USER);
    assert.equal(manualMsgs1.length, 1);
    assert.deepEqual(manualMsgs1[0].body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), platforms);

    const manualEdited = await apiCall(port, "POST", "/admin/api/users/upsert", {
      owner: ADMIN_OWNER,
      body: { id: MANUAL_USER, username: "manual_dev", allowed: true, note: "updated" },
    });
    assert.equal(manualEdited.status, 200);
    assert.equal(tgCalls.filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === MANUAL_USER).length, 1);

    // 2. Allowed user writes in DM root (no threadId) -> auto-creates DM session + status reactions + reply without thread_id
    await telegramPoller.processUpdate({
      update_id: 1003,
      message: {
        message_id: 21,
        from: { id: Number(USER_OWNER), is_bot: false, username: "friend" },
        chat: { id: Number(USER_OWNER), type: "private" },
        text: "как дела в лс?",
      },
    });
    await new Promise((r) => setTimeout(r, 150));

    const dmSess = db.findSessionByTgThread(USER_OWNER, 0);
    assert.ok(dmSess, "DM root session should be auto-created with tgThreadId=0");
    assert.equal(dmSess.tgThreadId, 0);
    assert.equal(dmSess.tgMirrorEnabled, true);
    assert.ok(seenPrompts.some((p) => p.includes("как дела в лс?")));

    const reactionsFor21 = tgCalls
      .filter((c) => c.method === "setMessageReaction" && c.body.message_id === 21)
      .map((c) => c.body.reaction[0].emoji);
    assert.ok(reactionsFor21.includes("👀"), "Initial 👀 reaction must be sent");

    const dmReply = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === USER_OWNER && String(c.body.text).includes("как дела в лс?"));
    assert.ok(dmReply, "Reply should be delivered to DM root");
    assert.equal("message_thread_id" in dmReply.body, false);

    // 3. /new in DM root starts a fresh DM session
    await telegramPoller.processUpdate({
      update_id: 1004,
      message: {
        message_id: 22,
        from: { id: Number(USER_OWNER), is_bot: false, username: "friend" },
        chat: { id: Number(USER_OWNER), type: "private" },
        text: "/new",
      },
    });
    const dmSess2 = db.findSessionByTgThread(USER_OWNER, 0);
    assert.ok(dmSess2 && dmSess2.key !== dmSess.key);

    // Creating a topic alone publishes an empty dialog, including when Telegram redelivers the event.
    const serviceMessage = {
      message_id: 720, message_thread_id: 720,
      from: { id: Number(USER_OWNER), is_bot: false },
      chat: { id: Number(USER_OWNER), type: "private" },
      forum_topic_created: { name: "планы" },
    };
    const sessions = async (owner) => (await apiCall(port, "GET", "/app/api/sessions", { owner })).data;
    const beforeCreate = await sessions(USER_OWNER);
    const turnsBefore = seenPrompts.length;
    await Promise.all([1, 2].map(() => telegramPoller.processUpdate({ message: serviceMessage })));
    const afterCreate = await sessions(USER_OWNER);
    const imported = afterCreate.sessions.filter((s) => s.tgThreadId === 720);
    assert.equal(afterCreate.sessions.length, beforeCreate.sessions.length + 1);
    assert.equal(afterCreate.seq, beforeCreate.seq + 1);
    assert.equal(imported.length, 1);
    assert.equal(imported[0].title, "планы");
    assert.equal(imported[0].tgMirrorEnabled, true);
    assert.equal(db.listMessages(imported[0].key).length, 0);
    assert.equal(seenPrompts.length, turnsBefore);
    assert.ok(!(await sessions(ADMIN_OWNER)).sessions.some((s) => s.key === imported[0].key));
    await telegramPoller.processUpdate({ message: { ...serviceMessage, message_id: 721,
      forum_topic_created: undefined, text: "первая запись" } });
    assert.equal(db.findSessionByTgThread(USER_OWNER, 720).key, imported[0].key);
    assert.equal(db.listMessages(imported[0].key)[0].text, "первая запись");

    await telegramPoller.processUpdate({ message: { ...serviceMessage, message_id: 730,
      message_thread_id: undefined, forum_topic_created: { name: "New Topic", is_name_implicit: true } } });
    assert.equal(db.findSessionByTgThread(USER_OWNER, 730).title, "новый диалог");

    // 4. Voice message in a new topic (threadId=777) -> downloaded + transcribed + new topic session
    await telegramPoller.processUpdate({
      update_id: 1005,
      message: {
        message_id: 30,
        message_thread_id: 777,
        from: { id: Number(USER_OWNER), is_bot: false, username: "friend" },
        chat: { id: Number(USER_OWNER), type: "private" },
        voice: { file_id: "voice_file_1", mime_type: "audio/ogg" },
      },
    });
    await new Promise((r) => setTimeout(r, 150));
    const topicSess = db.findSessionByTgThread(USER_OWNER, 777);
    assert.ok(topicSess);
    assert.ok(seenPrompts.some((p) => p.includes("привет из голосового")));

    // 5. /limits and /think callback work cleanly
    await telegramPoller.processUpdate({
      update_id: 1006,
      message: {
        message_id: 31,
        message_thread_id: 777,
        from: { id: Number(USER_OWNER), is_bot: false, username: "friend" },
        chat: { id: Number(USER_OWNER), type: "private" },
        text: "/limits",
      },
    });
    assert.ok(tgCalls.some((c) => c.method === "sendMessage" && String(c.body.text).includes("осталось 88%")));

    await telegramPoller.processUpdate({
      update_id: 1007,
      callback_query: {
        id: "cb_think_1",
        from: { id: Number(USER_OWNER), is_bot: false, username: "friend" },
        message: { message_id: 505, message_thread_id: 777, chat: { id: Number(USER_OWNER), type: "private" } },
        data: "amadeus:think:high",
      },
    });
    assert.equal(db.getSession(topicSess.key, USER_OWNER).thinkingLevel, "high");

    const from = { id: Number(USER_OWNER), is_bot: false };
    const chat = { id: from.id, type: "private" };
    const msg = { from, chat, message_id: 810, message_thread_id: 777 };
    const startCalls = tgCalls.length;
    const turnCount = seenPrompts.length;
    for (let i = 0; i < 2; i++) {
      await telegramPoller.processUpdate({ message: { from, chat, message_id: 811 + i, text: "/start" } });
    }
    const welcomes = tgCalls.slice(startCalls).filter(call => call.method === "sendMessage");
    assert.equal(welcomes.length, 2);
    assert.ok(welcomes.every(call => call.body.parse_mode === "HTML"));
    for (const { body } of welcomes) {
      assert.ok(body.text.includes("?start=installer"));
      assert.deepEqual(body.reply_markup.inline_keyboard.flat().map(b => b.callback_data), platforms);
    }
    const pins = tgCalls.slice(startCalls).filter(call => call.method === "pinChatMessage");
    assert.equal(pins.length, 1);
    assert.equal(pins[0].body.chat_id, USER_OWNER);
    assert.equal(pins[0].body.disable_notification, true);
    await telegramPoller.processUpdate({ callback_query: {
      id: "cb_pinned_mac", from, message: { chat, message_id: pins[0].body.message_id }, data: "amadeus:mac",
    } });
    assert.equal(tgCalls.at(-1).method, "sendMessage");
    assert.ok(tgCalls.at(-1).body.reply_markup.inline_keyboard.flat().some(b => b.callback_data === "amadeus:intel"));
    for (const text of ["/amadeus", "/start installer"]) {
      await telegramPoller.processUpdate({ message: { ...msg, text } });
      const picker = tgCalls.at(-1).body;
      assert.equal(picker.message_thread_id, 777);
      assert.ok(picker.reply_markup.inline_keyboard.flat().some(b => b.callback_data === "amadeus:win"));
    }
    assert.equal(seenPrompts.length, turnCount);
    fs.writeFileSync(path.join(tmp, "KurisuConnect.exe"), "fixture");
    await telegramPoller.processUpdate({ callback_query: { id: "cb_installer", from, message: msg, data: "amadeus:win" } });
    const documents = tgCalls.filter(call => call.method === "sendDocument");
    assert.equal(documents.length, 1);
    const form = documents[0].body;
    assert.equal(form.get("chat_id"), USER_OWNER);
    assert.equal(form.get("message_thread_id"), "777");
    assert.deepEqual(JSON.parse(form.get("reply_parameters")), { message_id: msg.message_id });
    const file = form.get("document");
    assert.equal(file.name, "Amadeus-Windows.exe");
    assert.equal(file.size, 7 + 128);
    assert.ok((await file.text()).startsWith("fixtureKURISU-CONNECT/1\ntest-invite\n"));

    const iosCallback = { from, message: msg, data: "amadeus:ios" };
    await telegramPoller.processUpdate({ callback_query: { ...iosCallback, id: "ios_web" } });
    const web = tgCalls.findLast(call => call.method === "sendMessage").body;
    assert.match(web.text, /https:\/\/amadeus\.master-ferrari\.com\/app\//);
    assert.match(web.text, /логин Telegram/);
    assert.equal(web.reply_markup, undefined);

    fs.writeFileSync(path.join(tmp, "Amadeus-iOS.ipa"), "ipa fixture");
    await telegramPoller.processUpdate({ callback_query: { ...iosCallback, id: "ios_file" } });
    const ios = tgCalls.findLast(call => call.method === "sendDocument").body;
    assert.equal(ios.get("document").name, "Amadeus-iOS.ipa");
    assert.match(ios.get("caption"), /^Но, скорее всего, установить этот файл прямо из Telegram не выйдет/);
    assert.ok(ios.get("caption").endsWith(web.text));
    assert.equal(ios.has("reply_markup"), false);
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("desktop update modal starts once, shows progress and offers retry or manual download", async (t) => {
  const { registerHooks } = await import("node:module");
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const url = spec.startsWith("/app/") ? new URL("./public/" + spec.slice(5), import.meta.url).href : spec;
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());
  const { buildModalOverlay } = await import("./public/modules/modals.js");
  for (const platform of ["windows", "darwin"]) {
    const state = { cols: 80, rows: 30, platform, desktopVersion: "2.3.7", modal: { kind: "update-desktop" } };
    const gate = Promise.withResolvers();
    let calls = 0;
    const native = { selfUpdate() { calls++; return gate.promise; } };
    const ctx = { state, getNative: () => native, draw() {} };
    const item = id => buildModalOverlay(ctx).items.find(entry => entry.id === id);
    const start = item("upd-auto").onActivate;
    const pending = start();
    await start();
    assert.equal(calls, 1);
    assert.ok(item("upd-auto").disabled);
    assert.ok(item("upd-win").disabled);
    Object.assign(state.selfUpdate, { downloaded: 50, total: 100 });
    assert.match(item("upd-progress").text, /50%/);
    gate.reject("нет доступа");
    await pending;
    assert.equal(item("upd-err-0").text, "нет доступа");
    assert.ok(!item("upd-auto").disabled);
    assert.ok(!item("upd-win").disabled);
    ctx.getNative = () => ({});
    assert.equal(item("upd-auto"), undefined);
    assert.ok(item("upd-mac-arm"));
    ctx.getNative = () => null;
    assert.equal(item("upd-auto"), undefined);
    assert.ok(item("upd-win"));
  }
});

test("live desktop release version updates without reload or server restart", async () => {
  const { parseDesktopReleaseVersion, latestDesktopVersion, isDesktopOutdated, formatSelfUpdateStatus } = await import(
    "./public/modules/formatters.js"
  );
  const { getDesktopLatestVersion } = await import("./routes/helpers.mjs");

  assert.equal(parseDesktopReleaseVersion('export const DESKTOP_LATEST_VERSION = "9.8.7";\n'), "9.8.7");
  assert.equal(parseDesktopReleaseVersion("garbage"), "");

  assert.match(
    formatSelfUpdateStatus({ stage: "downloading", downloaded: 5 * 1024 * 1024, total: 10 * 1024 * 1024, percent: 50 }, 10),
    /^█████░░░░░ 50% · 5\.0 мб \/ 10\.0 мб$/
  );
  assert.match(
    formatSelfUpdateStatus({ stage: "restarting", message: "перезапуск Amadeus…" }, 8),
    /^████████ 100% · перезапуск Amadeus…$/
  );
  assert.equal(
    formatSelfUpdateStatus({ stage: "error", message: "нет прав записи" }, 8),
    "нет прав записи"
  );

  const fakeState = {
    desktopVersion: "2.3.5",
    desktopLatestVersion: "9.8.7",
    me: { desktopLatestVersion: "2.3.5" },
  };
  assert.equal(latestDesktopVersion(fakeState), "9.8.7");
  assert.equal(isDesktopOutdated(fakeState, true), true);
  assert.equal(isDesktopOutdated({ ...fakeState, desktopVersion: "9.8.7" }, true), false);
  // Server-reported live version (e.g. from Hub) must not be overridden by a higher static desktop-release.js
  const hubLowerState = { desktopVersion: "3.11.8", desktopLatestVersion: "", me: { desktopLatestVersion: "3.11.8" } };
  assert.equal(latestDesktopVersion(hubLowerState), "3.11.8");
  assert.equal(isDesktopOutdated(hubLowerState, true), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-rel-"));
  try {
    const file = path.join(tmp, "desktop-release.js");
    fs.writeFileSync(file, 'export const DESKTOP_LATEST_VERSION = "2.3.6";\n');
    assert.equal(getDesktopLatestVersion(file), "2.3.6");
    fs.writeFileSync(file, 'export const DESKTOP_LATEST_VERSION = "2.4.0";\n');
    assert.equal(getDesktopLatestVersion(file), "2.4.0");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("project group order persists per owner, prunes deleted projects, and syncs via API and SSE", async () => {
  const { createProjectsStore } = await import("./projects.mjs");
  const tmp = makeTempDir("amadeus-proj-order-");
  const projectsPath = path.join(tmp, "projects.json");
  try {
    // 1. Direct store persistence, normalization, isolation, and delete pruning
    const store1 = createProjectsStore({ filePath: projectsPath });
    const a1 = store1.create(ADMIN_OWNER, { name: "Альфа" });
    const a2 = store1.create(ADMIN_OWNER, { name: "Бета" });
    const u1 = store1.create(USER_OWNER, { name: "Чужой" });

    assert.deepEqual(store1.getProjectOrder(ADMIN_OWNER), []);
    assert.deepEqual(
      store1.setProjectOrder(ADMIN_OWNER, ["__ungrouped__", a2.id, u1.id, "missing", a2.id, a1.id]),
      ["__ungrouped__", a2.id, a1.id]
    );
    assert.deepEqual(store1.getProjectOrder(USER_OWNER), []);
    assert.throws(() => store1.setProjectOrder(ADMIN_OWNER, "not-an-array"), { status: 400 });

    const store2 = createProjectsStore({ filePath: projectsPath });
    assert.deepEqual(store2.getProjectOrder(ADMIN_OWNER), ["__ungrouped__", a2.id, a1.id]);
    assert.deepEqual(store2.getProjectOrder(USER_OWNER), []);

    store2.remove(a2.id, ADMIN_OWNER);
    assert.deepEqual(store2.getProjectOrder(ADMIN_OWNER), ["__ungrouped__", a1.id]);

    const store3 = createProjectsStore({ filePath: projectsPath });
    assert.deepEqual(store3.getProjectOrder(ADMIN_OWNER), ["__ungrouped__", a1.id]);

    // 2. Full HTTP API + SSE broadcast test
    const apiTmp = path.join(tmp, "api");
    fs.mkdirSync(apiTmp, { recursive: true });
    const { server, eventBus, shutdown } = createChatApiServer({
      openclawConfig: makeOpenClawConfig(),
      openclawDir: path.join(apiTmp, "openclaw"),
      dbPath: path.join(apiTmp, "amadeus.db"),
      adminMetaPath: path.join(apiTmp, "admin-users.json"),
      selfChatPath: path.join(apiTmp, "self-chat.json"),
      projectsPath: path.join(apiTmp, "projects.json"),
      artifactsPath: path.join(apiTmp, "artifacts.json"),
      internalKey: INTERNAL_KEY,
      pilot: async () => ({ devices: [], bindings: [], requests: [] }),
      vmOpts: { userBase: path.join(apiTmp, "user-repos") },
      codexEngine: { name: "codex", isAvailable: () => true, listModels: async () => [] },
      agyEngine: { name: "agy", isAvailable: () => true, listModels: async () => [] },
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;

    const sseFrames = [];
    const fakeReq = { headers: {}, on: () => {} };
    const fakeRes = {
      writeHead: () => {},
      write: (chunk) => sseFrames.push(String(chunk)),
      on: () => {},
    };
    const detach = eventBus.attachClient(ADMIN_OWNER, fakeReq, fakeRes);

    try {
      const p1 = (await apiCall(port, "POST", "/app/api/projects", { owner: ADMIN_OWNER, body: { name: "Первый" } })).data.project;
      const p2 = (await apiCall(port, "POST", "/app/api/projects", { owner: ADMIN_OWNER, body: { name: "Второй" } })).data.project;
      const up = (await apiCall(port, "POST", "/app/api/projects", { owner: USER_OWNER, body: { name: "Юзерский" } })).data.project;

      const initSessions = await apiCall(port, "GET", "/app/api/sessions", { owner: ADMIN_OWNER });
      assert.equal(initSessions.status, 200);
      assert.deepEqual(initSessions.data.projectOrder, []);

      const badRes = await apiCall(port, "POST", "/app/api/projects/order", {
        owner: ADMIN_OWNER,
        body: { order: "bad" },
      });
      assert.equal(badRes.status, 400);

      sseFrames.length = 0;
      const saveRes = await apiCall(port, "POST", "/app/api/projects/order", {
        owner: ADMIN_OWNER,
        body: { order: [p2.id, "__ungrouped__", up.id, p1.id, p2.id], clientId: "dev-a" },
      });
      assert.equal(saveRes.status, 200);
      assert.deepEqual(saveRes.data.projectOrder, [p2.id, "__ungrouped__", p1.id]);

      const orderEventFrame = sseFrames.find((f) => f.includes("project_order_changed"));
      assert.ok(orderEventFrame, "Should broadcast project_order_changed over SSE");
      assert.match(orderEventFrame, /event: sessions/);
      const dataLine = orderEventFrame.split("\n").find((line) => line.startsWith("data: "));
      const payload = JSON.parse(dataLine.slice(6));
      assert.equal(payload.action, "project_order_changed");
      assert.equal(payload.clientId, "dev-a");
      assert.deepEqual(payload.projectOrder, [p2.id, "__ungrouped__", p1.id]);

      const afterSessions = await apiCall(port, "GET", "/app/api/sessions", { owner: ADMIN_OWNER });
      assert.deepEqual(afterSessions.data.projectOrder, [p2.id, "__ungrouped__", p1.id]);

      const afterProjects = await apiCall(port, "GET", "/app/api/projects", { owner: ADMIN_OWNER });
      assert.deepEqual(afterProjects.data.projectOrder, [p2.id, "__ungrouped__", p1.id]);

      const otherUserSessions = await apiCall(port, "GET", "/app/api/sessions", { owner: USER_OWNER });
      assert.deepEqual(otherUserSessions.data.projectOrder, []);

      const delRes = await apiCall(port, "POST", "/app/api/projects/delete", {
        owner: ADMIN_OWNER,
        body: { id: p2.id, mode: "dissolve" },
      });
      assert.equal(delRes.status, 200);
      assert.deepEqual(delRes.data.projectOrder, ["__ungrouped__", p1.id]);
    } finally {
      detach();
      shutdown();
      await new Promise((r) => server.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Group and ungrouped default chat settings persist permission mode (readOnly/autoApprove) and inherit into new sessions", async () => {
  const { createProjectsStore } = await import("./projects.mjs");
  const tmp = makeTempDir("amadeus-group-perms-");
  try {
    // 1. Store-level persistence and mutual-exclusion normalization
    const filePath = path.join(tmp, "projects-store.json");
    const store1 = createProjectsStore({ filePath });
    const pAsk = store1.create(ADMIN_OWNER, { name: "ask-proj" });
    assert.equal(pAsk.defaults.readOnly, false);
    assert.equal(pAsk.defaults.autoApprove, false);

    const pAllow = store1.create(ADMIN_OWNER, {
      name: "allow-proj",
      defaults: { readOnly: false, autoApprove: true },
    });
    assert.equal(pAllow.defaults.readOnly, false);
    assert.equal(pAllow.defaults.autoApprove, true);

    const pConflict = store1.create(ADMIN_OWNER, {
      name: "ro-proj",
      defaults: { readOnly: true, autoApprove: true },
    });
    assert.equal(pConflict.defaults.readOnly, true);
    assert.equal(pConflict.defaults.autoApprove, false);

    // Partial patch switching from readOnly -> autoApprove clears readOnly
    const patchedAllow = store1.patch(pConflict.id, ADMIN_OWNER, { defaults: { autoApprove: true } });
    assert.equal(patchedAllow.defaults.readOnly, false);
    assert.equal(patchedAllow.defaults.autoApprove, true);

    // Patch back to readOnly clears autoApprove
    const patchedRo = store1.patch(pConflict.id, ADMIN_OWNER, { defaults: { readOnly: true } });
    assert.equal(patchedRo.defaults.readOnly, true);
    assert.equal(patchedRo.defaults.autoApprove, false);

    const ugSaved = store1.setUngroupedDefaults(ADMIN_OWNER, { readOnly: false, autoApprove: true });
    assert.equal(ugSaved.readOnly, false);
    assert.equal(ugSaved.autoApprove, true);

    // Reload from disk and verify persistence
    const store2 = createProjectsStore({ filePath });
    assert.equal(store2.getForOwner(pAllow.id, ADMIN_OWNER).defaults.autoApprove, true);
    assert.equal(store2.getForOwner(pConflict.id, ADMIN_OWNER).defaults.readOnly, true);
    assert.equal(store2.getForOwner(pConflict.id, ADMIN_OWNER).defaults.autoApprove, false);
    assert.equal(store2.getUngroupedDefaults(ADMIN_OWNER).autoApprove, true);
    assert.equal(store2.getUngroupedDefaults(ADMIN_OWNER).readOnly, false);

    // 2. Full HTTP API + createDialog inheritance
    const apiTmp = path.join(tmp, "api");
    fs.mkdirSync(apiTmp, { recursive: true });
    const { server, pcWorkspaceProxy, chatOrchestrator, shutdown } = createChatApiServer({
      openclawConfig: makeOpenClawConfig(),
      openclawDir: path.join(apiTmp, "openclaw"),
      dbPath: path.join(apiTmp, "amadeus.db"),
      adminMetaPath: path.join(apiTmp, "admin-users.json"),
      selfChatPath: path.join(apiTmp, "self-chat.json"),
      projectsPath: path.join(apiTmp, "projects.json"),
      artifactsPath: path.join(apiTmp, "artifacts.json"),
      internalKey: INTERNAL_KEY,
      pilot: async () => ({ devices: [], bindings: [], requests: [] }),
      vmOpts: { userBase: path.join(apiTmp, "user-repos") },
      codexEngine: { name: "codex", isAvailable: () => true, listModels: async () => [] },
      agyEngine: { name: "agy", isAvailable: () => true, listModels: async () => [] },
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;

    try {
      const createdProj = await apiCall(port, "POST", "/app/api/projects", {
        owner: ADMIN_OWNER,
        body: { name: "auto-group", defaults: { autoApprove: true, readOnly: false, mirrorTelegram: false } },
      });
      assert.equal(createdProj.status, 200);
      assert.equal(createdProj.data.project.defaults.autoApprove, true);
      assert.equal(createdProj.data.project.defaults.readOnly, false);

      const projId = createdProj.data.project.id;
      const sInheritedAllow = await apiCall(port, "POST", "/app/api/sessions", {
        owner: ADMIN_OWNER,
        body: { title: "from-allow-group", projectId: projId, mirrorTelegram: false },
      });
      assert.equal(sInheritedAllow.status, 200);
      assert.equal(sInheritedAllow.data.session.autoApprove, true);
      assert.equal(sInheritedAllow.data.session.readOnly, false);

      // Patch group defaults to readOnly (even with autoApprove: true in request, readOnly wins)
      const patchedProj = await apiCall(port, "POST", "/app/api/projects/patch", {
        owner: ADMIN_OWNER,
        body: { id: projId, defaults: { readOnly: true, autoApprove: true } },
      });
      assert.equal(patchedProj.status, 200);
      assert.equal(patchedProj.data.project.defaults.readOnly, true);
      assert.equal(patchedProj.data.project.defaults.autoApprove, false);

      const sInheritedRo = await apiCall(port, "POST", "/app/api/sessions", {
        owner: ADMIN_OWNER,
        body: { title: "from-ro-group", projectId: projId, mirrorTelegram: false },
      });
      assert.equal(sInheritedRo.status, 200);
      assert.equal(sInheritedRo.data.session.readOnly, true);
      assert.equal(sInheritedRo.data.session.autoApprove, false);

      // Explicit override to autoApprove on readOnly group clears readOnly
      const sOverrideAllow = await apiCall(port, "POST", "/app/api/sessions", {
        owner: ADMIN_OWNER,
        body: { title: "override-allow", projectId: projId, autoApprove: true, mirrorTelegram: false },
      });
      assert.equal(sOverrideAllow.status, 200);
      assert.equal(sOverrideAllow.data.session.readOnly, false);
      assert.equal(sOverrideAllow.data.session.autoApprove, true);

      // Ungrouped defaults -> readOnly
      const ugRes = await apiCall(port, "POST", "/app/api/projects/ungrouped-defaults", {
        owner: ADMIN_OWNER,
        body: { defaults: { readOnly: true, autoApprove: false } },
      });
      assert.equal(ugRes.status, 200);
      assert.equal(ugRes.data.ungroupedDefaults.readOnly, true);
      assert.equal(ugRes.data.ungroupedDefaults.autoApprove, false);

      const sUngroupedRo = await apiCall(port, "POST", "/app/api/sessions", {
        owner: ADMIN_OWNER,
        body: { title: "ungrouped-ro", mirrorTelegram: false },
      });
      assert.equal(sUngroupedRo.status, 200);
      assert.equal(sUngroupedRo.data.session.readOnly, true);
      assert.equal(sUngroupedRo.data.session.autoApprove, false);
    } finally {
      shutdown();
      await new Promise((r) => server.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("formatNotificationTitle uses project name when assigned, otherwise dialog title", () => {
  const projects = [
    { id: "proj-1", name: "  Kurisu  " },
    { id: "proj-empty", name: "   " },
  ];
  const sessions = [
    { key: "s-proj", projectId: "proj-1", title: "уведомления" },
    { key: "s-no-proj", projectId: "", title: "рецепт   блинов" },
    { key: "s-ungrouped", projectId: "__ungrouped__", title: "разговор" },
    { key: "s-missing-proj", projectId: "proj-deleted", title: "старый чат" },
    { key: "s-empty-proj", projectId: "proj-empty", title: "запасной заголовок" },
    { key: "s-untitled", projectId: "", title: "   " },
  ];

  assert.equal(
    formatNotificationTitle({ sessionKey: "s-proj", sessions, projects, fallback: "курису ответила" }),
    "Amadeus · Kurisu"
  );
  assert.equal(
    formatNotificationTitle({ sessionKey: "s-no-proj", sessions, projects, fallback: "курису ответила" }),
    "Amadeus · рецепт блинов"
  );
  assert.equal(
    formatNotificationTitle({ sessionKey: "s-ungrouped", sessions, projects, fallback: "курису ответила" }),
    "Amadeus · разговор"
  );
  assert.equal(
    formatNotificationTitle({ sessionKey: "s-missing-proj", sessions, projects, fallback: "курису ответила" }),
    "Amadeus · старый чат"
  );
  assert.equal(
    formatNotificationTitle({ sessionKey: "s-empty-proj", sessions, projects, fallback: "курису ответила" }),
    "Amadeus · запасной заголовок"
  );
  assert.equal(
    formatNotificationTitle({ sessionKey: "s-untitled", sessions, projects, fallback: "курису ответила" }),
    "Amadeus · курису ответила"
  );
  assert.equal(
    formatNotificationTitle({ sessionKey: "unknown", sessions, projects, fallback: "вопрос от курису" }),
    "Amadeus · вопрос от курису"
  );
  assert.equal(
    formatNotificationTitle({ sessionKey: "unknown", sessions, projects }),
    "Amadeus"
  );
});

test("web links use the desktop browser bridge or a separate browser tab", (t) => {
  const original = globalThis.window;
  t.after(() => {
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  });
  const desktop = [], tabs = [];
  globalThis.window = {
    runtime: { BrowserOpenURL: url => desktop.push(url) },
    open: (...args) => tabs.push(args),
  };
  const url = "https://example.org/some%20page?q=1&x=2#section";
  openWebLink(url);
  openWebLink("http://localhost:3000/");
  for (const other of ["file:///tmp/test", "amadeus://chat/1", "https://"]) {
    openWebLink(other);
  }
  assert.deepEqual(desktop, [url, "http://localhost:3000/"]);
  assert.deepEqual(tabs, []);
  delete window.runtime;
  openWebLink(url);
  assert.deepEqual(tabs, [[url, "_blank", "noopener,noreferrer"]]);
});

test("limits modal renders unified 4-column table with burn rate", async (t) => {
  const {
    parseQuotaWindow,
    formatResetCompact,
    calcQuotaBurnRate,
    formatBurnRate,
    burnRateColor,
    calcQuotaBudget,
    formatQuotaBudget,
    quotaBudgetColor,
    formatAgyGroup,
  } = await import("./public/modules/formatters.js");

  const HOUR = 3600_000;
  const DAY = 86400_000;
  assert.deepEqual(parseQuotaWindow("7д"), { label: "7д", durationMs: 7 * DAY });
  assert.deepEqual(parseQuotaWindow("Weekly Limit (7d)"), { label: "7д", durationMs: 7 * DAY });
  assert.deepEqual(parseQuotaWindow("Five Hour Limit"), { label: "5ч", durationMs: 5 * HOUR });
  assert.deepEqual(parseQuotaWindow("5 часов", "5h"), { label: "5ч", durationMs: 5 * HOUR });
  assert.deepEqual(parseQuotaWindow("неделя", "7d"), { label: "7д", durationMs: 7 * DAY });
  assert.deepEqual(parseQuotaWindow("аудио / час"), { label: "1ч аудио", durationMs: HOUR });
  assert.deepEqual(parseQuotaWindow("запросы / день"), { label: "1д запр", durationMs: DAY });
  assert.deepEqual(parseQuotaWindow("токены / мин"), { label: "1м ток", durationMs: 60_000 });
  assert.deepEqual(parseQuotaWindow("Pro Quota"), { label: "pro quota", durationMs: 0 });

  assert.equal(formatAgyGroup("Gemini Models"), "gemini");
  assert.equal(formatAgyGroup("Claude and GPT models"), "claude / gpt");

  const now = new Date(2026, 11, 14, 5, 0, 0).getTime();
  assert.equal(formatResetCompact(0, now), "—");
  assert.equal(formatResetCompact(now - 1000, now), "скоро");
  assert.equal(formatResetCompact(new Date(2026, 11, 19, 7, 16, 0).getTime(), now), "19.12 07:16");

  // 3% used in 15m of 5h window (5% elapsed) => 0.6x (green)
  const slow = calcQuotaBurnRate(97, now + 4 * HOUR + 45 * 60_000, 5 * HOUR, now);
  assert.ok(Math.abs(slow - 0.6) < 1e-6);
  assert.equal(formatBurnRate(slow), "0.6×");
  assert.equal(burnRateColor(slow), PALETTE.green);

  // 42% used in 46h of 168h window => ~1.53x (1.5x amber)
  const fast = calcQuotaBurnRate(58, now + (168 - 46) * HOUR, 7 * DAY, now);
  assert.equal(formatBurnRate(fast), "1.5×");
  assert.equal(burnRateColor(fast), PALETTE.amber);

  // 60% used in 25% elapsed => 2.4x (negative)
  const hot = calcQuotaBurnRate(40, now + 3.75 * HOUR, 5 * HOUR, now);
  assert.equal(formatBurnRate(hot), "2.4×");
  assert.equal(burnRateColor(hot), PALETTE.negative);

  // Boundary & edge cases
  assert.equal(burnRateColor(1.04), PALETTE.green);
  assert.equal(burnRateColor(1.06), PALETTE.amber);
  assert.equal(formatBurnRate(0), "0.0×");
  assert.equal(burnRateColor(0), PALETTE.dim);
  assert.equal(calcQuotaBurnRate(100, 0, 5 * HOUR, now), null);
  assert.equal(formatBurnRate(null), "—");
  assert.equal(formatBurnRate(12.4), "12×");
  assert.equal(formatBurnRate(150), ">99×");

  // Forward-looking inverted pace with 2-day (2/7 window) horizon
  const tinyStart = calcQuotaBudget(99, now + 7 * DAY - 8 * 60_000, 7 * DAY, now);
  assert.equal(formatQuotaBudget(tinyStart), "1.0×");
  assert.equal(quotaBudgetColor(tinyStart), PALETTE.green);

  const startStep = calcQuotaBudget(95, now + 7 * DAY - HOUR, 7 * DAY, now);
  assert.equal(formatQuotaBudget(startStep), "1.2×");
  assert.equal(quotaBudgetColor(startStep), PALETTE.amber);

  const briskStart = calcQuotaBudget(90, now + 7 * DAY - HOUR, 7 * DAY, now);
  assert.equal(formatQuotaBudget(briskStart), "1.5×");
  assert.equal(quotaBudgetColor(briskStart), PALETTE.amber);

  const hotStart = calcQuotaBudget(80, now + 7 * DAY - HOUR, 7 * DAY, now);
  assert.equal(formatQuotaBudget(hotStart), "3.1×");
  assert.equal(quotaBudgetColor(hotStart), PALETTE.negative);

  const midRed = calcQuotaBudget(62, now + 5.83 * DAY, 7 * DAY, now);
  assert.equal(formatQuotaBudget(midRed), "3.9×");
  assert.equal(quotaBudgetColor(midRed), PALETTE.negative);

  const lateTight = calcQuotaBudget(9, now + 2.1 * DAY, 7 * DAY, now);
  assert.equal(formatQuotaBudget(lateTight), "3.8×");
  assert.equal(quotaBudgetColor(lateTight), PALETTE.negative);

  const lateSurplus = calcQuotaBudget(27, now + 17 * HOUR, 7 * DAY, now);
  assert.equal(formatQuotaBudget(lateSurplus), "0.4×");
  assert.equal(quotaBudgetColor(lateSurplus), PALETTE.green);

  const lateCap = calcQuotaBudget(27, now + 2 * HOUR, 7 * DAY, now);
  assert.equal(formatQuotaBudget(lateCap), "0.0×");
  assert.equal(quotaBudgetColor(lateCap), PALETTE.green);

  const fiveHr = calcQuotaBudget(92, now + 3.5 * HOUR, 5 * HOUR, now);
  assert.equal(formatQuotaBudget(fiveHr), "0.6×");
  assert.equal(quotaBudgetColor(fiveHr), PALETTE.green);

  const oneDay = calcQuotaBudget(50, now + 12 * HOUR, DAY, now);
  assert.equal(formatQuotaBudget(oneDay), "1.0×");
  assert.equal(quotaBudgetColor(oneDay), PALETTE.green);

  const oneHr = calcQuotaBudget(50, now + 30 * 60_000, HOUR, now);
  assert.equal(formatQuotaBudget(oneHr), "1.0×");
  assert.equal(quotaBudgetColor(oneHr), PALETTE.green);

  const oneMin = calcQuotaBudget(50, now + 30_000, 60_000, now);
  assert.equal(formatQuotaBudget(oneMin), "1.0×");
  assert.equal(quotaBudgetColor(oneMin), PALETTE.green);

  const overHorizon = calcQuotaBudget(60, now + 6.5 * DAY, 7 * DAY, now);
  assert.equal(formatQuotaBudget(overHorizon), ">99×");
  assert.equal(quotaBudgetColor(overHorizon), PALETTE.negative);

  const emptyBudget = calcQuotaBudget(0, now + 2 * DAY, 7 * DAY, now);
  assert.equal(formatQuotaBudget(emptyBudget), ">99×");
  assert.equal(quotaBudgetColor(emptyBudget), PALETTE.negative);

  assert.equal(quotaBudgetColor(1.14), PALETTE.green);
  assert.equal(quotaBudgetColor(1.16), PALETTE.amber);
  assert.equal(quotaBudgetColor(2.04), PALETTE.amber);
  assert.equal(quotaBudgetColor(2.06), PALETTE.negative);

  assert.equal(calcQuotaBudget(100, 0, 5 * HOUR, now), null);
  assert.equal(formatQuotaBudget(null), "—");
  assert.equal(quotaBudgetColor(null), PALETTE.dim);

  const { registerHooks } = await import("node:module");
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const url = spec.startsWith("/app/") ? new URL("./public/" + spec.slice(5), import.meta.url).href : spec;
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());
  const { buildModalOverlay } = await import("./public/modules/modals.js");

  const nowLive = Date.now();
  for (const cols of [100, 50]) {
    const state = {
      cols,
      rows: 30,
      modal: { kind: "limits" },
      me: { username: "@test", codexEnabled: true, agyEnabled: true },
      limits: {
        loading: false,
        sources: {},
        data: {
          codex: {
            ok: true,
            providers: [{ plan: "prolite", windows: [{ label: "7д", remainingPercent: 58, resetAt: nowLive + 5 * DAY }] }],
          },
          agy: {
            ok: true,
            items: [
              { group: "Gemini Models", label: "Weekly Limit", remainingPercent: 89, resetAt: nowLive + 6 * DAY },
              { group: "Gemini Models", label: "Five Hour Limit", remainingPercent: 97, resetAt: nowLive + 4 * HOUR + 45 * 60_000 },
              { group: "Claude and GPT models", label: "Five Hour Limit", remainingPercent: 100, resetAt: 0 },
            ],
          },
          whisper: {
            ok: true,
            model: "whisper-large-v3",
            fallback: "локальный faster-whisper small",
            windows: [
              { label: "аудио / час", remainingPercent: 100, resetAt: 0 },
              { label: "запросы / день", remainingPercent: 100, resetAt: 0 },
            ],
          },
          tts: { observedAt: nowLive, limits: [], retryAt: 0 },
          history: {
            nodeId: "nd1",
            bucketMs: 30 * 60_000,
            now: nowLive,
            oldestTs: nowLive - 5 * DAY,
            engines: {
              codex: [
                { ts: nowLive - 2 * HOUR, pct: 62, resetAt: nowLive + 5 * DAY },
                { ts: nowLive, pct: 58, resetAt: nowLive + 5 * DAY },
              ],
              agy: [
                { ts: nowLive - 2 * HOUR, pct: 91, resetAt: nowLive + 6 * DAY },
                { ts: nowLive, pct: 89, resetAt: nowLive + 6 * DAY },
              ],
              agy_claude: [
                { ts: nowLive - 2 * HOUR, pct: 50, resetAt: nowLive + 4 * DAY },
                { ts: nowLive, pct: 45, resetAt: nowLive + 4 * DAY },
              ],
            },
            userSeries: [
              { self: true, seriesId: "self", engine: "codex", currentPct: 22, maxPct: 22, segments: [[{ ts: nowLive - 2 * DAY, pct: 0 }, { ts: nowLive, pct: 22 }]] },
              { self: false, seriesId: "u1", engine: "codex", currentPct: 14, maxPct: 14, segments: [[{ ts: nowLive - 2 * DAY, pct: 0 }, { ts: nowLive, pct: 14 }]] },
              { self: true, seriesId: "self", engine: "agy_claude", currentPct: 30, maxPct: 30, segments: [[{ ts: nowLive - 2 * DAY, pct: 0 }, { ts: nowLive, pct: 30 }]] },
            ],
          },
          personal: {
            totalTokens: 919_460_000,
            inputTokens: 916_630_000,
            outputTokens: 2_830_000,
            sessionsCount: 270,
            messagesCount: 2226,
            agySessionsCount: 117,
            agyMessagesCount: 895,
            storageUsedBytes: Math.round(160.5 * 1024 * 1024),
            storageQuotaBytes: 2 * 1024 * 1024 * 1024,
            lastActiveAt: nowLive,
          },
        },
      },
    };
    const overlay = buildModalOverlay({ state, getNative: () => null, draw() {}, loadLimits() {} });
    const box = overlay.items.find((it) => it.id === "lm-box");
    const scroll = overlay.items.find((it) => it.id === "lm-scroll");
    const chartScroll = overlay.items.find((it) => it.id === "lm-chart-scroll");
    const meScroll = overlay.items.find((it) => it.id === "lm-me-scroll");
    assert.ok(box && Array.isArray(box.dividers) && box.dividers.length === 2);
    assert.ok(chartScroll && chartScroll.axis === "x");
    assert.ok(scroll.y < chartScroll.y && chartScroll.y < meScroll.y);
    assert.equal(chartScroll.y + chartScroll.height - 1, box.dividers[1]);
    assert.ok(meScroll && meScroll.y > box.dividers[1]);
    const chartButtons = overlay.items.filter((it) => it.type === "button" && it.y === box.dividers[0]);
    assert.deepEqual(chartButtons.map((b) => b.id), ["lm-eng-toggle"]);
    assert.equal(chartButtons[0].text, "[график: codex]");
    assert.equal(overlay.items.some((it) => it.id === "lm-ch-chart-legend"), false, "legend next to toggle must be hidden");
    const svgSrc = chartScroll.items.find((it) => it.id === "ch-svg")?.src || "";
    const decodedSvg = decodeURIComponent(svgSrc.slice("data:image/svg+xml;charset=utf-8,".length));
    assert.ok(!decodedSvg.includes("agy_claude") && !decodedSvg.includes("opus"));
    const remLabels = [...decodedSvg.matchAll(/<text[^>]*data-kind="remaining-label"[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]);
    assert.deepEqual(remLabels, ["лимит 58%"]);
    assert.ok(decodedSvg.includes(`data-kind="remaining-label"`) && decodedSvg.includes(`fill="${PALETTE.foreground}"`));
    const userLines = [...decodedSvg.matchAll(/<polyline[^>]*data-kind="user-line"[^>]*>/g)];
    assert.equal(userLines.length, 2, "expected self + anonymous other curve without opus");
    const selfLine = userLines.find((m) => m[0].includes('data-series="self"'));
    const otherLine = userLines.find((m) => m[0].includes('data-series="u1"'));
    assert.ok(selfLine && selfLine[0].includes(`stroke="${PALETTE.light}"`));
    assert.ok(otherLine && otherLine[0].includes(`stroke="${PALETTE.muted}"`));
    const userLabels = [...decodedSvg.matchAll(/<text[^>]*data-kind="user-label"[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]);
    assert.equal(userLabels.length, 1, "only self curve should be labeled");
    assert.match(userLabels[0], /^test 22%$/);
    assert.ok(!decodedSvg.includes(">u1"));
    const resetLines = [...decodedSvg.matchAll(/<line[^>]*data-kind="reset-line"[^>]*>/g)];
    assert.equal(resetLines.length, 1, "expected reset line for selected engine");
    const resetLabels = [...decodedSvg.matchAll(/<text[^>]*data-kind="reset-label"[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]);
    assert.equal(resetLabels.length, 1);
    assert.match(resetLabels[0], /^сброс /);
    // Toggling engine switches cleanly to AGY
    chartButtons[0].onActivate();
    const afterToggle = buildModalOverlay({ state, getNative: () => null, draw() {}, loadLimits() {} });
    const agyToggleBtn = afterToggle.items.find((it) => it.id === "lm-eng-toggle");
    assert.equal(agyToggleBtn?.text, "[график: agy]");
    const afterSvg = decodeURIComponent(
      afterToggle.items.find((it) => it.id === "lm-chart-scroll").items.find((it) => it.id === "ch-svg").src.slice("data:image/svg+xml;charset=utf-8,".length)
    );
    assert.equal([...afterSvg.matchAll(/<line[^>]*data-kind="reset-line"[^>]*>/g)].length, 1);
    assert.ok(afterSvg.includes(">лимит 89%<"));
    assert.ok(afterSvg.includes(">сброс "));
    assert.ok(!afterSvg.includes("лимит 58%"));
    // Toggle back to Codex
    agyToggleBtn.onActivate();
    // On monochrome themes (e.g. amoled where light === foreground), self curve falls back to PALETTE.amber
    if (cols === 100) {
      const { THEMES } = await import("./public/modules/constants.js");
      const prevPal = { ...PALETTE };
      try {
        for (const theme of THEMES) {
          Object.assign(PALETTE, theme.palette);
          const themed = buildModalOverlay({ state, getNative: () => null, draw() {}, loadLimits() {} });
          const themedSvg = decodeURIComponent(
            themed.items.find((it) => it.id === "lm-chart-scroll").items.find((it) => it.id === "ch-svg").src.slice("data:image/svg+xml;charset=utf-8,".length)
          );
          const sLine = [...themedSvg.matchAll(/<polyline[^>]*data-series="self"[^>]*stroke="([^"]+)"/g)][0]?.[1];
          assert.ok(sLine, `missing self line on theme ${theme.id}`);
          assert.notEqual(sLine.toLowerCase(), PALETTE.foreground.toLowerCase(), `theme ${theme.id}: self curve must not match foreground`);
          if (["amoled", "my-led", "graphite", "ash"].includes(theme.id)) {
            assert.equal(sLine, PALETTE.amber, `monochrome theme ${theme.id} should use PALETTE.amber`);
          }
        }
      } finally {
        Object.assign(PALETTE, prevPal);
      }
    }
    const allItems = [...scroll.items, ...meScroll.items];
    const rowText = (id) => {
      const it = allItems.find((x) => x.id === id);
      assert.ok(it, `missing item ${id}`);
      return it.runs ? it.runs.map((r) => r.text).join("") : it.text;
    };
    const hdr = rowText("lm-cols-hdr");
    assert.match(hdr, /период/);
    assert.match(hdr, /остаток/);
    assert.match(hdr, /сброс/);
    assert.match(hdr, /темп/);

    assert.equal(rowText("lm-h-codex"), "codex · prolite");
    assert.equal(rowText("lm-ag-g-0"), "antigravity · gemini");
    assert.equal(rowText("lm-ag-g-1"), "antigravity · claude / gpt");
    assert.equal(rowText("lm-h-me"), "личная статистика · @test");

    for (const removedId of ["lm-wh-fb", "lm-h-tts", "lm-tts-studio"]) {
      assert.equal(scroll.items.some((x) => x.id === removedId), false, `unexpected item ${removedId}`);
    }

    const byY = new Map(scroll.items.map((it) => [it.y, it]));
    assert.equal(scroll.items.some((x) => x.id === "lm-h-whisper"), false);
    assert.equal(meScroll.items.some((x) => x.id === "lm-h-me"), true);
    for (const hdrId of ["lm-h-codex", "lm-ag-g-0", "lm-ag-g-1"]) {
      const hdrItem = scroll.items.find((x) => x.id === hdrId);
      assert.ok(hdrItem && hdrItem.y > 0 && !byY.has(hdrItem.y - 1), `expected blank line before ${hdrId}`);
    }
    if (cols === 100) {
      assert.ok(overlay.width <= 58, `expected tight frame width, got ${overlay.width}`);
      assert.ok(overlay.height <= 30, `expected frame height <= rows-4, got ${overlay.height}`);
    }

    const personalIds = ["lm-me-tok", "lm-me-cnt", "lm-me-cx", "lm-me-ag", "lm-me-disk", "lm-me-act"];
    for (const id of ["lm-cols-hdr", "lm-cx-0", "lm-ag-0-0", "lm-ag-0-1", "lm-ag-1-0", ...personalIds]) {
      const item = allItems.find((x) => x.id === id);
      const txt = rowText(id);
      assert.ok(textWidth(txt) <= item.width, `${id} overflows width at cols=${cols}: "${txt}"`);
    }
    assert.match(rowText("lm-cx-0"), /7д.*58%.*\d\d\.\d\d \d\d:\d\d.*1\.9×/);
    assert.match(rowText("lm-ag-0-1"), /5ч.*97%.*\d\d\.\d\d \d\d:\d\d.*0\.9×/);
    assert.match(rowText("lm-ag-1-0"), /5ч.*100%.*—.*—/);
    assert.match(rowText("lm-me-tok"), /токены.*919\.46M.*вх 916\.63M · исх 2\.83M/);
    assert.match(rowText("lm-me-cnt"), /диалоги.*270 чат\..*2226 сообщ\./);
    assert.match(rowText("lm-me-cx"), /codex.*153 чат\..*1331 сообщ\./);
    assert.match(rowText("lm-me-ag"), /agy.*117 чат\..*895 сообщ\./);
    assert.match(rowText("lm-me-disk"), /(хранилище|диск).*160\.5 MB.*из 2\.00 GB · 8%/);
    assert.match(rowText("lm-me-act"), /(активность|активн\.).*\d\d\.\d\d \d\d:\d\d/);
    for (const id of personalIds) {
      assert.doesNotMatch(rowText(id), /[()]/, `${id} must not contain parentheses`);
    }
  }
});

test("message links render as clickable inline buttons and menu action copies message ref", async (t) => {
  const { registerHooks } = await import("node:module");
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const url = spec.startsWith("/app/") ? new URL("./public/" + spec.slice(5), import.meta.url).href : spec;
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());

  const md = await import("./public/modules/markdown.js?v=3.0.12");
  const { buildMessageItems } = await import("./public/modules/messages.js?v=3.0.19");

  const titles = {
    "amadeus://chat/1369d88dd8f54be7": "разработка ссылок",
    "amadeus://legacy/leg_0123456789": "старый архив",
  };
  md.setMarkdownUiHandlers({ getChatTitle: (uri) => titles[uri] || "" });

  assert.deepEqual(md.parseChatRefUri("amadeus://chat/1369d88dd8f54be7/4"), {
    kind: "chat",
    id: "1369d88dd8f54be7",
    chatRef: "amadeus://chat/1369d88dd8f54be7",
    msgNum: 4,
  });
  assert.deepEqual(md.parseChatRefUri("amadeus://legacy/leg_0123456789/2"), {
    kind: "legacy",
    id: "leg_0123456789",
    chatRef: "amadeus://legacy/leg_0123456789",
    msgNum: 2,
  });
  assert.equal(md.parseChatRefUri("amadeus://chat/1369d88dd8f54be7/0"), null);
  assert.equal(md.chatRefLabel("amadeus://chat/1369d88dd8f54be7"), "(разработка ссылок)");
  assert.equal(md.chatRefLabel("amadeus://chat/1369d88dd8f54be7/4"), "(разработка ссылок #4)");
  assert.equal(md.chatRefLabel("amadeus://legacy/leg_0123456789/2"), "(старый архив #2)");

  const linksOut = [];
  const runs = md.parseInlineMarkdown(
    "см. amadeus://chat/1369d88dd8f54be7/4. и `amadeus://legacy/leg_0123456789/2` и [тут](amadeus://chat/1369d88dd8f54be7/7)",
    {},
    linksOut
  );
  const hrefRuns = runs.filter((r) => r.href);
  assert.equal(hrefRuns.length, 3);
  assert.equal(hrefRuns[0].href, "amadeus://chat/1369d88dd8f54be7/4");
  assert.equal(hrefRuns[0].text, "(разработка ссылок #4)");
  assert.ok(hrefRuns[0].buttonGroup);
  assert.equal(hrefRuns[1].href, "amadeus://legacy/leg_0123456789/2");
  assert.equal(hrefRuns[1].text, "(старый архив #2)");
  assert.equal(hrefRuns[2].href, "amadeus://chat/1369d88dd8f54be7/7");
  assert.equal(hrefRuns[2].text, "(разработка ссылок #7)");

  const copied = [];
  const opened = [];
  const session = { key: "v3:codex:1:1369d88dd8f54be7", chatRef: "amadeus://chat/1369d88dd8f54be7", title: "разработка ссылок" };
  const state = {
    activeKey: session.key,
    me: { owner: "1", username: "user" },
    messages: [
      { role: "user", num: 1, entryId: "m1", text: "первое", timestamp: 1000 },
      { role: "system", kind: "compaction", text: "контекст сжат", timestamp: 1500 },
      { role: "assistant", num: 2, entryId: "m2", text: "ссылка amadeus://chat/1369d88dd8f54be7/1", timestamp: 2000 },
    ],
    queuedTurns: [],
    streamingRunId: null,
    highlightMsg: { num: 2 },
    chatSearch: { open: false, query: "", activeIndex: 0, matchRows: [] },
  };
  const built = buildMessageItems(
    {
      state,
      draw() {},
      showNotice() {},
      getNative: () => null,
      activeSession: () => session,
      isSelfChatActive: () => false,
      getQueueForSession: () => [],
      openChatRef: (u) => opened.push(u),
      copyMessageRefLink: (s, n) => copied.push(`${s.chatRef}/${n}`),
      forwardMessageToSelfChat() {},
    },
    80,
    30
  );

  const menu0 = built.items.find((it) => it.id === "mact-0");
  const menu2 = built.items.find((it) => it.id === "mact-2");
  assert.ok(menu0 && menu2);
  const copyOpt0 = menu0.options.find((o) => o.text === "агентская ссылка");
  const copyOpt2 = menu2.options.find((o) => o.text === "агентская ссылка");
  assert.ok(copyOpt0 && copyOpt2);
  copyOpt0.onActivate();
  copyOpt2.onActivate();
  assert.deepEqual(copied, ["amadeus://chat/1369d88dd8f54be7/1", "amadeus://chat/1369d88dd8f54be7/2"]);

  assert.equal(state.messageRowMap.find((r) => r.entryId === "m1")?.num, 1);
  assert.equal(state.messageRowMap.find((r) => r.entryId === "m2")?.num, 2);
  const highlightedHeader = built.items.find((it) => it.id === "mh-2");
  const normalHeader = built.items.find((it) => it.id === "mh-0");
  assert.equal(highlightedHeader.color, PALETTE.muted);
  assert.equal(normalHeader.color, PALETTE.dim);

  const linkBtn = built.items.find((it) => it.type === "button" && it.buttonGroup && it.label?.includes("разработка ссылок #1"));
  assert.ok(linkBtn);
  linkBtn.onActivate();
  assert.deepEqual(opened, ["amadeus://chat/1369d88dd8f54be7/1"]);

  // Self-chat must not show copy message link
  const selfBuilt = buildMessageItems(
    {
      state: { ...state, activeKey: "self:1", messages: [{ role: "user", entryId: "sc1", text: "заметка", timestamp: 1000 }] },
      draw() {},
      showNotice() {},
      getNative: () => null,
      activeSession: () => null,
      isSelfChatActive: () => true,
      getQueueForSession: () => [],
      copyMessageRefLink: (s, n) => copied.push(`bad:${n}`),
    },
    80,
    30
  );
  const selfMenu = selfBuilt.items.find((it) => it.id === "mact-0");
  assert.ok(!selfMenu.options.some((o) => o.text === "агентская ссылка"));
});

test("MCP message links (read_chat ref/<num>) and search_messages return accurate indices and surround context", async () => {
  const tmp = makeTempDir("amadeus-msg-links-");
  const ocDir = path.join(tmp, "oc");
  fs.mkdirSync(ocDir, { recursive: true });
  const archiveDbPath = path.join(tmp, "amadeus-legacy-archive.db");
  const legacyDb = new DatabaseSync(archiveDbPath);
  legacyDb.exec(`
    CREATE TABLE legacy_sessions (
      session_key TEXT PRIMARY KEY, owner TEXT NOT NULL, source TEXT NOT NULL,
      title TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', thinking_level TEXT NOT NULL DEFAULT 'medium',
      project_id TEXT NOT NULL DEFAULT '', workspace_json TEXT NOT NULL DEFAULT '{"mode":"none"}',
      raw_meta_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE legacy_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT NOT NULL, entry_id TEXT NOT NULL,
      role TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
      thinking_level TEXT NOT NULL DEFAULT '', tools_json TEXT NOT NULL DEFAULT '[]',
      execs_json TEXT NOT NULL DEFAULT '[]', diffs_json TEXT NOT NULL DEFAULT '[]',
      artifacts_json TEXT NOT NULL DEFAULT '[]', files_json TEXT NOT NULL DEFAULT '[]',
      raw_event_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
    );
  `);
  const legKey = "agent:main:telegram:dm:10001:legacy_msg_test";
  legacyDb.prepare(
    `INSERT INTO legacy_sessions (session_key, owner, source, title, model, created_at, updated_at) VALUES (?, ?, 'agy', ?, 'gemini-3', 1000, 2000)`
  ).run(legKey, ADMIN_OWNER, "архив ссылок");
  legacyDb.prepare(
    `INSERT INTO legacy_messages (session_key, entry_id, role, text, raw_event_json, created_at) VALUES (?, 'l1', 'user', 'архивный вопрос про рефакторинг', '{}', 1100)`
  ).run(legKey);
  legacyDb.prepare(
    `INSERT INTO legacy_messages (session_key, entry_id, role, text, raw_event_json, created_at) VALUES (?, 'l2', 'assistant', 'архивный ответ: уникальный_маркер_777', '{}', 1200)`
  ).run(legKey);
  legacyDb.close();

  let capturedMcpSpec = null;
  const mockCodexEngine = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [
      { id: "openai/example-1", shortId: "example-1", name: "Example 1", provider: "openai", engine: "codex", reasoning: true, thinkingOptions: ["medium"], isDefault: true },
    ],
    getRateLimits: async () => ({ ok: true, providers: [] }),
    runTurn: async ({ text, workspaceEnv }) => {
      if (workspaceEnv?.mcpAmadeus && !capturedMcpSpec) capturedMcpSpec = workspaceEnv.mcpAmadeus;
      return {
        status: "complete",
        text: `ответ на: ${String(text || "").slice(0, 60)}`,
        engineThreadId: "thr_msg_links",
        engineTurnId: `turn-${Date.now()}`,
        tools: [],
        execs: [],
        diffs: [],
        generatedPaths: [],
      };
    },
    abortTurn: async () => true,
    answerQuestion: async () => ({ ok: true }),
    forkSession: async () => ({ engineThreadId: "thr_f" }),
    rewindSession: async () => ({ ok: true, resetThread: false }),
    compactSession: async () => ({ ok: true }),
    shutdownAll: () => {},
  };

  const { server, db, pcWorkspaceProxy, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    openclawDir: ocDir,
    dbPath: path.join(tmp, "amadeus.db"),
    legacyArchiveDbPath: archiveDbPath,
    adminMetaPath: path.join(tmp, "admin-users.json"),
    selfChatPath: path.join(tmp, "self-chat.json"),
    projectsPath: path.join(tmp, "projects.json"),
    artifactsPath: path.join(tmp, "artifacts.json"),
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [], requests: [] }),
    vmOpts: { userBase: path.join(tmp, "user-repos") },
    codexEngine: mockCodexEngine,
    agyEngine: { name: "agy", isAvailable: () => true, listModels: async () => [{ id: "agy/example", name: "Example" }] },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1, message_thread_id: 999 } }), { status: 200 }),
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const sA = (await apiCall(port, "POST", "/app/api/sessions", { owner: ADMIN_OWNER, body: { title: "чат-источник" } })).data.session;
    const sB = (await apiCall(port, "POST", "/app/api/sessions", { owner: ADMIN_OWNER, body: { title: "чат с историей" } })).data.session;
    const sOther = (await apiCall(port, "POST", "/app/api/sessions", { owner: USER_OWNER, body: { title: "чужой чат" } })).data.session;

    // Seed sB with messages + a system compaction row in the middle to verify numbering ignores compaction
    db.appendMessage({ sessionKey: sB.key, owner: ADMIN_OWNER, role: "user", text: "первый вопрос про архитектуру", createdAt: 2001 });
    db.appendMessage({ sessionKey: sB.key, owner: ADMIN_OWNER, role: "assistant", text: "первый ответ про модули", createdAt: 2002 });
    db.appendMessage({ sessionKey: sB.key, owner: ADMIN_OWNER, role: "system", kind: "compaction", text: "контекст сжат", createdAt: 2003 });
    db.appendMessage({ sessionKey: sB.key, owner: ADMIN_OWNER, role: "user", text: "второй вопрос: где ключ_поиска_42?", createdAt: 2004 });
    db.appendMessage({ sessionKey: sB.key, owner: ADMIN_OWNER, role: "assistant", text: "второй ответ: вот ключ_поиска_42 и детали", createdAt: 2005 });
    db.appendMessage({ sessionKey: sB.key, owner: ADMIN_OWNER, role: "user", text: "третий вопрос после находки", createdAt: 2006 });
    db.appendMessage({ sessionKey: sOther.key, owner: USER_OWNER, role: "user", text: "чужой секрет ключ_поиска_42", createdAt: 2007 });

    // Verify history API num & ensureNum when limit is small
    const smallHist = (await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sB.key)}&limit=2`, { owner: ADMIN_OWNER })).data;
    assert.deepEqual(smallHist.messages.map((m) => m.num), [4, 5]);
    const ensuredHist = (await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sB.key)}&limit=2&ensureNum=1`, { owner: ADMIN_OWNER })).data;
    assert.equal(ensuredHist.messages[0].num, 1);
    assert.equal(ensuredHist.messages.find((m) => m.role === "system")?.num, undefined);
    assert.deepEqual(ensuredHist.messages.filter((m) => m.num).map((m) => m.num), [1, 2, 3, 4, 5]);

    // Trigger one turn on sA to capture MCP spec for ADMIN_OWNER
    await apiCall(port, "POST", "/app/api/sessions/send", { owner: ADMIN_OWNER, body: { sessionKey: sA.key, message: "старт" } });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(capturedMcpSpec, "Expected MCP spec");
    assert.equal(pcWorkspaceProxy.verifyAuthHeader(`Bearer ${capturedMcpSpec.envMap.AMADEUS_LEGACY_TOKEN}`), null);
    const liveLinkToken = pcWorkspaceProxy.mintToken({ owner: ADMIN_OWNER, sessionKey: sA.key, purpose: "legacy-chat" });

    const callMcp = (requests) =>
      new Promise((resolve, reject) => {
        const proc = spawn(capturedMcpSpec.command, capturedMcpSpec.args, {
          env: { ...process.env, ...capturedMcpSpec.envMap, AMADEUS_LEGACY_TOKEN: liveLinkToken, AMADEUS_LEGACY_API_URL: `http://127.0.0.1:${port}/internal/legacy-chat` },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        proc.stdout.on("data", (d) => (out += d.toString()));
        proc.on("error", reject);
        proc.on("close", () => resolve(out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))));
        for (const r of requests) proc.stdin.write(JSON.stringify(r) + "\n");
        proc.stdin.end();
      });

    const tool = async (name, args = {}) => {
      const [resp] = await callMcp([{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }]);
      return JSON.parse(resp.result.content[0].text);
    };

    // 1. Direct message link via read_chat
    const single = await tool("read_chat", { ref: `${sB.chatRef}/4` });
    assert.equal(single.ok, true);
    assert.equal(single.mode, "single_message");
    assert.equal(single.messageNum, 4);
    assert.equal(single.messageRef, `${sB.chatRef}/4`);
    assert.equal(single.totalMessages, 5);
    assert.equal(single.messages.length, 1);
    assert.equal(single.messages[0].num, 4);
    assert.equal(single.messages[0].ref, `${sB.chatRef}/4`);
    assert.match(single.messages[0].text, /ключ_поиска_42/);

    // Incremental cursor was NOT consumed by single_message read
    const fullAfterSingle = await tool("read_chat", { ref: sB.chatRef });
    assert.equal(fullAfterSingle.mode, "initial_full");
    assert.equal(fullAfterSingle.messages.length, 5);

    // Out of range & invalid message numbers
    const oob = await tool("read_chat", { ref: `${sB.chatRef}/99` });
    assert.equal(oob.ok, false);
    const badNum = await tool("read_chat", { ref: `${sB.chatRef}/0` });
    assert.equal(badNum.ok, false);

    // Archived legacy message link
    const sessionsList = (await apiCall(port, "GET", "/app/api/sessions", { owner: ADMIN_OWNER })).data.sessions;
    const legRef = sessionsList.find((s) => s.legacy).legacyRef;
    const legSingle = await tool("read_chat", { ref: `${legRef}/2` });
    assert.equal(legSingle.ok, true);
    assert.equal(legSingle.mode, "single_message");
    assert.equal(legSingle.messageNum, 2);
    assert.equal(legSingle.messageRef, `${legRef}/2`);
    assert.match(legSingle.messages[0].text, /уникальный_маркер_777/);

    // 2. search_messages inside a specific dialog -> get index -> read surrounding messages via read_chat
    const inChat = await tool("search_messages", { ref: sB.chatRef, query: "КЛЮЧ_ПОИСКА_42" });
    assert.equal(inChat.ok, true);
    assert.equal(inChat.totalMatches, 2);
    assert.deepEqual(inChat.matches.map((m) => m.num), [3, 4]);
    assert.equal(inChat.matches[0].ref, `${sB.chatRef}/3`);
    assert.equal(inChat.matches[1].ref, `${sB.chatRef}/4`);

    const targetIdx = inChat.matches[1].num;
    const around = await tool("read_chat", { ref: sB.chatRef, fromMessage: targetIdx - 1, toMessage: targetIdx + 1 });
    assert.equal(around.ok, true);
    assert.deepEqual(around.messages.map((m) => m.num), [3, 4, 5]);
    assert.match(around.messages[2].text, /третий вопрос после находки/);

    // 3. search_messages across all dialogs (with role filter & owner isolation)
    const cross = await tool("search_messages", { query: "ключ_поиска_42", role: "assistant" });
    assert.equal(cross.ok, true);
    assert.equal(cross.totalMatches, 1);
    assert.equal(cross.matches[0].ref, `${sB.chatRef}/4`);
    assert.ok(!cross.matches.some((m) => m.chatRef === sOther.chatRef), "Must not leak another user's messages");

    // Cross-dialog search also finds archived legacy messages
    const crossLeg = await tool("search_messages", { query: "уникальный_маркер_777" });
    assert.equal(crossLeg.ok, true);
    assert.equal(crossLeg.totalMatches, 1);
    assert.equal(crossLeg.matches[0].ref, `${legRef}/2`);
    assert.equal(crossLeg.matches[0].archived, true);

    // Cross-owner ref blocked for both read_chat message link and search_messages
    assert.equal((await tool("read_chat", { ref: `${sOther.chatRef}/1` })).ok, false);
    assert.equal((await tool("search_messages", { ref: sOther.chatRef, query: "секрет" })).ok, false);
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("draft attachments persist across reloads/restarts/devices and survive rewind & fork", async () => {
  const tmp = makeTempDir("amadeus-draft-attachments-");
  const ocDir = path.join(tmp, "openclaw");
  const userBase = path.join(tmp, "user-repos");
  const ownerFilesDir = path.join(userBase, ADMIN_OWNER, "noproject", "2026-12-16");
  const otherOwnerDir = path.join(userBase, USER_OWNER, "noproject", "2026-12-16");
  const tgMediaDir = path.join(ocDir, "media");
  fs.mkdirSync(ownerFilesDir, { recursive: true });
  fs.mkdirSync(otherOwnerDir, { recursive: true });
  fs.mkdirSync(tgMediaDir, { recursive: true });

  const fileA = path.join(ownerFilesDir, "photo-a.png");
  const fileB = path.join(ownerFilesDir, "notes-b.txt");
  const fileC = path.join(ownerFilesDir, "extra-c.png");
  const foreignFile = path.join(otherOwnerDir, "secret.txt");
  const tgFile = path.join(tgMediaDir, "tg-shot.png");
  fs.writeFileSync(fileA, Buffer.from("PNGDATA-A"));
  fs.writeFileSync(fileB, Buffer.from("hello notes B"));
  fs.writeFileSync(fileC, Buffer.from("PNGDATA-C"));
  fs.writeFileSync(foreignFile, Buffer.from("other user secret"));
  fs.writeFileSync(tgFile, Buffer.from("TG-PNG"));

  const relA = "noproject/2026-12-16/photo-a.png";
  const relB = "noproject/2026-12-16/notes-b.txt";
  const relC = "noproject/2026-12-16/extra-c.png";

  const makeMockCodex = () => ({
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [{ id: "openai/gpt-5", name: "GPT-5" }],
    runTurn: async ({ text, attachments = [], onThreadReady }) => {
      onThreadReady?.({ engineThreadId: "thr_da", engineCwd: tmp });
      return {
        status: "complete",
        text: `ok:${text}:${attachments.length}`,
        engineThreadId: "thr_da",
        engineTurnId: "turn_da_1",
        tools: [],
        execs: [],
        diffs: [],
        generatedPaths: [],
      };
    },
    abortTurn: async () => true,
    answerQuestion: async () => ({ ok: true }),
    forkSession: async () => ({ engineThreadId: "thr_da_fork" }),
    rewindSession: async () => ({ ok: true, resetThread: false }),
    compactSession: async () => ({ ok: true }),
    shutdownAll: () => {},
  });

  const serverOpts = () => ({
    openclawConfig: makeOpenClawConfig(),
    openclawDir: ocDir,
    dbPath: path.join(tmp, "amadeus.db"),
    adminMetaPath: path.join(tmp, "admin-users.json"),
    selfChatPath: path.join(tmp, "self-chat.json"),
    projectsPath: path.join(tmp, "projects.json"),
    artifactsPath: path.join(tmp, "artifacts.json"),
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [], requests: [] }),
    vmOpts: { userBase },
    codexEngine: makeMockCodex(),
    agyEngine: { name: "agy", isAvailable: () => true, listModels: async () => [{ id: "agy/example", name: "Example" }] },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1, message_thread_id: 1 } }), { status: 200 }),
  });

  let srv = createChatApiServer(serverOpts());
  await new Promise((r) => srv.server.listen(0, "127.0.0.1", r));
  let port = srv.server.address().port;

  const stopSrv = async (inst) => {
    if (!inst) return;
    inst.shutdown();
    await new Promise((r) => inst.server.close(r));
  };

  let keyA = "";
  let keyB = "";
  const selfKey = `self:${ADMIN_OWNER}`;

  try {
    const c1 = await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "Чат с вложениями", engine: "codex", mirrorTelegram: false },
    });
    const c2 = await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "Второй чат", engine: "codex", mirrorTelegram: false },
    });
    keyA = c1.data.session.key;
    keyB = c2.data.session.key;

    // 1. Save draft with text + attachment + traversal attempt (must be filtered out)
    const savedDraft = await apiCall(port, "POST", "/app/api/sessions/draft", {
      owner: ADMIN_OWNER,
      body: {
        sessionKey: keyA,
        draftText: "черновик с фото",
        draftAttachments: [
          { relPath: relA, name: "photo-a.png", mime: "image/png" },
          { relPath: `../${USER_OWNER}/noproject/2026-12-16/secret.txt`, name: "secret.txt" },
          { absPath: foreignFile, name: "secret.txt" },
        ],
        clientId: "device-1",
      },
    });
    assert.equal(savedDraft.status, 200);
    assert.equal(savedDraft.data.draftText, "черновик с фото");
    assert.equal(savedDraft.data.draftAttachments.length, 1);
    assert.equal(savedDraft.data.draftAttachments[0].relPath, relA);
    assert.ok(savedDraft.data.draftAttachments[0].token);
    assert.ok(savedDraft.data.draftAttachments[0].url.startsWith("/app/api/media/"));

    // 2. Attachment-only draft (empty text) in Chat B and in self-chat
    const savedOnlyAtt = await apiCall(port, "POST", "/app/api/sessions/draft", {
      owner: ADMIN_OWNER,
      body: {
        sessionKey: keyB,
        draftText: "",
        draftAttachments: [{ relPath: relB, name: "notes-b.txt", mime: "text/plain" }],
        clientId: "device-1",
      },
    });
    assert.equal(savedOnlyAtt.status, 200);
    assert.equal(savedOnlyAtt.data.draftText, "");
    assert.equal(savedOnlyAtt.data.draftAttachments.length, 1);

    await apiCall(port, "POST", "/app/api/sessions/draft", {
      owner: ADMIN_OWNER,
      body: {
        sessionKey: selfKey,
        draftText: "в самочат",
        draftAttachments: [{ relPath: relA, name: "photo-a.png", mime: "image/png" }],
        clientId: "device-1",
      },
    });

    // 3. Updating ONLY draftText (without draftAttachments field) preserves saved attachments
    const textOnlyUpdate = await apiCall(port, "POST", "/app/api/sessions/draft", {
      owner: ADMIN_OWNER,
      body: { sessionKey: keyA, draftText: "обновлённый текст", clientId: "device-2" },
    });
    assert.equal(textOnlyUpdate.status, 200);
    assert.equal(textOnlyUpdate.data.draftText, "обновлённый текст");
    assert.equal(textOnlyUpdate.data.draftAttachments.length, 1);
    assert.equal(textOnlyUpdate.data.draftAttachments[0].relPath, relA);

    // 4. GET /sessions and GET /sessions/history return draftAttachments for another device
    const list1 = await apiCall(port, "GET", "/app/api/sessions", { owner: ADMIN_OWNER });
    assert.equal(list1.data.drafts[keyA], "обновлённый текст");
    assert.equal(list1.data.draftAttachments[keyA].length, 1);
    assert.equal(list1.data.draftAttachments[keyB].length, 1);
    assert.equal(list1.data.draftAttachments[selfKey].length, 1);

    const histSelf = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(selfKey)}`, { owner: ADMIN_OWNER });
    assert.equal(histSelf.data.draftText, "в самочат");
    assert.equal(histSelf.data.draftAttachments.length, 1);

    // 5. Simulate full server restart (fresh in-memory mediaStore!) — drafts still re-hydrate with working media URLs
    await stopSrv(srv);
    srv = createChatApiServer(serverOpts());
    await new Promise((r) => srv.server.listen(0, "127.0.0.1", r));
    port = srv.server.address().port;

    const histAfterRestart = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(keyB)}`, { owner: ADMIN_OWNER });
    assert.equal(histAfterRestart.data.draftText, "");
    assert.equal(histAfterRestart.data.draftAttachments.length, 1);
    assert.equal(histAfterRestart.data.draftAttachments[0].relPath, relB);
    const mediaFetch = await fetch(`http://127.0.0.1:${port}${histAfterRestart.data.draftAttachments[0].url}`, {
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": ADMIN_OWNER },
    });
    assert.equal(mediaFetch.status, 200);
    assert.equal(await mediaFetch.text(), "hello notes B");

    // 6. Sending message in Chat A clears both draft text & draft attachments
    const sent = await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER,
      body: {
        sessionKey: keyA,
        message: "сообщение с двумя файлами",
        attachments: [
          { relPath: relA, name: "photo-a.png", mime: "image/png" },
          { absPath: tgFile, name: "tg-shot.png", mime: "image/png" },
        ],
        clientId: "device-2",
      },
    });
    assert.equal(sent.status, 200);
    await new Promise((r) => setTimeout(r, 80));

    const histAfterSend = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(keyA)}`, { owner: ADMIN_OWNER });
    assert.equal(histAfterSend.data.draftText, "");
    assert.deepEqual(histAfterSend.data.draftAttachments, []);
    const userMsg = histAfterSend.data.messages.find((m) => m.role === "user");
    assert.ok(userMsg && userMsg.files.length === 2);

    // 7. Fork ("дивергенция") preserves user message attachments into forked dialog's composer draft
    const forked = await apiCall(port, "POST", "/app/api/sessions/fork", {
      owner: ADMIN_OWNER,
      body: { sessionKey: keyA, entryId: userMsg.entryId, title: "Ветка с файлами" },
    });
    assert.equal(forked.status, 200);
    assert.equal(forked.data.editorText, "сообщение с двумя файлами");
    assert.equal(forked.data.editorAttachments.length, 2);
    const forkHist = await apiCall(
      port,
      "GET",
      `/app/api/sessions/history?key=${encodeURIComponent(forked.data.session.key)}`,
      { owner: ADMIN_OWNER }
    );
    assert.equal(forkHist.data.draftText, "сообщение с двумя файлами");
    assert.equal(forkHist.data.draftAttachments.length, 2);

    // 8. Leave an extra unsent attachment in composer, then Rewind ("изменить прошлое") —
    //    restores rewound message's attachments AND does not kill the unsent composer attachment!
    await apiCall(port, "POST", "/app/api/sessions/draft", {
      owner: ADMIN_OWNER,
      body: {
        sessionKey: keyA,
        draftText: "",
        draftAttachments: [{ relPath: relC, name: "extra-c.png", mime: "image/png" }],
        clientId: "device-2",
      },
    });
    const rewound = await apiCall(port, "POST", "/app/api/sessions/rewind", {
      owner: ADMIN_OWNER,
      body: { sessionKey: keyA, entryId: userMsg.entryId, clientId: "device-2" },
    });
    assert.equal(rewound.status, 200);
    assert.equal(rewound.data.editorText, "сообщение с двумя файлами");
    assert.equal(rewound.data.editorAttachments.length, 3);
    assert.deepEqual(
      rewound.data.editorAttachments.map((a) => a.name),
      ["photo-a.png", "tg-shot.png", "extra-c.png"]
    );

    // Reopening on another device after rewind still has text + all 3 attachments (including external tgFile via token!)
    const histAfterRewind = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(keyA)}`, { owner: ADMIN_OWNER });
    assert.equal(histAfterRewind.data.draftText, "сообщение с двумя файлами");
    assert.equal(histAfterRewind.data.draftAttachments.length, 3);
    const tgDraftAtt = histAfterRewind.data.draftAttachments.find((a) => a.name === "tg-shot.png");
    assert.ok(tgDraftAtt && tgDraftAtt.token);

    // 9. Re-send using token after a server restart (fallback lookup in session_drafts)
    await stopSrv(srv);
    srv = createChatApiServer(serverOpts());
    await new Promise((r) => srv.server.listen(0, "127.0.0.1", r));
    port = srv.server.address().port;

    const resent = await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER,
      body: {
        sessionKey: keyA,
        message: "повтор после рестарта",
        attachments: [{ token: tgDraftAtt.token, name: tgDraftAtt.name, mime: tgDraftAtt.mime }],
        clientId: "device-2",
      },
    });
    assert.equal(resent.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    const histFinal = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(keyA)}`, { owner: ADMIN_OWNER });
    assert.equal(histFinal.data.draftAttachments.length, 0);
    assert.equal(histFinal.data.messages.find((m) => m.role === "user").files.length, 1);
  } finally {
    await stopSrv(srv).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("chat settings card exposes separate ask-in-subchat and ask-in-new-chat buttons", async (t) => {
  const { registerHooks } = await import("node:module");
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const url = spec.startsWith("/app/") ? new URL("./public/" + spec.slice(5), import.meta.url).href : spec;
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());
  const { buildChatSettingsCardItems, buildModalOverlay } = await import("./public/modules/modals.js");
  const calls = [];
  const makeCtx = (session) => ({
    state: {
      cols: 100,
      rows: 40,
      activeKey: session.key,
      models: [{ id: "openai/gpt-5", shortId: "gpt-5", thinkingOptions: ["medium"] }],
      projects: [{ id: "p1", name: "p1" }],
      me: { codexEnabled: true, agyEnabled: true, devices: [] },
      copiedCodeKey: "",
      thinking: "medium",
      sessions: [session],
    },
    frame: { focus() {} },
    draw() {},
    activeSession: () => session,
    activeThinkingOptions: () => ["medium"],
    patchActiveSession() {},
    togglePinSession() {},
    toggleMuteSession: (s) => calls.push({ key: s.key, muted: !s.muted }),
    toggleUnreadSession: (s) => calls.push({ key: s.key, unread: !s.unread }),
    setSessionPermissions() {},
    syncActiveSessionToTelegram() {},
    compactActiveSession() {},
    copySessionRefLink() {},
    openWorkspaceModal() {},
    openMcpPickerModal() {},
    openChatSearch() {},
    openAskNeighborModal: (s, opts) => calls.push({ key: s.key, opts }),
  });

  for (const legacy of [false, true]) {
    const sess = {
      key: legacy ? "legacy:1" : "v3:codex:1:a",
      legacy,
      title: "тест",
      projectId: "p1",
      engine: "codex",
      model: "openai/gpt-5",
      workspace: { mode: "none" },
      mcps: [],
    };
    for (const maxWidth of [72, 58, 40, 28]) {
      const built = buildChatSettingsCardItems(makeCtx(sess), { session: sess, maxWidth, isModal: true });
      const subBtn = built.items.find((i) => i.id === "cs-ask-subchat");
      const sibBtn = built.items.find((i) => i.id === "cs-ask-neighbor");
      assert.ok(subBtn && sibBtn, `expected both ask buttons at w=${maxWidth} legacy=${legacy}`);
      if (maxWidth >= 31) {
        assert.equal(subBtn.text, "[спросить в новом подчате]");
        assert.equal(sibBtn.text, "[спросить в новом чате]");
      }
      assert.ok(subBtn.x + subBtn.text.length <= built.width - 1);
      assert.ok(sibBtn.x + sibBtn.text.length <= built.width - 1);
      if (maxWidth === 72 && !legacy) {
        subBtn.onActivate();
        sibBtn.onActivate();
      }
    }
  }
  assert.deepEqual(calls, [
    { key: "v3:codex:1:a", opts: { asSubchat: true } },
    { key: "v3:codex:1:a", opts: { asSubchat: false } },
  ]);

  const ctx = makeCtx({ key: "v3:codex:1:a", title: "тест" });
  ctx.state.modal = { kind: "new-project", title: "q", parentKey: "v3:codex:1:a", engine: "codex", model: "openai/gpt-5" };
  const subOverlay = buildModalOverlay(ctx);
  assert.equal(subOverlay.label, "новый подчат");
  assert.equal(subOverlay.items.find((i) => i.id === "np-box").title, "новый подчат");

  ctx.state.modal = { kind: "new-project", title: "q", parentKey: "", engine: "codex", model: "openai/gpt-5" };
  const sibOverlay = buildModalOverlay(ctx);
  assert.equal(sibOverlay.label, "новый диалог");
  assert.equal(sibOverlay.items.find((i) => i.id === "np-box").title, "новый диалог");

  const csCtx = makeCtx({
    key: "v3:codex:1:a",
    title: "разработка ui",
    projectId: "p1",
    engine: "codex",
    model: "openai/gpt-5",
    workspace: { mode: "none" },
    mcps: [],
  });
  csCtx.state.modal = { kind: "chat-settings", sessionKey: "v3:codex:1:a" };
  const csNamed = buildModalOverlay(csCtx);
  assert.equal(csNamed.label, "настройки диалога · разработка ui");
  assert.equal(csNamed.items.find((i) => i.id === "cs-box").title, "настройки диалога · разработка ui");

  csCtx.state.sessions[0].title = "   ";
  const csUnnamed = buildModalOverlay(csCtx);
  assert.equal(csUnnamed.label, "настройки диалога");
  assert.equal(csUnnamed.items.find((i) => i.id === "cs-box").title, "настройки диалога");

  csCtx.state.sessions[0].title = "очень длинное название диалога которое точно не поместится в одну строку рамки целиком";
  const csLong = buildModalOverlay(csCtx);
  const csBox = csLong.items.find((i) => i.id === "cs-box");
  assert.ok(csBox.title.startsWith("настройки диалога · "));
  assert.ok(csBox.title.length <= csBox.width - 10, `title overflowed: ${csBox.title.length} > ${csBox.width - 10}`);

  // Subchat settings card replaces [закрепить]/[открепить] with [замьютить]/[размьютить]
  const subSess = {
    key: "v3:codex:1:sub",
    parentKey: "v3:codex:1:a",
    muted: true,
    pinned: false,
    title: "подчат",
    projectId: "p1",
    engine: "codex",
    model: "openai/gpt-5",
    workspace: { mode: "none" },
    mcps: [],
  };
  const subCard = buildChatSettingsCardItems(makeCtx(subSess), { session: subSess, maxWidth: 72, isModal: true });
  assert.equal(subCard.items.find((i) => i.id === "cs-pin"), undefined);
  const muteBtn = subCard.items.find((i) => i.id === "cs-mute");
  assert.ok(muteBtn);
  assert.equal(muteBtn.text, "[размьютить]");
  muteBtn.onActivate();
  assert.deepEqual(calls.at(-1), { key: "v3:codex:1:sub", muted: false });

  const unmutedCard = buildChatSettingsCardItems(
    makeCtx({ ...subSess, muted: false }),
    { session: { ...subSess, muted: false }, maxWidth: 72, isModal: true }
  );
  assert.equal(unmutedCard.items.find((i) => i.id === "cs-mute").text, "[замьютить]");

  // Created dialog options modal includes [отметить непрочитанным] / [отметить прочитанным], hidden for new/legacy
  const normalSess = {
    key: "v3:codex:1:unread-test",
    title: "тест непрочитанного",
    projectId: "p1",
    engine: "codex",
    model: "openai/gpt-5",
    unread: false,
    workspace: { mode: "none" },
    mcps: [],
  };
  for (const maxWidth of [72, 58, 40, 28]) {
    const uCtx = makeCtx(normalSess);
    uCtx.state.modal = { kind: "chat-settings", sessionKey: normalSess.key };
    const uCard = buildChatSettingsCardItems(uCtx, { session: normalSess, maxWidth, isModal: true });
    const uBtn = uCard.items.find((i) => i.id === "cs-unread");
    assert.ok(uBtn, `expected cs-unread at w=${maxWidth}`);
    if (maxWidth >= 40) assert.equal(uBtn.text, "[отметить непрочитанным]");
    assert.ok(uBtn.x + uBtn.text.length <= uCard.width - 1);
    if (maxWidth === 72) {
      uBtn.onActivate();
      assert.equal(uCtx.state.modal, null);
      assert.deepEqual(calls.at(-1), { key: normalSess.key, unread: true });
    }
  }
  const alreadyUnread = { ...normalSess, unread: true };
  const readCard = buildChatSettingsCardItems(makeCtx(alreadyUnread), { session: alreadyUnread, maxWidth: 72, isModal: true });
  assert.equal(readCard.items.find((i) => i.id === "cs-unread").text, "[отметить прочитанным]");
  const newCard = buildChatSettingsCardItems(makeCtx(normalSess), { session: normalSess, maxWidth: 72, isModal: false });
  assert.equal(newCard.items.find((i) => i.id === "cs-unread"), undefined);
  const legacyCard = buildChatSettingsCardItems(
    makeCtx({ ...normalSess, key: "legacy:99", legacy: true }),
    { session: { ...normalSess, key: "legacy:99", legacy: true }, maxWidth: 72, isModal: true }
  );
  assert.equal(legacyCard.items.find((i) => i.id === "cs-unread"), undefined);

  // Sessions with nodeId render node + engine route prefix for codex/agy/claude without crashing
  for (const [engine, badge] of [
    ["codex", "cdx"],
    ["agy", "agy"],
    ["claude", "cld"],
  ]) {
    const routedSess = {
      key: `v3:${engine}:1:routed`,
      title: "роутинг",
      projectId: "p1",
      nodeId: "nd1",
      engine,
      source: engine,
      model: "openai/gpt-5",
      workspace: { mode: "none" },
      mcps: [],
    };
    const routedCtx = makeCtx(routedSess);
    routedCtx.state.nodes = [{ id: "nd1", name: "nd1", online: true, engines: ["codex", "agy", "claude"] }];
    const modalBuilt = buildChatSettingsCardItems(routedCtx, {
      session: routedSess,
      maxWidth: 72,
      isModal: true,
      title: "настройки диалога · роутинг",
    });
    assert.ok(modalBuilt.items.find((i) => i.id === "cs-box").title.startsWith(`nd1 · ${badge} · `));
    const emptyBuilt = buildChatSettingsCardItems(routedCtx, {
      session: routedSess,
      maxWidth: 72,
      isModal: false,
      title: "новый диалог",
    });
    assert.ok(emptyBuilt.items.find((i) => i.id === "cs-box").title.startsWith(`nd1 · ${badge} · `));
  }
});

test("FrameMono textBg fills internal spaces in messages without filling trailing width or breaking highlights", async (t) => {
  const { registerHooks } = await import("node:module");
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const url = spec.startsWith("/app/") ? new URL("./public/" + spec.slice(5), import.meta.url).href : spec;
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());

  const { Grid } = await import("./public/framemono/grid.js");
  const { FrameMono } = await import("./public/framemono/index.js");
  const { PALETTE } = await import("./public/modules/constants.js");
  const { buildMessageItems } = await import("./public/modules/messages.js?v=3.0.30");

  const fakeFm = Object.create(FrameMono.prototype);
  fakeFm.columns = 40;
  fakeFm.rows = 6;
  fakeFm.grid = new Grid(40, 6);
  fakeFm.palette = { background: "#130e20", foreground: "#ffffff", line: "#444", muted: "#888", dim: "#666", positive: "#fff" };
  fakeFm.nodes = new Map();
  fakeFm.hovered = null;
  fakeFm.pressed = null;
  fakeFm.menuId = null;
  fakeFm.menuInfo = null;
  fakeFm.marqueeId = null;
  fakeFm.buttonSurface = null;
  fakeFm.buttonColor = null;
  fakeFm.scrollHost = null;
  fakeFm.inputUnderlines = [];
  fakeFm._perfRecord = () => {};
  fakeFm.scheduleSyncSelection = () => {};
  fakeFm.hasActiveSelection = () => false;
  fakeFm.items = [
    {
      id: "r1",
      type: "rich",
      x: 3,
      y: 0,
      width: 35,
      textBg: "#130e20",
      runs: [
        { text: "привет ", color: "#fff" },
        { text: "мир", color: "#130e20", bg: "#ffaa00" },
        { text: " и все ", color: "#fff" },
      ],
    },
    {
      id: "r-blank",
      type: "rich",
      x: 3,
      y: 1,
      width: 35,
      textBg: "#130e20",
      runs: [{ text: " " }],
    },
    {
      id: "t1",
      type: "text",
      x: 1,
      y: 2,
      width: 30,
      text: "два слова",
      textBg: "#130e20",
    },
    {
      id: "rail",
      type: "text",
      x: 1,
      y: 3,
      width: 2,
      text: "│ ",
      textBg: "#130e20",
    },
  ];
  fakeFm.layoutCells();

  // Row 0: "привет " (cols 3..9), "мир" (cols 10..12), " и все" (cols 13..18), trailing " " (col 19)
  assert.equal(fakeFm.grid.cells[0][3].bg, "#130e20");
  assert.equal(fakeFm.grid.cells[0][9].glyph, " ");
  assert.equal(fakeFm.grid.cells[0][9].bg, "#130e20");
  assert.equal(fakeFm.grid.cells[0][10].bg, "#ffaa00");
  assert.equal(fakeFm.grid.cells[0][13].glyph, " ");
  assert.equal(fakeFm.grid.cells[0][13].bg, "#130e20");
  assert.equal(fakeFm.grid.cells[0][15].glyph, " ");
  assert.equal(fakeFm.grid.cells[0][15].bg, "#130e20");
  assert.equal(fakeFm.grid.cells[0][18].bg, "#130e20");
  assert.equal(fakeFm.grid.cells[0][19].bg, undefined);
  assert.equal(fakeFm.grid.cells[0][25], null);

  // Row 1: blank rich line must not get a stray dark cell
  assert.equal(fakeFm.grid.cells[1][3].bg, undefined);

  // Row 2: text item fills characters + internal space, not unused width beyond text
  assert.equal(fakeFm.grid.cells[2][1].bg, "#130e20");
  assert.equal(fakeFm.grid.cells[2][4].glyph, " ");
  assert.equal(fakeFm.grid.cells[2][4].bg, "#130e20");
  assert.equal(fakeFm.grid.cells[2][9].bg, "#130e20");
  assert.equal(fakeFm.grid.cells[2][10], null);

  // Row 3: side rail preserves its 1-cell margin space bg
  assert.equal(fakeFm.grid.cells[3][1].bg, "#130e20");
  assert.equal(fakeFm.grid.cells[3][2].glyph, " ");
  assert.equal(fakeFm.grid.cells[3][2].bg, "#130e20");

  // Verify buildMessageItems tags user & assistant message items with PALETTE.background
  const session = { key: "v3:codex:1:textbg", title: "тест" };
  const built = buildMessageItems(
    {
      state: {
        activeKey: session.key,
        me: { owner: "1", username: "tester" },
        messages: [
          { role: "user", num: 1, entryId: "u1", text: "вопрос из нескольких слов", timestamp: 1000 },
          { role: "assistant", num: 2, entryId: "a1", text: "ответ со [ссылкой](https://example.com) и пробелами", timestamp: 2000 },
        ],
        queuedTurns: [],
        streamingRunId: null,
        chatSearch: { open: false, query: "", activeIndex: 0, matchRows: [] },
      },
      draw() {},
      showNotice() {},
      getNative: () => null,
      activeSession: () => session,
      isSelfChatActive: () => false,
      getQueueForSession: () => [],
      forwardMessageToSelfChat() {},
    },
    80,
    30
  );
  const userRich = built.items.find((it) => it.id === "m0-b-0-0");
  const assistantRich = built.items.find((it) => it.id === "m1-b-0-0");
  const hitOnlyLink = built.items.find((it) => it.hitOnly);
  const selRegion = built.items.find((it) => it.type === "selectionRegion");
  assert.equal(userRich?.textBg, PALETTE.background);
  assert.equal(assistantRich?.textBg, PALETTE.background);
  assert.equal(hitOnlyLink?.textBg, undefined);
  assert.equal(selRegion?.textBg, undefined);
});
