import assert from "node:assert/strict";
import module from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CHAT_SCROLL_BOTTOM_EPS,
  CHAT_SCROLL_MAX_SESSIONS,
  CHAT_SCROLL_STORAGE_PREFIX,
  captureChatScrollAnchor,
  createChatScrollStore,
  createResizeAnchorTracker,
  resolveChatScrollAnchor,
} from "./public/modules/chat-scroll.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
if (typeof module.registerHooks === "function") {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("/app/")) {
        const clean = specifier.slice("/app/".length).split("?")[0];
        return { url: pathToFileURL(path.join(publicDir, clean)).href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}
const { buildMessageItems } = await import("./public/modules/messages.js");

function createMemoryStorage(initial = {}, { failAfterWrites = Infinity, quotaChars = Infinity } = {}) {
  const map = new Map(Object.entries(initial));
  let writeCount = 0;
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      writeCount += 1;
      const str = String(value);
      if (writeCount > failAfterWrites || str.length > quotaChars) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      map.set(key, str);
    },
    removeItem(key) {
      map.delete(key);
    },
    get _map() {
      return map;
    },
    get _writes() {
      return writeCount;
    },
  };
}

test("chat-scroll exports expected constants", () => {
  assert.equal(CHAT_SCROLL_STORAGE_PREFIX, "amadeus.chatScroll.");
  assert.equal(CHAT_SCROLL_MAX_SESSIONS, 150);
  assert.equal(CHAT_SCROLL_BOTTOM_EPS, 0.75);
});

