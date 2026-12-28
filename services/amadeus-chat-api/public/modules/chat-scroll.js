// Chat scroll position persistence (per-pane + per-session LRU in localStorage)
// and header-anchored resize preservation with sticky anti-drift tracking.
// Pure ES module with zero DOM assumptions so it is 100% unit-testable outside the browser.

export const CHAT_SCROLL_STORAGE_PREFIX = 'amadeus.chatScroll.';
export const CHAT_SCROLL_MAX_SESSIONS = 150;
export const CHAT_SCROLL_BOTTOM_EPS = 0.75;

const STORAGE_VERSION = 1;
const RESIZE_DRIFT_TOLERANCE_ROWS = 1.0;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function toNonNegFinite(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function getDefaultStorage() {
  try {
    return globalThis?.localStorage ?? null;
  } catch {
    return null;
  }
}

function normalizeMetrics(metrics, cellHeightHint = 0) {
  if (!metrics || typeof metrics !== 'object') return null;

  const ch = toNonNegFinite(cellHeightHint || metrics.cellHeight, 0);
  const hasTopRow = metrics.topRow !== undefined && metrics.topRow !== null;
  const hasMaxRow = metrics.maxRow !== undefined && metrics.maxRow !== null;

  let rawTopRow;
  let rawMaxRow;
  if (hasTopRow || hasMaxRow) {
    rawTopRow = Number(metrics.topRow);
    rawMaxRow = Number(metrics.maxRow);
  } else if (ch > 0 && metrics.topPx !== undefined && metrics.maxPx !== undefined) {
    rawTopRow = Number(metrics.topPx) / ch;
    rawMaxRow = Number(metrics.maxPx) / ch;
  } else {
    return null;
  }

  if (!Number.isFinite(rawTopRow) || !Number.isFinite(rawMaxRow)) return null;

  const topRow = Math.max(0, rawTopRow);
  const maxRow = Math.max(0, rawMaxRow);

  let rawRem;
  if (metrics.remainingRows !== undefined && metrics.remainingRows !== null) {
    rawRem = Number(metrics.remainingRows);
  } else {
    rawRem = maxRow - topRow;
  }
  if (!Number.isFinite(rawRem)) return null;

  return {
    topRow,
    maxRow,
    remainingRows: Math.max(0, rawRem),
    cellHeight: ch,
  };
}

function getEntryBounds(entry) {
  const rawY = Number(entry?.y);
  const y = Number.isFinite(rawY) ? rawY : 0;
  let rawEndY;
  if (entry?.endY !== undefined && entry?.endY !== null) {
    rawEndY = Number(entry.endY);
  } else if (entry?.height !== undefined && entry?.height !== null) {
    rawEndY = y + Number(entry.height);
  } else {
    rawEndY = y + 1;
  }
  const endY = Number.isFinite(rawEndY) ? Math.max(y + 1, rawEndY) : y + 1;
  return { y, endY, height: endY - y };
}

function sanitizeAnchor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.atBottom !== 'boolean') return null;

  const width = toNonNegFinite(raw.width, 0);
  const height = toNonNegFinite(raw.height, 0);
  const updatedAt = toNonNegFinite(raw.updatedAt, 0);

  if (raw.atBottom) {
    const topRow = toNonNegFinite(raw.topRow, 0);
    const maxRow = toNonNegFinite(raw.maxRow, 0);
    return {
      atBottom: true,
      width,
      height,
      topRow,
      maxRow,
      updatedAt,
    };
  }

  const rawTopRow = Number(raw.topRow);
  const rawMaxRow = Number(raw.maxRow);
  if (!Number.isFinite(rawTopRow) || !Number.isFinite(rawMaxRow)) return null;

  const topRow = Math.max(0, rawTopRow);
  const maxRow = Math.max(0, rawMaxRow);
  const rawRowOffset = Number(raw.rowOffset);
  const rowOffset = Number.isFinite(rawRowOffset) ? rawRowOffset : 0;
  const rawFraction = Number(raw.fraction);
  const fraction = Number.isFinite(rawFraction) ? clamp(rawFraction, 0, 1) : 0;
  const msgHeight = toNonNegFinite(raw.msgHeight, 0);
  const rawRatio = Number(raw.ratio);
  const ratio = Number.isFinite(rawRatio)
    ? clamp(rawRatio, 0, 1)
    : maxRow > 0
      ? clamp(topRow / maxRow, 0, 1)
      : 0;
  const rawTs = Number(raw.timestamp);
  const timestamp = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : 0;

  return {
    atBottom: false,
    entryId: typeof raw.entryId === 'string' ? raw.entryId : String(raw.entryId || ''),
    num: Number.isInteger(raw.num) && raw.num > 0 ? raw.num : 0,
    timestamp,
    idx: Number.isInteger(raw.idx) && raw.idx >= 0 ? raw.idx : -1,
    rowOffset,
    fraction,
    msgHeight,
    width,
    height,
    topRow,
    maxRow,
    ratio,
    updatedAt,
  };
}

