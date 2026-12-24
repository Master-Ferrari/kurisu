import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MAX_NOTICES,
  NOTICES_STORAGE_KEY,
  buildFooterStatusItems,
  buildNoticesModal,
  countUnreadNotices,
  formatNoticeTime,
  loadNoticeHistory,
  markAllNoticesRead,
  recordNotice,
  saveNoticeHistory,
} from "./public/modules/notices-modal.js";

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
  };
}

describe("notices store helpers", () => {
  it("records newest notices first, ignores blanks, and caps history", () => {
    let list = [];
    const r0 = recordNotice(list, "   \n  ", { now: 1000 });
    assert.equal(r0.entry, null);
    assert.equal(r0.list.length, 0);

    const r1 = recordNotice(list, "первое уведомление", { now: 1000, max: 3 });
    list = r1.list;
    const r2 = recordNotice(list, "второе\r\nуведомление", { now: 2000, max: 3, markRead: true });
    list = r2.list;
    const r3 = recordNotice(list, "третье", { now: 3000, max: 3 });
    list = r3.list;
    const r4 = recordNotice(list, "четвёртое", { now: 4000, max: 3 });
    list = r4.list;

    assert.equal(list.length, 3);
    assert.deepEqual(
      list.map((x) => x.text),
      ["четвёртое", "третье", "второе\nуведомление"]
    );
    assert.equal(list[0].id, 4);
    assert.equal(list[0].unread, true);
    assert.equal(list[2].unread, false);
    assert.equal(countUnreadNotices(list), 2);
  });

  it("persists and sanitizes notice history via storage", () => {
    const storage = makeMemoryStorage();
    const { list } = recordNotice([], "сохранено", { now: 1700000000000 });
    assert.equal(saveNoticeHistory(list, storage), true);
    const loaded = loadNoticeHistory(storage);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].text, "сохранено");
    assert.equal(loaded[0].unread, true);

    // Corrupted JSON or invalid rows should not throw
    storage.setItem(NOTICES_STORAGE_KEY, "{bad json");
    assert.deepEqual(loadNoticeHistory(storage), []);

    storage.setItem(
      NOTICES_STORAGE_KEY,
      JSON.stringify([
        null,
        { id: 1, text: "   ", ts: 100, unread: true },
        { id: 5, text: "валидное", ts: 200, unread: true },
        { id: 5, text: "дубликат id", ts: 300, unread: false },
      ])
    );
    const sanitized = loadNoticeHistory(storage);
    assert.equal(sanitized.length, 2);
    assert.notEqual(sanitized[0].id, sanitized[1].id);
    assert.ok(MAX_NOTICES >= 50);
  });

  it("marks all notices read and returns previously unread ids", () => {
    let list = [];
    list = recordNotice(list, "a", { now: 1000 }).list;
    list = recordNotice(list, "b", { now: 2000, markRead: true }).list;
    list = recordNotice(list, "c", { now: 3000 }).list;

    const res = markAllNoticesRead(list);
    assert.equal(res.changed, true);
    assert.equal(countUnreadNotices(res.list), 0);
    assert.deepEqual([...res.unreadIds].sort((a, b) => a - b), [1, 3]);

    const res2 = markAllNoticesRead(res.list);
    assert.equal(res2.changed, false);
    assert.equal(res2.unreadIds.size, 0);
  });

  it("formats notice time with seconds for same day and date for older days", () => {
    const base = new Date(2026, 5, 15, 14, 5, 9).getTime();
    const sameDay = new Date(2026, 5, 15, 9, 4, 3).getTime();
    const prevDay = new Date(2026, 5, 14, 23, 59, 0).getTime();

    assert.equal(formatNoticeTime(sameDay, base), "09:04:03");
    assert.equal(formatNoticeTime(prevDay, base), "14.06 23:59");
    assert.equal(formatNoticeTime(0, base), "--:--");
  });
});

