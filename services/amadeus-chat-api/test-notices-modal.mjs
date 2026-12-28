import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { widthOf } from "./public/framemono/grid.js";
import {
  DEFAULT_NOTICE_MS,
  MAX_NOTICES,
  NOTICES_STORAGE_KEY,
  buildFooterStatusItems,
  buildNoticesModal,
  countUnreadNotices,
  dispatchNoticeLink,
  formatChatFinishedNotice,
  formatNoticeTime,
  loadNoticeHistory,
  markAllNoticesRead,
  normalizeNoticeLink,
  parseNoticeLink,
  parseShowNoticeArgs,
  recordNotice,
  removeNoticeById,
  saveNoticeHistory,
} from "./public/modules/notices-modal.js";

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
  };
}

describe("notices link protocol", () => {
  it("normalizes safe web and amadeus links and rejects unsafe schemes", () => {
    assert.deepEqual(normalizeNoticeLink("https://example.com/path?a=1"), {
      url: "https://example.com/path?a=1",
    });
    assert.deepEqual(
      normalizeNoticeLink({ url: "amadeus://plugins/browser", label: "плагин" }),
      { url: "amadeus://plugins/browser", label: "плагин" }
    );
    assert.deepEqual(normalizeNoticeLink("AMADEUS://chat/abc123/4"), {
      url: "amadeus://chat/abc123/4",
    });

    assert.equal(normalizeNoticeLink("javascript:alert(1)"), null);
    assert.equal(normalizeNoticeLink("data:text/html,hi"), null);
    assert.equal(normalizeNoticeLink("file:///etc/passwd"), null);
    assert.equal(normalizeNoticeLink("amadeus://"), null);
    assert.equal(normalizeNoticeLink("amadeus://bad space"), null);
    assert.equal(normalizeNoticeLink("not a url"), null);
  });

  it("parses showNotice overloads cleanly", () => {
    assert.deepEqual(parseShowNoticeArgs("привет"), {
      text: "привет",
      ms: DEFAULT_NOTICE_MS,
      link: null,
    });
    assert.deepEqual(parseShowNoticeArgs("привет", 5000), {
      text: "привет",
      ms: 5000,
      link: null,
    });
    assert.deepEqual(
      parseShowNoticeArgs("обновление", { url: "amadeus://clients", label: "обновления", ms: 8000 }),
      {
        text: "обновление",
        ms: 8000,
        link: { url: "amadeus://clients", label: "обновления" },
      }
    );
    assert.deepEqual(
      parseShowNoticeArgs("док", 4500, { link: "https://example.org/docs" }),
      {
        text: "док",
        ms: 4500,
        link: { url: "https://example.org/docs" },
      }
    );
    assert.deepEqual(
      parseShowNoticeArgs({ text: "объект", href: "amadeus://settings/theme", ms: 2000 }),
      {
        text: "объект",
        ms: 2000,
        link: { url: "amadeus://settings/theme" },
      }
    );
    assert.deepEqual(
      parseShowNoticeArgs("загрузка a.zip: 12%", 10000, { key: "download:42", silent: true }),
      {
        text: "загрузка a.zip: 12%",
        ms: 10000,
        link: null,
        key: "download:42",
        silent: true,
      }
    );
  });

  it("parses and dispatches web and internal amadeus links", async () => {
    const web = parseNoticeLink("https://example.com/test");
    assert.equal(web?.kind, "web");

    const chat = parseNoticeLink("amadeus://chat/abc/12");
    assert.equal(chat?.kind, "amadeus");
    assert.equal(chat?.route, "chat");
    assert.equal(chat?.param, "abc");
    assert.equal(chat?.tail, "12");

    const calls = [];
    const handlers = {
      closeNoticesModal: () => calls.push(["close"]),
      openWebLink: (u) => calls.push(["web", u]),
      openChatRef: async (u, lbl) => calls.push(["chat", u, lbl]),
      openPluginsView: async () => calls.push(["plugins"]),
      openPluginSettings: (id) => calls.push(["pluginSettings", id]),
      openSettingsModal: (tab) => calls.push(["settings", tab]),
      openClientsModal: () => calls.push(["clients"]),
      openStorageView: (rel) => calls.push(["storage", rel]),
      openArtifactsView: (tab) => calls.push(["artifacts", tab]),
    };

    assert.equal(await dispatchNoticeLink("https://example.com/x", handlers), true);
    assert.equal(await dispatchNoticeLink({ url: "amadeus://chat/abc/7", label: "чат" }, handlers), true);
    assert.equal(await dispatchNoticeLink("amadeus://plugins", handlers), true);
    assert.equal(await dispatchNoticeLink("amadeus://plugin/browser/settings", handlers), true);
    assert.equal(await dispatchNoticeLink("amadeus://settings/theme", handlers), true);
    assert.equal(await dispatchNoticeLink("amadeus://clients", handlers), true);
    assert.equal(await dispatchNoticeLink("amadeus://storage/docs/readme.md", handlers), true);
    assert.equal(await dispatchNoticeLink("amadeus://artifacts/files", handlers), true);
    assert.equal(await dispatchNoticeLink("amadeus://unknown-route", handlers), false);
    assert.equal(await dispatchNoticeLink("javascript:void(0)", handlers), false);

    assert.deepEqual(calls, [
      ["web", "https://example.com/x"],
      ["close"], ["chat", "amadeus://chat/abc/7", "чат"],
      ["close"], ["plugins"],
      ["close"], ["settings", "plugin:browser"],
      ["close"], ["settings", "theme"],
      ["close"], ["clients"],
      ["close"], ["storage", "docs/readme.md"],
      ["close"], ["artifacts", "files"],
      ["close"],
    ]);
  });
});