/**
 * Capture a scroll anchor relative to the top-edge message header (or bottom sentinel).
 */
export function captureChatScrollAnchor(
  metrics,
  rowMap,
  { width = 0, height = 0, cellHeight = 0, now = Date.now } = {}
) {
  const norm = normalizeMetrics(metrics, cellHeight);
  if (!norm) return null;

  const { topRow, maxRow, remainingRows } = norm;
  const normWidth = toNonNegFinite(width, 0);
  const normHeight = toNonNegFinite(height, 0);
  const updatedAt = toNonNegFinite(typeof now === 'function' ? now() : Date.now(), 0);

  if (maxRow <= 0.5 || remainingRows <= CHAT_SCROLL_BOTTOM_EPS) {
    return {
      atBottom: true,
      width: normWidth,
      height: normHeight,
      topRow,
      maxRow,
      updatedAt,
    };
  }

  const ratio = maxRow > 0 ? clamp(topRow / maxRow, 0, 1) : 0;
  const validEntries = Array.isArray(rowMap)
    ? rowMap.filter((e) => e && typeof e === 'object')
    : [];

  if (!validEntries.length) {
    return {
      atBottom: false,
      entryId: '',
      num: 0,
      timestamp: 0,
      idx: -1,
      rowOffset: 0,
      fraction: 0,
      msgHeight: 0,
      width: normWidth,
      height: normHeight,
      topRow,
      maxRow,
      ratio,
      updatedAt,
    };
  }

  let entry = validEntries[validEntries.length - 1];
  for (let i = 0; i < validEntries.length; i++) {
    const candidate = validEntries[i];
    const { endY } = getEntryBounds(candidate);
    if (endY > topRow) {
      entry = candidate;
      break;
    }
  }

  const { y: msgY, height: msgHeight } = getEntryBounds(entry);
  const rowOffset = topRow - msgY;
  const fraction = rowOffset <= 0 ? 0 : clamp(rowOffset / msgHeight, 0, 1);
  const rawTs = Number(entry.timestamp);
  const timestamp = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : 0;

  return {
    atBottom: false,
    entryId: String(entry.entryId || ''),
    num: Number.isInteger(entry.num) && entry.num > 0 ? entry.num : 0,
    timestamp,
    idx: Number.isInteger(entry.idx) && entry.idx >= 0 ? entry.idx : -1,
    rowOffset,
    fraction,
    msgHeight,
    width: normWidth,
    height: normHeight,
    topRow,
    maxRow,
    ratio,
    updatedAt,
  };
}