describe("buildFooterStatusItems", () => {
  it("keeps pairing button highest priority", () => {
    let pairingOpened = 0;
    const res = buildFooterStatusItems({
      statusY: 29,
      maxStatusW: 40,
      pendingPairingHidden: true,
      notice: "какое-то уведомление",
      unreadCount: 3,
      onOpenPairing: () => { pairingOpened++; },
    });
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].id, "st-pair-open");
    res.items[0].onActivate();
    assert.equal(pairingOpened, 1);
  });

  it("makes active notice clickable in bottom-left footer", () => {
    let opened = 0;
    const res = buildFooterStatusItems({
      statusY: 29,
      maxStatusW: 25,
      notice: "очень длинное\nуведомление для проверки",
      onOpenNotices: () => { opened++; },
    });
    assert.equal(res.items.length, 1);
    const btn = res.items[0];
    assert.equal(btn.id, "st-status");
    assert.equal(btn.type, "button");
    assert.equal(btn.width, 25);
    assert.equal(btn.text, "✦ очень длинное уведомление для проверки");
    assert.equal(btn.marquee, true);
    btn.onActivate();
    assert.equal(opened, 1);
  });

  it("makes connection status clickable and shows unread badge within maxStatusW", () => {
    let opened = 0;
    const res = buildFooterStatusItems({
      statusY: 29,
      maxStatusW: 24,
      connected: true,
      devices: [
        { number: 1, online: true },
        { number: 2, online: false },
      ],
      unreadCount: 5,
      onOpenNotices: () => { opened++; },
    });
    assert.ok(res.items.length >= 2);
    assert.ok(res.width <= 24);
    const badge = res.items.find((it) => it.id === "st-notices-badge");
    assert.ok(badge);
    assert.equal(badge.text, "✦5");
    assert.equal(badge.buttonGroup, "st-notices");
    for (const it of res.items) {
      assert.equal(it.type, "button");
      assert.equal(it.buttonGroup, "st-notices");
    }
    res.items[0].onActivate();
    badge.onActivate();
    assert.equal(opened, 2);
  });

  it("caps unread badge at 99+ and stays clean when unread is zero", () => {
    const clean = buildFooterStatusItems({
      statusY: 29,
      maxStatusW: 30,
      connected: true,
      devices: [{ number: 1, online: true }],
      unreadCount: 0,
    });
    assert.equal(clean.items.find((it) => it.id === "st-notices-badge"), undefined);
    assert.equal(clean.items.length, 2);

    const many = buildFooterStatusItems({
      statusY: 29,
      maxStatusW: 30,
      connected: true,
      devices: [],
      unreadCount: 142,
    });
    const badge = many.items.find((it) => it.id === "st-notices-badge");
    assert.equal(badge?.text, "✦99+");
  });
});

describe("buildNoticesModal", () => {
  const modalCloseBtn = (id, w, onClose) => ({
    id,
    type: "button",
    x: w - 5,
    y: 0,
    text: "[×]",
    onActivate: onClose,
  });

  it("renders empty modal state without clear button", () => {
    const state = { cols: 80, rows: 24, notices: [], modal: { kind: "notices", freshIds: new Set() } };
    const overlay = buildNoticesModal(
      { state, draw: () => {}, clearNotices: () => {} },
      state.modal,
      modalCloseBtn
    );
    assert.ok(overlay);
    assert.equal(overlay.type, "overlay");
    assert.equal(overlay.items.find((it) => it.id === "nt-clear"), undefined);
    const scroll = overlay.items.find((it) => it.id === "nt-scroll");
    assert.ok(scroll.items.some((it) => it.id === "nt-empty-title"));
  });

  it("renders list in wide and narrow viewports, copies on click, and clears on action", async () => {
    const now = Date.now();
    let list = [];
    list = recordNotice(list, "первое сообщение", { now: now - 5000 }).list;
    list = recordNotice(list, "длинная ошибка плагина: не удалось подключиться к локальному сервису", { now }).list;

    let draws = 0;
    let cleared = 0;
    let copied = "";
    const state = {
      cols: 88,
      rows: 26,
      notices: list,
      modal: { kind: "notices", freshIds: new Set([list[0].id]), feedback: "", feedbackTimer: null },
    };
    const ctx = {
      state,
      draw: () => { draws++; },
      clearNotices: () => {
        cleared++;
        state.notices = [];
      },
      copyTextToClipboard: async (txt) => {
        copied = txt;
        return true;
      },
    };

    const wideOverlay = buildNoticesModal(ctx, state.modal, modalCloseBtn);
    assert.ok(wideOverlay);
    const scroll = wideOverlay.items.find((it) => it.id === "nt-scroll");
    assert.ok(scroll.items.some((it) => it.id === `nt-mk-${list[0].id}`));
    assert.equal(scroll.items.some((it) => it.id === `nt-mk-${list[1].id}`), false);

    const firstTextBtn = scroll.items.find((it) => it.id === `nt-txt-${list[0].id}-0`);
    assert.ok(firstTextBtn);
    firstTextBtn.onActivate();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(copied, list[0].text);
    assert.equal(state.modal.feedback, "скопировано");
    assert.ok(draws > 0);

    // Narrow viewport still lays out cleanly without overlapping widths
    state.cols = 34;
    state.rows = 18;
    const narrowOverlay = buildNoticesModal(ctx, state.modal, modalCloseBtn);
    assert.ok(narrowOverlay);
    assert.equal(narrowOverlay.width, 30);

    // Clear button clears notices and resets feedback timer
    const clearBtn = narrowOverlay.items.find((it) => it.id === "nt-clear");
    assert.ok(clearBtn);
    clearBtn.onActivate();
    assert.equal(cleared, 1);
    assert.equal(state.notices.length, 0);

    // Dismiss closes modal cleanly
    narrowOverlay.onDismiss();
    assert.equal(state.modal, null);
  });
});