test("captureChatScrollAnchor handles invalid metrics, bottom sentinel, header offsets, gaps and empty rowMap", () => {
  const rowMap = [
    { idx: 0, num: 1, entryId: "e1", timestamp: 1000, y: 1, endY: 11, height: 10 },
    { idx: 1, num: 2, entryId: "e2", timestamp: 2000, y: 13, endY: 25, height: 12 },
    { idx: 2, num: 3, entryId: "e3", timestamp: 3000, y: 25, endY: 45, height: 20 },
  ];

  // Invalid metrics -> null
  assert.equal(captureChatScrollAnchor(null, rowMap), null);
  assert.equal(captureChatScrollAnchor(undefined, rowMap), null);
  assert.equal(captureChatScrollAnchor({}, rowMap), null);
  assert.equal(captureChatScrollAnchor({ topRow: Number.NaN, maxRow: 100, remainingRows: 50 }, rowMap), null);
  assert.equal(captureChatScrollAnchor({ topRow: 10, maxRow: Number.NaN, remainingRows: 50 }, rowMap), null);
  assert.equal(captureChatScrollAnchor({ topRow: 10, maxRow: 100, remainingRows: Number.NaN }, rowMap), null);

  // At bottom via small maxRow or remainingRows <= CHAT_SCROLL_BOTTOM_EPS
  const shortContent = captureChatScrollAnchor(
    { topRow: 0, maxRow: 0.4, remainingRows: 0.4 },
    rowMap,
    { width: 80, height: 30, now: () => 5000 }
  );
  assert.deepEqual(shortContent, {
    atBottom: true,
    width: 80,
    height: 30,
    topRow: 0,
    maxRow: 0.4,
    updatedAt: 5000,
  });

  const nearBottom = captureChatScrollAnchor(
    { topRow: 99.25, maxRow: 100, remainingRows: CHAT_SCROLL_BOTTOM_EPS },
    rowMap,
    { width: 90, height: 30, now: () => 5001 }
  );
  assert.equal(nearBottom.atBottom, true);

  // Right on message header (rowOffset = 0, fraction = 0)
  const onHeader = captureChatScrollAnchor(
    { topRow: 13, maxRow: 100, remainingRows: 87 },
    rowMap,
    { width: 80, height: 30, now: () => 5002 }
  );
  assert.equal(onHeader.atBottom, false);
  assert.equal(onHeader.entryId, "e2");
  assert.equal(onHeader.num, 2);
  assert.equal(onHeader.timestamp, 2000);
  assert.equal(onHeader.idx, 1);
  assert.equal(onHeader.rowOffset, 0);
  assert.equal(onHeader.fraction, 0);
  assert.equal(onHeader.msgHeight, 12);
  assert.equal(onHeader.ratio, 0.13);

  // Inside message (positive rowOffset and fraction)
  const midMsg = captureChatScrollAnchor(
    { topRow: 30, maxRow: 100, remainingRows: 70 },
    rowMap,
    { width: 80, height: 30 }
  );
  assert.equal(midMsg.entryId, "e3");
  assert.equal(midMsg.rowOffset, 5);
  assert.equal(midMsg.msgHeight, 20);
  assert.equal(midMsg.fraction, 0.25);

  // In gap directly above message e2 (topRow = 12, e1 ends at 11, e2 starts at 13)
  const inGap = captureChatScrollAnchor(
    { topRow: 12, maxRow: 100, remainingRows: 88 },
    rowMap,
    { width: 80, height: 30 }
  );
  assert.equal(inGap.entryId, "e2");
  assert.equal(inGap.rowOffset, -1);
  assert.equal(inGap.fraction, 0);

  // Past last message endY -> anchors to last message
  const pastLast = captureChatScrollAnchor(
    { topRow: 60, maxRow: 100, remainingRows: 40 },
    rowMap,
    { width: 80, height: 30 }
  );
  assert.equal(pastLast.entryId, "e3");
  assert.equal(pastLast.rowOffset, 35);
  assert.equal(pastLast.fraction, 1);

  // Empty rowMap -> fallback anchor
  const emptyAnchor = captureChatScrollAnchor(
    { topRow: 25, maxRow: 100, remainingRows: 75 },
    [],
    { width: 80, height: 30, now: () => 6000 }
  );
  assert.deepEqual(emptyAnchor, {
    atBottom: false,
    entryId: "",
    num: 0,
    timestamp: 0,
    idx: -1,
    rowOffset: 0,
    fraction: 0,
    msgHeight: 0,
    width: 80,
    height: 30,
    topRow: 25,
    maxRow: 100,
    ratio: 0.25,
    updatedAt: 6000,
  });

  // Pixel fallback & negative size sanitization
  const pxAnchor = captureChatScrollAnchor(
    { topPx: 280, maxPx: 1400, cellHeight: 14 },
    rowMap,
    { width: -10, height: -5 }
  );
  assert.equal(pxAnchor.atBottom, false);
  assert.equal(pxAnchor.entryId, "e2");
  assert.equal(pxAnchor.topRow, 20);
  assert.equal(pxAnchor.width, 0);
  assert.equal(pxAnchor.height, 0);
});