function findMatchingRowEntry(anchor, validEntries) {
  if (!validEntries.length) return null;

  const entryId = typeof anchor.entryId === 'string' ? anchor.entryId : '';
  if (entryId) {
    const byId = validEntries.find((e) => String(e.entryId || '') === entryId);
    if (byId) return byId;
  }

  const num = Number.isInteger(anchor.num) && anchor.num > 0 ? anchor.num : 0;
  if (num > 0) {
    const byNum = validEntries.find((e) => Number.isInteger(e.num) && e.num === num);
    if (byNum) return byNum;
  }

  const ts = Number.isFinite(Number(anchor.timestamp)) && Number(anchor.timestamp) > 0
    ? Number(anchor.timestamp)
    : 0;
  if (ts > 0) {
    const tsMatches = [];
    for (let i = 0; i < validEntries.length; i++) {
      if (Number(validEntries[i].timestamp) === ts) {
        tsMatches.push({ entry: validEntries[i], pos: i });
      }
    }
    if (tsMatches.length === 1) return tsMatches[0].entry;
    if (tsMatches.length > 1) {
      const targetIdx = Number.isInteger(anchor.idx) && anchor.idx >= 0 ? anchor.idx : -1;
      if (targetIdx < 0) return tsMatches[0].entry;
      let best = tsMatches[0];
      let bestDist = Math.abs((Number.isInteger(best.entry.idx) ? best.entry.idx : best.pos) - targetIdx);
      for (let i = 1; i < tsMatches.length; i++) {
        const cur = tsMatches[i];
        const dist = Math.abs((Number.isInteger(cur.entry.idx) ? cur.entry.idx : cur.pos) - targetIdx);
        if (dist < bestDist) {
          best = cur;
          bestDist = dist;
        }
      }
      return best.entry;
    }
  }

  if (!entryId && num <= 0 && Number.isInteger(anchor.idx) && anchor.idx >= 0) {
    const byIdx = validEntries.find((e) => Number.isInteger(e.idx) && e.idx === anchor.idx);
    if (byIdx) return byIdx;
  }

  return null;
}

/**
 * Resolve a previously captured scroll anchor against a new layout (rowMap + metrics).
 */
export function resolveChatScrollAnchor(anchor, rowMap, newMetrics, { width = 0 } = {}) {
  const newMaxRow = toNonNegFinite(newMetrics?.maxRow, 0);
  if (!anchor || typeof anchor !== 'object') {
    return { mode: 'bottom', row: newMaxRow };
  }
  if (anchor.atBottom) {
    return { mode: 'bottom', row: newMaxRow };
  }

  const validEntries = Array.isArray(rowMap)
    ? rowMap.filter((e) => e && typeof e === 'object')
    : [];
  const match = findMatchingRowEntry(anchor, validEntries);

  if (match) {
    const { y: matchY, height: matchHeight } = getEntryBounds(match);
    const normWidth = toNonNegFinite(width, 0);
    const anchorWidth = toNonNegFinite(anchor.width, 0);
    const anchorRowOffset = Number.isFinite(Number(anchor.rowOffset)) ? Number(anchor.rowOffset) : 0;
    const anchorFraction = Number.isFinite(Number(anchor.fraction))
      ? clamp(Number(anchor.fraction), 0, 1)
      : 0;

    let rawRow;
    if ((normWidth > 0 && anchorWidth > 0 && normWidth === anchorWidth) || anchorRowOffset <= 0) {
      rawRow = matchY + anchorRowOffset;
    } else {
      rawRow = matchY + anchorFraction * matchHeight;
    }

    const row = clamp(Math.round(rawRow), 0, newMaxRow);
    return { mode: 'row', row, matched: true };
  }

  const anchorMaxRow = toNonNegFinite(anchor.maxRow, 0);
  const anchorTopRow = toNonNegFinite(anchor.topRow, 0);
  const anchorRatio = Number.isFinite(Number(anchor.ratio))
    ? clamp(Number(anchor.ratio), 0, 1)
    : anchorMaxRow > 0
      ? clamp(anchorTopRow / anchorMaxRow, 0, 1)
      : 0;

  const rawRow = anchorMaxRow > 0 && newMaxRow > 0 ? anchorRatio * newMaxRow : anchorTopRow;
  const row = clamp(Math.round(rawRow), 0, newMaxRow);
  return { mode: 'row', row, matched: false };
}

/**
 * Manages scroll anchors per (owner, paneId, sessionKey) with LRU persistence in localStorage.
 */