describe("notices store helpers", () => {
  it("records newest notices first with optional links, removes by id, and caps history", () => {
    let list = [];
    const r0 = recordNotice(list, "   \n  ", { now: 1000 });
    assert.equal(r0.entry, null);
    assert.equal(r0.list.length, 0);

    const r1 = recordNotice(list, "первое уведомление", { now: 1000, max: 3 });
    list = r1.list;
    const r2 = recordNotice(list, "второе\r\nуведомление", {
      now: 2000,
      max: 3,
      markRead: true,
      link: "https://example.com",
    });
    list = r2.list;
    const r3 = recordNotice(list, "третье", { now: 3000, max: 3, link: "javascript:alert(1)" });
    list = r3.list;
    const r4 = recordNotice(list, "четвёртое", { now: 4000, max: 3, link: "amadeus://plugins" });
    list = r4.list;

    assert.equal(list.length, 3);
    assert.deepEqual(
      list.map((x) => x.text),
      ["четвёртое", "третье", "второе\nуведомление"]
    );
    assert.deepEqual(list[0].link, { url: "amadeus://plugins" });
    assert.equal(list[1].link, undefined);
    assert.deepEqual(list[2].link, { url: "https://example.com/" });
    assert.equal(countUnreadNotices(list), 2);

    const removed = removeNoticeById(list, list[1].id);
    assert.equal(removed.removed, true);
    assert.deepEqual(removed.list.map((x) => x.text), ["четвёртое", "второе\nуведомление"]);
    assert.equal(removeNoticeById(removed.list, 999).removed, false);
  });

  it("persists and sanitizes notice history including links via storage", () => {
    const storage = makeMemoryStorage();
    const { list } = recordNotice([], "сохранено", {
      now: 1700000000000,
      link: { url: "amadeus://clients", label: "обновления" },
    });
    assert.equal(saveNoticeHistory(list, storage), true);
    const loaded = loadNoticeHistory(storage);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].text, "сохранено");
    assert.deepEqual(loaded[0].link, { url: "amadeus://clients", label: "обновления" });

    storage.setItem(NOTICES_STORAGE_KEY, "{bad json");
    assert.deepEqual(loadNoticeHistory(storage), []);

    storage.setItem(
      NOTICES_STORAGE_KEY,
      JSON.stringify([
        null,
        { id: 1, text: "   ", ts: 100, unread: true },
        { id: 5, text: "валидное", ts: 200, unread: true, link: { url: "javascript:bad" } },
        { id: 5, text: "дубликат id", ts: 300, unread: false, link: "https://example.com/ok" },
      ])
    );
    const sanitized = loadNoticeHistory(storage);
    assert.equal(sanitized.length, 2);
    assert.notEqual(sanitized[0].id, sanitized[1].id);
    assert.equal(sanitized[0].link, undefined);
    assert.deepEqual(sanitized[1].link, { url: "https://example.com/ok" });
    assert.ok(MAX_NOTICES >= 50);
  });

  it("marks all notices read and formats time", () => {
    let list = [];
    list = recordNotice(list, "a", { now: 1000 }).list;
    list = recordNotice(list, "b", { now: 2000, markRead: true }).list;
    list = recordNotice(list, "c", { now: 3000 }).list;

    const res = markAllNoticesRead(list);
    assert.equal(res.changed, true);
    assert.equal(countUnreadNotices(res.list), 0);
    assert.deepEqual([...res.unreadIds].sort((a, b) => a - b), [1, 3]);

    const base = new Date(2026, 5, 15, 14, 5, 9).getTime();
    assert.equal(formatNoticeTime(new Date(2026, 5, 15, 9, 4, 3).getTime(), base), "09:04");
    assert.equal(formatNoticeTime(new Date(2026, 5, 14, 23, 59, 0).getTime(), base), "14.06");
    assert.equal(formatNoticeTime(0, base), "--:--");
  });

  it("updates existing notice in place by key without spawning per-percent duplicates", () => {
    let list = [];
    const r0 = recordNotice(list, "загрузка archive.zip…", { now: 1000, key: "upload:1" });
    list = r0.list;
    const firstId = r0.entry.id;

    for (let pct = 1; pct <= 99; pct++) {
      const r = recordNotice(list, `загрузка archive.zip: ${pct}%`, {
        now: 1000 + pct * 10,
        key: "upload:1",
        silent: true,
      });
      list = r.list;
      assert.equal(r.entry.id, firstId);
    }
    assert.equal(list.length, 1);
    assert.equal(list[0].text, "загрузка archive.zip: 99%");
    assert.equal(countUnreadNotices(list), 1);

    // Separate notice arrives while transfer is still in progress
    list = recordNotice(list, "ответ готов", { now: 2500 }).list;
    assert.equal(list.length, 2);

    // User reads notices; subsequent silent progress ticks do not re-mark unread or jump order
    list = markAllNoticesRead(list).list;
    assert.equal(countUnreadNotices(list), 0);
    const tick = recordNotice(list, "загрузка archive.zip: 100%", {
      now: 2600,
      key: "upload:1",
      silent: true,
    });
    list = tick.list;
    assert.equal(list.length, 2);
    assert.equal(list[0].text, "ответ готов");
    assert.equal(list[1].id, firstId);
    assert.equal(list[1].text, "загрузка archive.zip: 100%");
    assert.equal(countUnreadNotices(list), 0);

    // Final non-silent completion updates the same entry, lifts it to the top, and marks unread
    const done = recordNotice(list, "загружено: archive.zip", { now: 2700, key: "upload:1" });
    list = done.list;
    assert.equal(list.length, 2);
    assert.equal(list[0].id, firstId);
    assert.equal(list[0].text, "загружено: archive.zip");
    assert.equal(countUnreadNotices(list), 1);

    // Key survives persistence round-trip
    const storage = makeMemoryStorage();
    saveNoticeHistory(list, storage);
    const loaded = loadNoticeHistory(storage);
    assert.equal(loaded[0].key, "upload:1");
  });
});