test("resolveChatScrollAnchor prioritizes entryId -> num -> timestamp(+idx) -> idx-only fallback and handles width changes", () => {
  const baseRowMap = [
    { idx: 0, num: 1, entryId: "e1", timestamp: 1000, y: 1, endY: 11, height: 10 },
    { idx: 1, num: 2, entryId: "e2", timestamp: 2000, y: 11, endY: 31, height: 20 },
    { idx: 2, num: 3, entryId: "e3", timestamp: 3000, y: 31, endY: 51, height: 20 },
  ];

  // Null / atBottom anchors -> bottom mode
  assert.deepEqual(resolveChatScrollAnchor(null, baseRowMap, { maxRow: 80 }), { mode: "bottom", row: 80 });
  assert.deepEqual(
    resolveChatScrollAnchor({ atBottom: true, topRow: 40, maxRow: 40 }, baseRowMap, { maxRow: 120 }),
    { mode: "bottom", row: 120 }
  );

  // Same width -> exact rowOffset recovery even if earlier message height shifted
  const anchorMid = captureChatScrollAnchor(
    { topRow: 16, maxRow: 80, remainingRows: 64 },
    baseRowMap,
    { width: 90, height: 30 }
  );
  const shiftedSameWidth = [
    { idx: 0, num: 1, entryId: "e1", timestamp: 1000, y: 1, endY: 15, height: 14 },
    { idx: 1, num: 2, entryId: "e2", timestamp: 2000, y: 15, endY: 35, height: 20 },
  ];
  assert.deepEqual(
    resolveChatScrollAnchor(anchorMid, shiftedSameWidth, { maxRow: 84 }, { width: 90 }),
    { mode: "row", row: 20, matched: true }
  );

  // Changed width -> proportional fraction * newHeight (fraction = 5/20 = 0.25, newHeight = 40 -> +10)
  const wrappedNarrow = [
    { idx: 0, num: 1, entryId: "e1", timestamp: 1000, y: 1, endY: 21, height: 20 },
    { idx: 1, num: 2, entryId: "e2", timestamp: 2000, y: 21, endY: 61, height: 40 },
  ];
  assert.deepEqual(
    resolveChatScrollAnchor(anchorMid, wrappedNarrow, { maxRow: 120 }, { width: 50 }),
    { mode: "row", row: 31, matched: true }
  );

  // Negative/zero rowOffset (at or above header) stays pinned to header even when width changes
  const anchorGap = captureChatScrollAnchor(
    { topRow: 10, maxRow: 80, remainingRows: 70 },
    [
      { idx: 0, num: 1, entryId: "e1", timestamp: 1000, y: 1, endY: 9, height: 8 },
      { idx: 1, num: 2, entryId: "e2", timestamp: 2000, y: 11, endY: 31, height: 20 },
    ],
    { width: 90, height: 30 }
  );
  assert.equal(anchorGap.rowOffset, -1);
  assert.deepEqual(
    resolveChatScrollAnchor(anchorGap, wrappedNarrow, { maxRow: 120 }, { width: 50 }),
    { mode: "row", row: 20, matched: true }
  );

  // Match priority 2: by num when entryId missing
  const byNum = resolveChatScrollAnchor(
    { atBottom: false, entryId: "", num: 3, timestamp: 0, idx: 0, rowOffset: 2, fraction: 0.1, width: 90, topRow: 33, maxRow: 80, ratio: 0.4 },
    baseRowMap,
    { maxRow: 80 },
    { width: 90 }
  );
  assert.deepEqual(byNum, { mode: "row", row: 33, matched: true });

  // Match priority 3: by timestamp + closest idx when multiple share timestamp
  const dupTsRowMap = [
    { idx: 1, num: 0, entryId: "", timestamp: 9999, y: 10, endY: 20 },
    { idx: 5, num: 0, entryId: "", timestamp: 9999, y: 50, endY: 60 },
    { idx: 9, num: 0, entryId: "", timestamp: 9999, y: 90, endY: 100 },
  ];
  const byTsClosest = resolveChatScrollAnchor(
    { atBottom: false, entryId: "", num: 0, timestamp: 9999, idx: 6, rowOffset: 0, fraction: 0, width: 80, topRow: 50, maxRow: 120, ratio: 0.4 },
    dupTsRowMap,
    { maxRow: 120 },
    { width: 80 }
  );
  assert.deepEqual(byTsClosest, { mode: "row", row: 50, matched: true });

  // Match priority 4: by idx ONLY when entryId and num are absent
  const byIdxAllowed = resolveChatScrollAnchor(
    { atBottom: false, entryId: "", num: 0, timestamp: 0, idx: 2, rowOffset: 4, fraction: 0.2, width: 90, topRow: 35, maxRow: 80, ratio: 0.4 },
    baseRowMap,
    { maxRow: 80 },
    { width: 90 }
  );
  assert.deepEqual(byIdxAllowed, { mode: "row", row: 35, matched: true });

  // When entryId was present but message was deleted -> must NOT falsely match unrelated message at same idx
  const deletedMsg = resolveChatScrollAnchor(
    { atBottom: false, entryId: "deleted-id", num: 99, timestamp: 0, idx: 1, rowOffset: 0, fraction: 0, width: 90, topRow: 40, maxRow: 80, ratio: 0.5 },
    baseRowMap,
    { maxRow: 100 },
    { width: 90 }
  );
  assert.deepEqual(deletedMsg, { mode: "row", row: 50, matched: false });

  // Unmatched fallback when anchor.maxRow === 0 uses clamped anchor.topRow
  const zeroMaxFallback = resolveChatScrollAnchor(
    { atBottom: false, entryId: "missing", num: 0, timestamp: 0, idx: -1, rowOffset: 0, fraction: 0, width: 90, topRow: 15, maxRow: 0, ratio: 0 },
    [],
    { maxRow: 10 },
    { width: 90 }
  );
  assert.deepEqual(zeroMaxFallback, { mode: "row", row: 10, matched: false });
});