export function createChatScrollStore({
  storage = getDefaultStorage(),
  maxSessions = CHAT_SCROLL_MAX_SESSIONS,
  persistDelayMs = 0,
  setTimeoutFn = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeoutFn = (id) => globalThis.clearTimeout(id),
} = {}) {
  const limit = Number.isFinite(Number(maxSessions)) && Number(maxSessions) >= 1
    ? Math.floor(Number(maxSessions))
    : CHAT_SCROLL_MAX_SESSIONS;
  const delayMs = toNonNegFinite(persistDelayMs, 0);

  let currentOwner = '';
  const sessionMap = new Map(); // sessionKey -> sanitized anchor (LRU: oldest first, newest last)
  const paneMaps = new Map(); // paneId -> Map<sessionKey, sanitized anchor>
  let dirty = false;
  let flushTimer = null;

  function storageKeyFor(owner) {
    return `${CHAT_SCROLL_STORAGE_PREFIX}${owner}`;
  }

  function cancelTimer() {
    if (flushTimer !== null) {
      try {
        clearTimeoutFn(flushTimer);
      } catch {}
      flushTimer = null;
    }
  }

  function trimMapToLimit(map, cap) {
    while (map.size > cap) {
      const oldestKey = map.keys().next().value;
      map.delete(oldestKey);
    }
  }

  function writeToStorage() {
    cancelTimer();
    if (!currentOwner || !storage || typeof storage.setItem !== 'function') {
      dirty = false;
      return false;
    }

    const key = storageKeyFor(currentOwner);
    const buildPayload = () => JSON.stringify({
      v: STORAGE_VERSION,
      entries: [...sessionMap.entries()],
    });

    try {
      storage.setItem(key, buildPayload());
      dirty = false;
      return true;
    } catch {
      // Handle storage quota overflow by evicting the oldest half and retrying once.
      if (sessionMap.size > 1) {
        const dropCount = Math.ceil(sessionMap.size / 2);
        for (let i = 0; i < dropCount; i++) {
          const oldestKey = sessionMap.keys().next().value;
          sessionMap.delete(oldestKey);
        }
        try {
          storage.setItem(key, buildPayload());
          dirty = false;
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  }

  function schedulePersist() {
    dirty = true;
    if (!currentOwner || !storage || typeof storage.setItem !== 'function') return;
    if (delayMs <= 0) {
      writeToStorage();
      return;
    }
    if (flushTimer !== null) return;
    try {
      flushTimer = setTimeoutFn(() => {
        flushTimer = null;
        if (dirty) writeToStorage();
      }, delayMs);
    } catch {
      flushTimer = null;
      writeToStorage();
    }
  }

  function loadFromStorage(owner) {
    if (!owner || !storage || typeof storage.getItem !== 'function') return;
    let raw = null;
    try {
      raw = storage.getItem(storageKeyFor(owner));
    } catch {
      return;
    }
    if (!raw || typeof raw !== 'string') return;

    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;

    let pairs = [];
    if (Array.isArray(parsed.entries)) {
      pairs = parsed.entries;
    } else if (parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)) {
      pairs = Object.entries(parsed.sessions);
    }

    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i];
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const key = typeof pair[0] === 'string' ? pair[0].trim() : '';
      if (!key) continue;
      const clean = sanitizeAnchor(pair[1]);
      if (!clean) continue;
      sessionMap.delete(key);
      sessionMap.set(key, clean);
    }
    trimMapToLimit(sessionMap, limit);
  }

  function clearOwner() {
    cancelTimer();
    currentOwner = '';
    sessionMap.clear();
    paneMaps.clear();
    dirty = false;
  }

  function setOwner(owner) {
    cancelTimer();
    const normOwner = typeof owner === 'string' ? owner.trim() : String(owner ?? '').trim();
    currentOwner = normOwner;
    sessionMap.clear();
    paneMaps.clear();
    dirty = false;
    if (normOwner) {
      loadFromStorage(normOwner);
    }
  }

  function remember(paneId, sessionKey, anchor, { persist = true } = {}) {
    const key = typeof sessionKey === 'string' ? sessionKey.trim() : String(sessionKey ?? '').trim();
    if (!key) return false;
    const clean = sanitizeAnchor(anchor);
    if (!clean) return false;

    const pid = typeof paneId === 'string' ? paneId.trim() : String(paneId ?? '').trim();
    if (pid) {
      let pMap = paneMaps.get(pid);
      if (!pMap) {
        pMap = new Map();
        paneMaps.set(pid, pMap);
      }
      pMap.delete(key);
      pMap.set(key, { ...clean });
      trimMapToLimit(pMap, limit);
    }

    sessionMap.delete(key);
    sessionMap.set(key, { ...clean });
    trimMapToLimit(sessionMap, limit);

    if (persist) {
      schedulePersist();
    } else {
      dirty = true;
    }
    return true;
  }

  function get(paneId, sessionKey) {
    const key = typeof sessionKey === 'string' ? sessionKey.trim() : String(sessionKey ?? '').trim();
    if (!key) return null;

    const pid = typeof paneId === 'string' ? paneId.trim() : String(paneId ?? '').trim();
    if (pid) {
      const paneHit = paneMaps.get(pid)?.get(key);
      if (paneHit) return { ...paneHit };
    }

    const sessionHit = sessionMap.get(key);
    return sessionHit ? { ...sessionHit } : null;
  }

  function forgetChat(sessionKey) {
    const key = typeof sessionKey === 'string' ? sessionKey.trim() : String(sessionKey ?? '').trim();
    if (!key) return false;

    let removed = sessionMap.delete(key);
    for (const [pid, pMap] of paneMaps.entries()) {
      if (pMap.delete(key)) {
        removed = true;
        if (pMap.size === 0) paneMaps.delete(pid);
      }
    }

    if (removed) {
      writeToStorage();
    }
    return removed;
  }

  function forgetPane(paneId) {
    const pid = typeof paneId === 'string' ? paneId.trim() : String(paneId ?? '').trim();
    if (!pid) return false;
    return paneMaps.delete(pid);
  }

  function flush() {
    if (!dirty && flushTimer === null) return false;
    return writeToStorage();
  }

  function getOwner() {
    return currentOwner;
  }

  return {
    setOwner,
    clearOwner,
    getOwner,
    remember,
    get,
    forgetChat,
    forgetPane,
    flush,
  };
}