describe("buildFooterStatusItems", () => {
  it("always keeps (✦ N) button leftmost including (✦ 0) and hides connection status tokens", () => {
    let opened = 0;
    const defZero = buildFooterStatusItems({
      statusY: 29,
      maxStatusW: 40,
      connected: true,
      devices: [{ number: 1, online: true }, { number: 2, online: false }],
      unreadCount: 0,
      onOpenNotices: () => { opened++; },
    });
    assert.equal(defZero.items.length, 1);
    assert.equal(defZero.items[0].id, "st-notices-btn");
    assert.equal(defZero.items[0].x, 1);
    assert.equal(defZero.items[0].text, "[✦ 0]");
    assert.equal(defZero.width, 5);
    assert.equal(defZero.items.some((it) => it.id.startsWith("st-link-")), false);
    defZero.items[0].onActivate();
    assert.equal(opened, 1);

    const defUnread = buildFooterStatusItems({
      statusY: 29,
      maxStatusW: 40,
      connected: true,
      devices: [{ number: 1, online: true }, { number: 2, online: true }],
      unreadCount: 2,
      onOpenNotices: () => { opened++; },
    });
    assert.equal(defUnread.items.length, 1);
    assert.equal(defUnread.items[0].id, "st-notices-btn");
    assert.equal(defUnread.items[0].x, 1);
    assert.equal(defUnread.items[0].text, "[✦ 2]");
    assert.equal(defUnread.width, 5);
    assert.equal(defUnread.items.some((it) => it.id.startsWith("st-link-")), false);
    defUnread.items[0].onActivate();
    assert.equal(opened, 2);
  });

  it("places active notice and pairing button to the right of leftmost (✦ N) without max-width squeeze", () => {
    let pairingOpened = 0;
    const pRes = buildFooterStatusItems({
      statusY: 29,
      maxStatusW: 40,
      pendingPairingHidden: true,
      notice: "уведомление",
      unreadCount: 3,
      onOpenPairing: () => { pairingOpened++; },
    });
    assert.equal(pRes.items[0].id, "st-notices-btn");
    assert.equal(pRes.items[0].x, 1);
    assert.equal(pRes.items[0].text, "[✦ 3]");
    assert.equal(pRes.items[1].id, "st-pair-open");
    assert.equal(pRes.items[1].x, 7);
    pRes.items[1].onActivate();
    assert.equal(pairingOpened, 1);

    // Unbounded notice text is not squeezed by unread badge
    let opened = 0;
    const nRes = buildFooterStatusItems({
      statusY: 29,
      notice: "очень длинное\nуведомление без обрезки ширины",
      unreadCount: 2,
      onOpenNotices: () => { opened++; },
    });
    assert.equal(nRes.items[0].id, "st-notices-btn");
    assert.equal(nRes.items[0].x, 1);
    assert.equal(nRes.items[0].text, "[✦ 2]");
    assert.equal(nRes.items[1].id, "st-status");
    assert.equal(nRes.items[1].x, 7);
    assert.equal(nRes.items[1].text, "очень длинное уведомление без обрезки ширины");
    assert.equal(nRes.items[1].width, nRes.items[1].text.length);
    nRes.items[1].onActivate();
    assert.equal(opened, 1);
  });
});