test("createChatScrollStore manages owner isolation, pane-local vs session-global, LRU eviction, forget APIs and broken/quota storage", () => {
  const storage = createMemoryStorage({
    [`${CHAT_SCROLL_STORAGE_PREFIX}corrupt`]: "{not valid json",
    [`${CHAT_SCROLL_STORAGE_PREFIX}alice`]: JSON.stringify({
      v: 1,
      entries: [
        ["s-bad", { atBottom: "nope" }],
        ["s-nan", { atBottom: false, topRow: "NaN", maxRow: 10 }],
        ["s-good", { atBottom: false, entryId: "m5", num: 5, timestamp: 500, idx: 4, rowOffset: 2, fraction: 0.2, msgHeight: 10, width: 80, height: 30, topRow: 42, maxRow: 100, ratio: 0.42, updatedAt: 1 }],
      ],
    }),
  });

  const store = createChatScrollStore({ storage, maxSessions: 3 });

  // Corrupt JSON does not throw
  store.setOwner("corrupt");
  assert.equal(store.get("pane-1", "anything"), null);

  // Loading owner validates entries and drops invalid ones
  store.setOwner("alice");
  assert.equal(store.get("pane-1", "s-bad"), null);
  assert.equal(store.get("pane-1", "s-nan"), null);
  assert.equal(store.get("pane-1", "s-good")?.entryId, "m5");

  // Pane-local overrides session-global; new pane sees session-global
  const a1 = { atBottom: false, entryId: "m1", num: 1, timestamp: 100, idx: 0, rowOffset: 0, fraction: 0, msgHeight: 10, width: 80, height: 30, topRow: 10, maxRow: 100, ratio: 0.1, updatedAt: 10 };
  const a2 = { ...a1, entryId: "m2", topRow: 20, ratio: 0.2, updatedAt: 20 };
  assert.equal(store.remember("pane-1", "s1", a1), true);
  assert.equal(store.remember("pane-2", "s1", a2), true);
  assert.equal(store.get("pane-1", "s1")?.entryId, "m1");
  assert.equal(store.get("pane-2", "s1")?.entryId, "m2");
  assert.equal(store.get("pane-3", "s1")?.entryId, "m2"); // falls back to session-global

  // forgetPane removes pane-local only, preserving session-global
  store.forgetPane("pane-1");
  assert.equal(store.get("pane-1", "s1")?.entryId, "m2");

  // LRU eviction with maxSessions = 3: currently [s-good, s1] -> add s2, refresh s-good, add s3 -> evicts s1
  store.remember("pane-2", "s2", { ...a1, entryId: "s2-m" });
  store.remember("pane-2", "s-good", { ...a1, entryId: "m5-refreshed" });
  store.remember("pane-2", "s3", { ...a1, entryId: "s3-m" });
  assert.equal(store.get("pane-new", "s1"), null, "oldest session evicted from global LRU");
  assert.equal(store.get("pane-new", "s-good")?.entryId, "m5-refreshed");
  assert.equal(store.get("pane-new", "s2")?.entryId, "s2-m");
  assert.equal(store.get("pane-new", "s3")?.entryId, "s3-m");

  // forgetChat removes from all panes, global and localStorage
  store.remember("pane-1", "s2", { ...a1, entryId: "s2-pane1" });
  assert.equal(store.forgetChat("s2"), true);
  assert.equal(store.get("pane-1", "s2"), null);
  assert.equal(store.get("pane-2", "s2"), null);

  // clearOwner clears in-memory without deleting localStorage
  store.clearOwner();
  assert.equal(store.get("pane-2", "s3"), null);
  assert.ok(storage.getItem(`${CHAT_SCROLL_STORAGE_PREFIX}alice`), "localStorage preserved across logout");

  // Re-login as alice restores persisted sessions (s-good and s3, not forgotten s2)
  store.setOwner("alice");
  assert.equal(store.get("pane-x", "s-good")?.entryId, "m5-refreshed");
  assert.equal(store.get("pane-x", "s3")?.entryId, "s3-m");
  assert.equal(store.get("pane-x", "s2"), null);

  // Switching to another owner isolates memory and storage keys
  store.setOwner("bob");
  assert.equal(store.get("pane-x", "s3"), null);
  store.remember("pane-1", "bob-s1", { atBottom: true, width: 80, height: 30, topRow: 50, maxRow: 50, updatedAt: 100 });
  assert.equal(store.get("pane-1", "bob-s1")?.atBottom, true);
  assert.ok(storage.getItem(`${CHAT_SCROLL_STORAGE_PREFIX}bob`));

  // persist: false defers write until flush()
  const deferredStorage = createMemoryStorage();
  const deferredStore = createChatScrollStore({ storage: deferredStorage });
  deferredStore.setOwner("u1");
  deferredStore.remember("p1", "s1", a1, { persist: false });
  assert.equal(deferredStorage._writes, 0);
  assert.equal(deferredStore.flush(), true);
  assert.equal(deferredStorage._writes, 1);

  // Debounced persistDelayMs + flush()
  const timers = new Map();
  let nextTimerId = 1;
  const debouncedStorage = createMemoryStorage();
  const debouncedStore = createChatScrollStore({
    storage: debouncedStorage,
    persistDelayMs: 250,
    setTimeoutFn: (fn) => {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeoutFn: (id) => {
      timers.delete(id);
    },
  });
  debouncedStore.setOwner("u2");
  debouncedStore.remember("p1", "s1", a1, { persist: true });
  assert.equal(debouncedStorage._writes, 0);
  assert.equal(timers.size, 1);
  assert.equal(debouncedStore.flush(), true);
  assert.equal(timers.size, 0);
  assert.equal(debouncedStorage._writes, 1);

  // Quota overflow never throws and retries after trimming oldest half
  const tightStorage = createMemoryStorage({}, { quotaChars: 550 });
  const tightStore = createChatScrollStore({ storage: tightStorage, maxSessions: 10 });
  tightStore.setOwner("u3");
  for (let i = 0; i < 6; i++) {
    assert.doesNotThrow(() => {
      tightStore.remember("p1", `sess-${i}`, { ...a1, entryId: `entry-${i}` });
    });
  }
  assert.ok(tightStorage.getItem(`${CHAT_SCROLL_STORAGE_PREFIX}u3`), "saved trimmed subset under quota");

  // Always-throwing storage + null storage never crash
  const brokenStorage = createMemoryStorage({}, { failAfterWrites: 0 });
  const brokenStore = createChatScrollStore({ storage: brokenStorage });
  brokenStore.setOwner("u4");
  assert.doesNotThrow(() => brokenStore.remember("p1", "s1", a1));
  assert.equal(brokenStore.get("p1", "s1")?.entryId, "m1");

  const memOnlyStore = createChatScrollStore({ storage: null });
  memOnlyStore.setOwner("u5");
  assert.equal(memOnlyStore.remember("p1", "s1", a1), true);
  assert.equal(memOnlyStore.get("p1", "s1")?.entryId, "m1");
});

test("createResizeAnchorTracker prevents cumulative rounding drift across 20-frame 90->50->90 drag and handles user scroll / cellHeight / atBottom", () => {
  const tracker = createResizeAnchorTracker({ now: () => 1000 });
  const viewH = 24;

  // Synthetic layout simulator where each message wraps inversely with width
  const messages = Array.from({ length: 12 }, (_, i) => ({
    idx: i,
    num: i + 1,
    entryId: `msg-${i + 1}`,
    timestamp: 1000 + i * 100,
    chars: 400 + (i % 3) * 180,
  }));

  function layoutAtWidth(width) {
    const bodyW = Math.max(20, Math.floor(width * 0.7));
    let y = 1;
    const rowMap = [];
    for (const m of messages) {
      const lines = Math.ceil(m.chars / bodyW);
      const height = lines + 4; // header + body + footer + gap
      rowMap.push({
        idx: m.idx,
        num: m.num,
        entryId: m.entryId,
        timestamp: m.timestamp,
        y,
        endY: y + height,
        height,
      });
      y += height;
    }
    const contentRows = Math.max(viewH, y);
    const maxRow = Math.max(0, contentRows - viewH);
    return { rowMap, contentRows, maxRow };
  }

  let curW = 90;
  let curLayout = layoutAtWidth(curW);
  // Start inside msg-6 (offset +4 rows from its header)
  const targetMsgInitial = curLayout.rowMap[5];
  const initialTopRow = targetMsgInitial.y + 4;
  let topRow = initialTopRow;

  const widths = [
    86, 82, 78, 74, 70, 66, 62, 58, 54, 50,
    54, 58, 62, 66, 70, 74, 78, 82, 86, 90,
  ];
  assert.equal(widths.length, 20);

  for (const nextW of widths) {
    const prevGeom = { width: curW, height: viewH, cellHeight: 14, contentRows: curLayout.contentRows };
    const prevMetrics = {
      topRow,
      maxRow: curLayout.maxRow,
      remainingRows: Math.max(0, curLayout.maxRow - topRow),
      cellHeight: 14,
    };

    const captured = tracker.captureForDraw("pane-main", {
      sessionKey: "s1",
      metrics: prevMetrics,
      rowMap: curLayout.rowMap,
      width: curW,
      height: viewH,
      cellHeight: 14,
      contentRows: curLayout.contentRows,
    });
    assert.equal(captured.entryId, "msg-6", `sticky anchor must stay on msg-6 at width=${nextW}`);
    assert.equal(captured.width, 90, "sticky anchor keeps original width=90 without re-capturing");

    const nextLayout = layoutAtWidth(nextW);
    const nextMetrics = {
      topRow: Math.min(topRow, nextLayout.maxRow),
      maxRow: nextLayout.maxRow,
      remainingRows: Math.max(0, nextLayout.maxRow - Math.min(topRow, nextLayout.maxRow)),
      cellHeight: 14,
    };

    const decision = tracker.resolveAfterDraw("pane-main", {
      sessionKey: "s1",
      prevGeometry: prevGeom,
      nextGeometry: { width: nextW, height: viewH, cellHeight: 14, contentRows: nextLayout.contentRows },
      rowMap: nextLayout.rowMap,
      nextMetrics,
    });
    assert.ok(decision, `expected scroll decision at width=${nextW}`);
    assert.equal(decision.mode, "row");
    assert.equal(decision.matched, true);
    // Simulate fractional cell rounding (+0.15 row) that happens in real DOM/canvas
    topRow = decision.row + (nextW === 90 ? 0 : 0.15);
    curW = nextW;
    curLayout = nextLayout;
  }

  // Returned to width=90 after 20 frames -> ZERO drift!
  assert.equal(topRow, initialTopRow);

  // Normal draw without geometry change (even if contentRows grows) -> returns null
  const noResize = tracker.resolveAfterDraw("pane-main", {
    sessionKey: "s1",
    prevGeometry: { width: 90, height: viewH, cellHeight: 14, contentRows: curLayout.contentRows },
    nextGeometry: { width: 90, height: viewH, cellHeight: 14, contentRows: curLayout.contentRows + 12 },
    rowMap: curLayout.rowMap,
    nextMetrics: { topRow, maxRow: curLayout.maxRow + 12, remainingRows: curLayout.maxRow + 12 - topRow },
  });
  assert.equal(noResize, null);

  // cellHeight change (font/zoom resize) with same width/height triggers resolution
  tracker.captureForDraw("pane-main", {
    sessionKey: "s1",
    metrics: { topRow, maxRow: curLayout.maxRow, remainingRows: curLayout.maxRow - topRow, cellHeight: 14 },
    rowMap: curLayout.rowMap,
    width: 90,
    height: viewH,
    cellHeight: 14,
    contentRows: curLayout.contentRows,
  });
  const zoomDecision = tracker.resolveAfterDraw("pane-main", {
    sessionKey: "s1",
    prevGeometry: { width: 90, height: viewH, cellHeight: 14, contentRows: curLayout.contentRows },
    nextGeometry: { width: 90, height: viewH, cellHeight: 16, contentRows: curLayout.contentRows },
    rowMap: curLayout.rowMap,
    nextMetrics: { topRow, maxRow: curLayout.maxRow, remainingRows: curLayout.maxRow - topRow, cellHeight: 16 },
  });
  assert.ok(zoomDecision);
  assert.equal(zoomDecision.mode, "row");
  assert.equal(zoomDecision.row, initialTopRow);

  // Manual scroll resets sticky anchor and captures new message
  tracker.markUserScrolled("pane-main");
  assert.equal(tracker.getState("pane-main"), null);
  const newTop = curLayout.rowMap[1].y;
  const fresh = tracker.captureForDraw("pane-main", {
    sessionKey: "s1",
    metrics: { topRow: newTop, maxRow: curLayout.maxRow, remainingRows: curLayout.maxRow - newTop, cellHeight: 16 },
    rowMap: curLayout.rowMap,
    width: 90,
    height: viewH,
    cellHeight: 16,
    contentRows: curLayout.contentRows,
  });
  assert.equal(fresh.entryId, "msg-2");

  // Bottom sticky stays pinned across resizes, then unpins when user scrolls up
  tracker.clear("pane-main");
  const bottomCapture = tracker.captureForDraw("pane-main", {
    sessionKey: "s2",
    metrics: { topRow: curLayout.maxRow, maxRow: curLayout.maxRow, remainingRows: 0, cellHeight: 14 },
    rowMap: curLayout.rowMap,
    width: 90,
    height: viewH,
    cellHeight: 14,
    contentRows: curLayout.contentRows,
  });
  assert.equal(bottomCapture.atBottom, true);

  const narrowLayout = layoutAtWidth(60);
  const bottomResize = tracker.resolveAfterDraw("pane-main", {
    sessionKey: "s2",
    prevGeometry: { width: 90, height: viewH, cellHeight: 14, contentRows: curLayout.contentRows },
    nextGeometry: { width: 60, height: viewH, cellHeight: 14, contentRows: narrowLayout.contentRows },
    rowMap: narrowLayout.rowMap,
    nextMetrics: { topRow: curLayout.maxRow, maxRow: narrowLayout.maxRow, remainingRows: narrowLayout.maxRow - curLayout.maxRow },
  });
  assert.equal(bottomResize.mode, "bottom");
  assert.equal(bottomResize.row, narrowLayout.maxRow);

  // User scrolls up from bottom without calling markUserScrolled -> next captureForDraw drops atBottom sticky
  const scrolledUpFromBottom = tracker.captureForDraw("pane-main", {
    sessionKey: "s2",
    metrics: { topRow: narrowLayout.rowMap[2].y, maxRow: narrowLayout.maxRow, remainingRows: narrowLayout.maxRow - narrowLayout.rowMap[2].y },
    rowMap: narrowLayout.rowMap,
    width: 60,
    height: viewH,
    cellHeight: 14,
    contentRows: narrowLayout.contentRows,
  });
  assert.equal(scrolledUpFromBottom.atBottom, false);
  assert.equal(scrolledUpFromBottom.entryId, "msg-3");
});

test("buildMessageItems populates valid y, endY and height in messageRowMap for normal, cached, wait and compaction blocks", () => {
  const sharedMessages = [
    { entryId: "u1", num: 1, role: "user", kind: "chat", text: "Привет, проверь прокрутку длинного сообщения ".repeat(4), timestamp: 1000 },
    { entryId: "c1", role: "system", kind: "compaction", text: "контекст сжат до сводки", timestamp: 1500 },
    { entryId: "a1", num: 2, role: "assistant", kind: "chat", text: "Готово! ".repeat(10), timestamp: 2000 },
    {
      entryId: "w1",
      role: "system",
      kind: "wait",
      timestamp: 2500,
      wait: {
        kind: "chat",
        targets: [{ title: "субагент", status: "running", done: false, ref: "amadeus://chat/abc" }],
      },
    },
  ];
  const perfCounters = { messageCacheHits: 0, messageCacheMisses: 0 };
  const state = {
    activeKey: "v3:codex:owner:scroll-rowmap",
    loadingHistory: false,
    loadingSessions: false,
    messages: sharedMessages,
    queuedTurns: [],
    streamingRunId: null,
    streamingText: "",
    streamingStatus: "",
    streamingSteps: [],
    activeTools: [],
    animFrame: 0,
    me: { owner: "owner", username: "testuser" },
    snapshotMode: false,
    messageBodyExpansion: new Map(),
  };
  const ctx = {
    state,
    perfCounters,
    draw: () => {},
    showNotice: () => {},
    getNative: () => null,
    activeSession: () => ({
      key: state.activeKey,
      source: "codex",
      capabilities: { fork: true, rewind: true },
      workspace: { mode: "none" },
    }),
    isSelfChatActive: () => false,
    getQueueForSession: () => [],
    forwardMessageToSelfChat: () => {},
    copyMessageRefLink: () => {},
    speechPlayer: { key: null, start: () => {} },
  };

  // Pass 1: cold render (cache miss for u1, a1; non-cached for c1, w1)
  buildMessageItems(ctx, 90, 30);
  const firstMap = state.messageRowMap.map((r) => ({ ...r }));
  assert.equal(firstMap.length, 4);
  for (let i = 0; i < firstMap.length; i++) {
    const entry = firstMap[i];
    assert.ok(Number.isFinite(entry.y), `entry ${i} y is finite`);
    assert.ok(Number.isFinite(entry.endY), `entry ${i} endY is finite`);
    assert.ok(entry.endY >= entry.y + 1, `entry ${i} endY (${entry.endY}) >= y + 1 (${entry.y + 1})`);
    assert.equal(entry.height, entry.endY - entry.y, `entry ${i} height === endY - y`);
    if (i > 0) {
      assert.equal(entry.y, firstMap[i - 1].endY, `entry ${i} starts right after previous endY`);
    }
  }

  // Pass 2: warm render (hits wholeMessageCache for u1 & a1) -> identical y/endY/height
  const hitsBefore = perfCounters.messageCacheHits;
  buildMessageItems(ctx, 90, 30);
  assert.ok(perfCounters.messageCacheHits >= hitsBefore + 2, "expected wholeMessageCache hits on second draw");
  const secondMap = state.messageRowMap;
  assert.equal(secondMap.length, firstMap.length);
  for (let i = 0; i < firstMap.length; i++) {
    assert.equal(secondMap[i].y, firstMap[i].y, `cached entry ${i} y matches`);
    assert.equal(secondMap[i].endY, firstMap[i].endY, `cached entry ${i} endY matches`);
    assert.equal(secondMap[i].height, firstMap[i].height, `cached entry ${i} height matches`);
  }

  // End-to-end anchor capture -> resize to 45 -> back to 90 recovers exact row
  const built90 = buildMessageItems(ctx, 90, 20);
  const max90 = Math.max(0, built90.contentRows - 20);
  const anchor = captureChatScrollAnchor(
    { topRow: state.messageRowMap[2].y, maxRow: Math.max(10, max90), remainingRows: Math.max(10, max90) - state.messageRowMap[2].y },
    state.messageRowMap,
    { width: 90, height: 20 }
  );
  assert.equal(anchor.entryId, "a1");
  assert.equal(anchor.rowOffset, 0);

  const built45 = buildMessageItems(ctx, 45, 20);
  const max45 = Math.max(0, built45.contentRows - 20);
  const resolved45 = resolveChatScrollAnchor(anchor, state.messageRowMap, { maxRow: Math.max(20, max45) }, { width: 45 });
  assert.equal(resolved45.mode, "row");
  assert.equal(resolved45.matched, true);
  assert.equal(resolved45.row, state.messageRowMap[2].y, "header anchor stays pinned to a1 header after narrowing");
});