function dimensionChanged(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isFinite(na) || !Number.isFinite(nb)) return false;
  if (na <= 0 || nb <= 0) return false;
  return Math.abs(na - nb) > 1e-6;
}

function stayedAtAppliedPosition(stickyState, normMetrics) {
  if (!stickyState?.anchor || !normMetrics) return false;
  if (stickyState.anchor.atBottom) {
    return normMetrics.remainingRows <= CHAT_SCROLL_BOTTOM_EPS || normMetrics.maxRow <= 0.5;
  }
  return (
    Number.isFinite(stickyState.lastAppliedRow) &&
    Math.abs(normMetrics.topRow - stickyState.lastAppliedRow) <= RESIZE_DRIFT_TOLERANCE_ROWS
  );
}

/**
 * Sticky resize anchor tracker preventing cumulative rounding drift across
 * multi-frame window or split-pane drags.
 */
export function createResizeAnchorTracker({ now = Date.now } = {}) {
  const panes = new Map();

  function normPaneId(paneId) {
    return typeof paneId === 'string' ? paneId.trim() : String(paneId ?? '').trim();
  }

  function captureForDraw(
    paneId,
    { sessionKey = '', metrics = null, rowMap = null, width = 0, height = 0, cellHeight = 0, contentRows = 0 } = {}
  ) {
    const pid = normPaneId(paneId);
    const key = typeof sessionKey === 'string' ? sessionKey.trim() : String(sessionKey ?? '').trim();
    if (!pid || !key) return null;

    const norm = normalizeMetrics(metrics, cellHeight);
    if (!norm) return null;

    const normW = toNonNegFinite(width, 0);
    const normH = toNonNegFinite(height, 0);
    const normCh = toNonNegFinite(cellHeight || norm.cellHeight, 0);
    const normContentRows = toNonNegFinite(contentRows, 0);

    const existing = panes.get(pid);
    if (
      existing &&
      existing.stickyActive &&
      existing.sessionKey === key &&
      stayedAtAppliedPosition(existing, norm)
    ) {
      if (normW > 0) existing.lastWidth = normW;
      if (normH > 0) existing.lastHeight = normH;
      if (normCh > 0) existing.lastCellHeight = normCh;
      if (normContentRows > 0) existing.lastContentRows = normContentRows;
      return { ...existing.anchor };
    }

    const freshAnchor = captureChatScrollAnchor(metrics, rowMap, {
      width: normW,
      height: normH,
      cellHeight: normCh,
      now,
    });
    if (!freshAnchor) {
      panes.delete(pid);
      return null;
    }

    panes.set(pid, {
      sessionKey: key,
      anchor: freshAnchor,
      lastAppliedRow: norm.topRow,
      lastWidth: normW,
      lastHeight: normH,
      lastCellHeight: normCh,
      lastContentRows: normContentRows,
      stickyActive: false,
    });

    return { ...freshAnchor };
  }

  function markUserScrolled(paneId) {
    const pid = normPaneId(paneId);
    if (!pid) return;
    panes.delete(pid);
  }

  function resolveAfterDraw(
    paneId,
    { sessionKey = '', prevGeometry = null, nextGeometry = null, rowMap = null, nextMetrics = null } = {}
  ) {
    const pid = normPaneId(paneId);
    const key = typeof sessionKey === 'string' ? sessionKey.trim() : String(sessionKey ?? '').trim();
    if (!pid || !key) return null;

    const st = panes.get(pid);
    if (!st) return null;
    if (st.sessionKey !== key) {
      panes.delete(pid);
      return null;
    }

    const prev = prevGeometry && typeof prevGeometry === 'object'
      ? prevGeometry
      : {
          width: st.lastWidth,
          height: st.lastHeight,
          cellHeight: st.lastCellHeight,
          contentRows: st.lastContentRows,
        };
    const next = nextGeometry && typeof nextGeometry === 'object' ? nextGeometry : {};

    const widthChanged = dimensionChanged(prev.width, next.width);
    const heightChanged = dimensionChanged(prev.height, next.height);
    const cellHeightChanged = dimensionChanged(prev.cellHeight, next.cellHeight);
    const geometryChanged = widthChanged || heightChanged || cellHeightChanged;

    const nextW = toNonNegFinite(next.width, 0);
    const nextH = toNonNegFinite(next.height, 0);
    const nextCh = toNonNegFinite(next.cellHeight, 0);
    const nextContentRows = toNonNegFinite(next.contentRows, 0);

    if (!geometryChanged) {
      const normNext = normalizeMetrics(nextMetrics, nextCh || st.lastCellHeight);
      if (st.stickyActive && normNext && !stayedAtAppliedPosition(st, normNext)) {
        panes.delete(pid);
      } else {
        if (nextW > 0) st.lastWidth = nextW;
        if (nextH > 0) st.lastHeight = nextH;
        if (nextCh > 0) st.lastCellHeight = nextCh;
        if (nextContentRows > 0) st.lastContentRows = nextContentRows;
      }
      return null;
    }

    const resolved = resolveChatScrollAnchor(st.anchor, rowMap, nextMetrics, {
      width: nextW,
    });

    st.stickyActive = true;
    st.lastAppliedRow = resolved.row;
    if (nextW > 0) st.lastWidth = nextW;
    if (nextH > 0) st.lastHeight = nextH;
    if (nextCh > 0) st.lastCellHeight = nextCh;
    if (nextContentRows > 0) st.lastContentRows = nextContentRows;

    return {
      mode: resolved.mode,
      row: resolved.row,
      ...(resolved.mode === 'row' ? { matched: Boolean(resolved.matched) } : {}),
      anchor: { ...st.anchor },
    };
  }

  function clear(paneId) {
    if (paneId === undefined) {
      panes.clear();
      return;
    }
    const pid = normPaneId(paneId);
    if (pid) panes.delete(pid);
  }

  function getState(paneId) {
    const pid = normPaneId(paneId);
    const st = pid ? panes.get(pid) : null;
    if (!st) return null;
    return {
      sessionKey: st.sessionKey,
      anchor: { ...st.anchor },
      lastAppliedRow: st.lastAppliedRow,
      lastWidth: st.lastWidth,
      lastHeight: st.lastHeight,
      lastCellHeight: st.lastCellHeight,
      lastContentRows: st.lastContentRows,
    };
  }

  return {
    captureForDraw,
    markUserScrolled,
    resolveAfterDraw,
    clear,
    getState,
  };
}