describe("buildNoticesModal framed cards", () => {
  const modalCloseBtn = (id, w, onClose) => ({
    id,
    type: "button",
    x: w - 5,
    y: 0,
    text: "[×]",
    onActivate: onClose,
  });

  it("uses single-cell glyphs for copy and link icons", () => {
    assert.equal(widthOf("❐"), 1);
    assert.equal(widthOf("↗"), 1);
    assert.equal(widthOf("▾"), 1);
    assert.equal(widthOf("▴"), 1);
    assert.equal(widthOf("×"), 1);
  });

  it("formats chat finished notices with amadeus://chat link", () => {
    const info = formatChatFinishedNotice({
      session: { key: "v3:codex:1:abc123", title: "фикс футера" },
      sessionKey: "v3:codex:1:abc123",
      preview: "Готово, тесты зелёные",
      chatRef: "amadeus://chat/abc123",
    });
    assert.equal(info.text, "фикс футера: Готово, тесты зелёные");
    assert.deepEqual(info.link, { url: "amadeus://chat/abc123", label: "фикс футера" });

    const comp = formatChatFinishedNotice({
      session: { key: "v3:agy:1:xyz", title: "ревью" },
      sessionKey: "v3:agy:1:xyz",
      kind: "compaction",
    });
    assert.equal(comp.text, "сжатие контекста · ревью");
    assert.deepEqual(comp.link, { url: "amadeus://chat/xyz", label: "ревью" });
  });

  it("caps modal width, aligns fixed (↗)(❐)(▾) | text | (×) columns, puts time under buttons, and uses help-style new divider", async () => {
    const now = Date.now();
    let list = [];
    // Read short notice without link
    list = recordNotice(list, "текст скопирован", { now: now - 5000 }).list;
    // Unread long chat notice with link -> (↗)(❐)(▾) on left, chat title on top border, time under buttons
    list = recordNotice(
      list,
      "вордкрафт: ошибка плагина player-core — не удалось подключиться к локальному сервису на порту 38421, проверь запуск процесса",
      { now, link: { url: "amadeus://chat/abc123", label: "вордкрафт" } }
    ).list;

    const longItem = list[0];
    const shortItem = list[1];
    let copied = "";
    let openedLink = null;
    const removedIds = [];
    const state = {
      cols: 180,
      rows: 28,
      notices: list,
      modal: { kind: "notices", freshIds: new Set([longItem.id]), expandedIds: new Set(), feedback: "", feedbackTimer: null },
    };
    const ctx = {
      state,
      draw: () => {},
      clearNotices: () => { state.notices = []; },
      removeNotice: (id) => {
        removedIds.push(id);
        state.notices = state.notices.filter((it) => it.id !== id);
      },
      openNoticeLink: (lnk) => { openedLink = lnk; },
      copyTextToClipboard: async (txt) => {
        copied = txt;
        return true;
      },
    };

    const overlay = buildNoticesModal(ctx, state.modal, modalCloseBtn);
    assert.ok(overlay);
    assert.equal(overlay.width, 96);

    // Count and (очистить) · (×) live in the top border with no subheader divider
    const box = overlay.items.find((it) => it.id === "nt-box");
    const clearBtn = overlay.items.find((it) => it.id === "nt-clear");
    const clearDot = overlay.items.find((it) => it.id === "nt-clear-dot");
    const closeBtn = overlay.items.find((it) => it.id === "nt-close");
    assert.equal(box?.title, "уведомления: 2");
    assert.equal(box?.dividers, undefined);
    assert.equal(overlay.items.find((it) => it.id === "nt-summary"), undefined);
    assert.equal(clearBtn?.y, 0);
    assert.equal(clearBtn?.text, "[очистить]");
    assert.equal(clearDot?.y, 0);
    assert.equal(clearDot?.text, " · ");
    assert.equal(clearBtn.x + 10, clearDot.x);
    assert.equal(clearDot.x + 3, closeBtn.x);

    const scroll = overlay.items.find((it) => it.id === "nt-scroll");
    assert.equal(scroll?.y, 1);
    assert.equal(scroll?.height, overlay.height - 2);
    const byId = (id) => scroll.items.find((it) => it.id === id);

    // No "новенькое" header; divider between new and read cards carries "прочитанное" at the start
    assert.equal(byId("nt-hdr-new"), undefined);
    const readDiv = byId("nt-read-div");
    const readDivLabel = byId("nt-read-div-label");
    assert.ok(readDiv && /^─+$/.test(readDiv.text));
    assert.equal(readDivLabel?.text, " прочитанное ");
    assert.equal(readDivLabel?.y, readDiv.y);
    assert.equal(readDivLabel?.x, readDiv.x + 2);

    // Each notice has its own calm-bordered box of height 3 when collapsed
    const longCard = byId(`nt-card-${longItem.id}`);
    const shortCard = byId(`nt-card-${shortItem.id}`);
    assert.equal(longCard?.type, "box");
    assert.equal(longCard?.height, 3);
    assert.equal(shortCard?.type, "box");
    assert.equal(shortCard?.height, 3);
    assert.equal(longCard.color, shortCard.color);
    assert.ok(longCard.y < readDiv.y && readDiv.y < shortCard.y);

    // Left and right vertical dividers align identically across ALL cards
    const lDivTop = byId(`nt-ldiv-top-${longItem.id}`);
    const lDivMid = byId(`nt-ldiv-${longItem.id}-0`);
    const lDivBot = byId(`nt-ldiv-bot-${longItem.id}`);
    const shortLDiv = byId(`nt-ldiv-${shortItem.id}-0`);
    const rDivTop = byId(`nt-rdiv-top-${longItem.id}`);
    const rDivMid = byId(`nt-rdiv-${longItem.id}-0`);
    const rDivBot = byId(`nt-rdiv-bot-${longItem.id}`);
    const shortRDiv = byId(`nt-rdiv-${shortItem.id}-0`);
    assert.equal(lDivTop?.text, "┬");
    assert.equal(lDivMid?.text, "│");
    assert.equal(lDivBot?.text, "┴");
    assert.equal(rDivTop?.text, "┬");
    assert.equal(rDivMid?.text, "│");
    assert.equal(rDivBot?.text, "┴");
    assert.equal(lDivMid.x, shortLDiv.x);
    assert.equal(rDivMid.x, shortRDiv.x);

    // Fixed button order on left: (↗) then (❐) then (▾)
    const lnkBtn = byId(`nt-lnk-${longItem.id}`);
    const cpyBtn = byId(`nt-cpy-${longItem.id}`);
    const togBtn = byId(`nt-tog-${longItem.id}`);
    const txtItem = byId(`nt-txt-${longItem.id}-0`);
    const delBtn = byId(`nt-del-${longItem.id}`);
    assert.equal(lnkBtn?.text, "[↗]");
    assert.equal(cpyBtn?.text, "[❐]");
    assert.equal(togBtn?.text, "[▾]");
    assert.equal(delBtn?.text, "[×]");
    assert.ok(lnkBtn.x < cpyBtn.x && cpyBtn.x < togBtn.x && togBtn.x + 3 < lDivMid.x);
    assert.ok(txtItem.x > lDivMid.x && txtItem.x + txtItem.width < rDivMid.x);
    assert.ok(delBtn.x > rDivMid.x && delBtn.x + 3 <= longCard.x + longCard.width - 1);

    // Copy button aligns vertically across cards even when (↗) and (▾) are absent
    const shortCpy = byId(`nt-cpy-${shortItem.id}`);
    assert.equal(shortCpy?.x, cpyBtn.x);
    assert.equal(byId(`nt-tog-${shortItem.id}`), undefined);
    assert.equal(byId(`nt-lnk-${shortItem.id}`), undefined);

    // Date/time sits on the bottom border directly under the left button column (without seconds)
    const timeBadge = byId(`nt-time-${longItem.id}`);
    assert.ok(timeBadge);
    assert.equal(timeBadge.y, longCard.y + longCard.height - 1);
    assert.ok(timeBadge.x > longCard.x && timeBadge.x + timeBadge.width <= lDivBot.x);
    assert.match(timeBadge.text.trim(), /^\d{2}:\d{2}$/);

    // Chat source title moves into the top border above text and is stripped from body prefix
    const hdr = byId(`nt-hdr-${longItem.id}`);
    assert.equal(hdr?.text, " вордкрафт ");
    assert.ok(hdr.x > lDivTop.x && hdr.x + hdr.width < rDivTop.x);
    assert.ok(!txtItem.text.startsWith("вордкрафт:"));

    // Clicking (▾) expands card height, switches to (▴), and keeps time on bottom border
    togBtn.onActivate();
    const expandedOverlay = buildNoticesModal(ctx, state.modal, modalCloseBtn);
    const expScroll = expandedOverlay.items.find((it) => it.id === "nt-scroll");
    const expById = (id) => expScroll.items.find((it) => it.id === id);
    const expCard = expById(`nt-card-${longItem.id}`);
    assert.ok(expCard.height > 3);
    assert.equal(expById(`nt-tog-${longItem.id}`)?.text, "[▴]");
    assert.equal(expById(`nt-time-${longItem.id}`)?.y, expCard.y + expCard.height - 1);
    assert.equal(expById(`nt-ldiv-top-${longItem.id}`)?.x, lDivTop.x);
    assert.equal(expById(`nt-rdiv-top-${longItem.id}`)?.x, rDivTop.x);

    // Clicking (❐) copies full text and shows amber feedback in the top border title
    cpyBtn.onActivate();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(copied, longItem.text);
    assert.equal(state.modal.feedback, "скопировано");
    const fbOverlay = buildNoticesModal(ctx, state.modal, modalCloseBtn);
    const fbBox = fbOverlay.items.find((it) => it.id === "nt-box");
    assert.equal(fbBox?.title, "уведомления: 2 · ✦ скопировано");
    assert.ok(fbBox?.titleColor);

    // Clicking (↗) invokes openNoticeLink with normalized link
    lnkBtn.onActivate();
    assert.deepEqual(openedLink, { url: "amadeus://chat/abc123", label: "вордкрафт" });

    // Clicking (×) removes only that single notice
    delBtn.onActivate();
    assert.deepEqual(removedIds, [longItem.id]);
    assert.equal(state.notices.length, 1);
    assert.equal(state.notices[0].id, shortItem.id);

    // Clicking (очистить) clears all notices and hides clear button + dot in top border
    clearBtn.onActivate();
    assert.equal(state.notices.length, 0);
    const emptyOverlay = buildNoticesModal(ctx, state.modal, modalCloseBtn);
    assert.equal(emptyOverlay.items.find((it) => it.id === "nt-box")?.title, "уведомления");
    assert.equal(emptyOverlay.items.find((it) => it.id === "nt-clear"), undefined);
    assert.equal(emptyOverlay.items.find((it) => it.id === "nt-clear-dot"), undefined);

    expandedOverlay.onDismiss();
    assert.equal(state.modal, null);
  });
});
