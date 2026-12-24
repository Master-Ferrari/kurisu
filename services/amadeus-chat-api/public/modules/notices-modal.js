import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { connectionTokens } from './workspace.js';

export const NOTICES_STORAGE_KEY = 'amadeus.notices.v1';
export const MAX_NOTICES = 200;

function normalizeNoticeText(raw) {
  return String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

export function loadNoticeHistory(storage = globalThis?.localStorage) {
  if (!storage || typeof storage.getItem !== 'function') return [];
  try {
    const raw = storage.getItem(NOTICES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out = [];
    const usedIds = new Set();
    let fallbackId = parsed.length;
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const text = normalizeNoticeText(item.text);
      if (!text) continue;
      const ts = Number(item.ts);
      let id = Number(item.id);
      if (!Number.isInteger(id) || id <= 0 || usedIds.has(id)) {
        while (usedIds.has(fallbackId) || fallbackId <= 0) fallbackId++;
        id = fallbackId++;
      }
      usedIds.add(id);
      out.push({
        id,
        text,
        ts: Number.isFinite(ts) && ts > 0 ? ts : 0,
        unread: Boolean(item.unread),
      });
      if (out.length >= MAX_NOTICES) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function saveNoticeHistory(list, storage = globalThis?.localStorage) {
  if (!storage || typeof storage.setItem !== 'function') return false;
  try {
    const safe = Array.isArray(list) ? list.slice(0, MAX_NOTICES) : [];
    storage.setItem(NOTICES_STORAGE_KEY, JSON.stringify(safe));
    return true;
  } catch {
    return false;
  }
}

export function recordNotice(list, msg, { now = Date.now(), max = MAX_NOTICES, markRead = false } = {}) {
  const prev = Array.isArray(list) ? list : [];
  const text = normalizeNoticeText(msg);
  if (!text) return { list: prev, entry: null };
  let maxId = 0;
  for (const item of prev) {
    const id = Number(item?.id || 0);
    if (id > maxId) maxId = id;
  }
  const entry = {
    id: maxId + 1,
    text,
    ts: Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now(),
    unread: !markRead,
  };
  const limit = Math.max(1, Number(max) || MAX_NOTICES);
  return { list: [entry, ...prev].slice(0, limit), entry };
}

export function countUnreadNotices(list) {
  if (!Array.isArray(list)) return 0;
  let count = 0;
  for (const item of list) {
    if (item && item.unread) count++;
  }
  return count;
}

export function markAllNoticesRead(list) {
  const prev = Array.isArray(list) ? list : [];
  const unreadIds = new Set();
  let changed = false;
  const next = prev.map((item) => {
    if (item && item.unread) {
      changed = true;
      if (item.id != null) unreadIds.add(item.id);
      return { ...item, unread: false };
    }
    return item;
  });
  return { list: changed ? next : prev, changed, unreadIds };
}

export function formatNoticeTime(ts, now = Date.now()) {
  const value = Number(ts || 0);
  if (!Number.isFinite(value) || value <= 0) return '--:--';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '--:--';
  const ref = new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now());
  const pad2 = (n) => String(n).padStart(2, '0');
  const sameDay =
    d.getFullYear() === ref.getFullYear() &&
    d.getMonth() === ref.getMonth() &&
    d.getDate() === ref.getDate();
  if (sameDay) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function buildFooterStatusItems({
  statusY,
  maxStatusW,
  pendingPairingHidden = false,
  notice = '',
  connected = false,
  devices = [],
  unreadCount = 0,
  onOpenPairing = () => {},
  onOpenNotices = () => {},
} = {}) {
  const items = [];
  const availW = Math.max(0, Number(maxStatusW || 0));
  if (pendingPairingHidden) {
    const pairTxt = '[подключение пк]';
    items.push({
      id: 'st-pair-open',
      type: 'button',
      x: 1,
      y: statusY,
      text: pairTxt,
      onActivate: onOpenPairing,
    });
    return { items, width: textWidth(pairTxt) };
  }

  const cleanNotice = String(notice || '').replace(/\s+/g, ' ').trim();
  if (cleanNotice && availW >= 2) {
    const msg = '✦ ' + cleanNotice;
    const width = Math.min(availW, textWidth(msg));
    items.push({
      id: 'st-status',
      type: 'button',
      x: 1,
      y: statusY,
      width,
      text: msg,
      color: PALETTE.amber,
      hoverColor: PALETTE.light,
      marquee: true,
      label: `уведомления: ${cleanNotice}`,
      onActivate: onOpenNotices,
    });
    return { items, width };
  }

  const unread = Math.max(0, Number(unreadCount || 0));
  const badgeText = unread > 99 ? '✦99+' : unread > 0 ? `✦${unread}` : '';
  const badgeW = badgeText ? textWidth(badgeText) : 0;
  const reserveForBadge = badgeW > 0 && availW >= 7 + 1 + badgeW ? badgeW + 1 : 0;
  const connTokens = connectionTokens(connected, devices, Math.max(0, availW - reserveForBadge));

  const renderTokens = connTokens.map((t) => ({
    text: t.text,
    color: t.online ? PALETTE.green : PALETTE.muted,
    hoverColor: PALETTE.amber,
  }));

  let usedW = 0;
  for (let i = 0; i < renderTokens.length; i++) {
    if (i > 0) usedW += 1;
    usedW += textWidth(renderTokens[i].text);
  }

  if (badgeW > 0) {
    const gap = renderTokens.length ? 1 : 0;
    if (usedW + gap + badgeW <= availW) {
      renderTokens.push({
        text: badgeText,
        color: PALETTE.amber,
        hoverColor: PALETTE.light,
        isBadge: true,
      });
    } else if (!renderTokens.length && availW >= 1) {
      renderTokens.push({
        text: '✦',
        color: PALETTE.amber,
        hoverColor: PALETTE.light,
        isBadge: true,
      });
    }
  }

  const label = unread > 0 ? `уведомления (${unread})` : 'уведомления';
  let statusDisplayW = 0;
  renderTokens.forEach((tok, idx) => {
    const tw = textWidth(tok.text);
    const isLast = idx === renderTokens.length - 1;
    const x = 1 + statusDisplayW;
    items.push({
      id: tok.isBadge ? 'st-notices-badge' : `st-link-${statusDisplayW}`,
      type: 'button',
      x,
      y: statusY,
      width: isLast ? tw : tw + 1,
      fullHitWidth: true,
      marquee: false,
      buttonGroup: 'st-notices',
      text: tok.text,
      color: tok.color,
      hoverColor: tok.hoverColor,
      label,
      onActivate: onOpenNotices,
    });
    statusDisplayW += tw + (isLast ? 0 : 1);
  });

  return { items, width: statusDisplayW };
}

export function buildNoticesModal(ctx, m, modalCloseBtn) {
  const { state, draw, clearNotices, copyTextToClipboard } = ctx;
  if (!m || m.kind !== 'notices') return null;

  const list = Array.isArray(state.notices) ? state.notices : [];
  const freshIds = m.freshIds instanceof Set ? m.freshIds : new Set();

  const w = Math.max(28, Math.min(state.cols - 4, 84));
  const h = Math.max(12, Math.min(state.rows - 4, 30));
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.max(1, Math.floor((state.rows - h) / 2));

  const dismiss = () => {
    if (m.feedbackTimer) {
      clearTimeout(m.feedbackTimer);
      m.feedbackTimer = null;
    }
    state.modal = null;
    draw();
  };

  const setFeedback = (msg) => {
    if (m.feedbackTimer) clearTimeout(m.feedbackTimer);
    m.feedback = msg;
    draw();
    m.feedbackTimer = setTimeout(() => {
      m.feedbackTimer = null;
      if (state.modal === m) {
        m.feedback = '';
        draw();
      }
    }, 1800);
  };

  const copyNotice = async (text) => {
    const val = String(text || '').trim();
    if (!val) return;
    let ok = false;
    if (typeof copyTextToClipboard === 'function') {
      ok = Boolean(await copyTextToClipboard(val));
    } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      ok = await navigator.clipboard.writeText(val).then(() => true, () => false);
    }
    setFeedback(ok ? 'скопировано' : 'не удалось скопировать');
  };

  const items = [
    {
      id: 'nt-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: fitText('уведомления', Math.max(8, w - 10), true),
      color: PALETTE.muted,
      dividers: [2],
    },
    modalCloseBtn('nt-close', w, dismiss),
  ];

  // Row 1: summary / inline feedback on the left, [очистить] on the right.
  let rightLimit = w - 2;
  if (list.length > 0) {
    const clearTxt = '[очистить]';
    const clearW = textWidth(clearTxt);
    const clearX = Math.max(3, w - clearW - 2);
    rightLimit = clearX - 2;
    items.push({
      id: 'nt-clear',
      type: 'button',
      x: clearX,
      y: 1,
      text: clearTxt,
      intent: 'danger',
      label: 'очистить уведомления',
      onActivate: () => {
        if (m.feedbackTimer) {
          clearTimeout(m.feedbackTimer);
          m.feedbackTimer = null;
        }
        m.feedback = '';
        m.freshIds = new Set();
        clearNotices?.();
      },
    });
  }

  const leftAvail = Math.max(0, rightLimit - 3);
  if (leftAvail >= 4) {
    if (m.feedback) {
      items.push({
        id: 'nt-feedback',
        type: 'text',
        x: 3,
        y: 1,
        width: leftAvail,
        text: fitText('✦ ' + m.feedback, leftAvail, true),
        color: PALETTE.amber,
      });
    } else if (list.length === 0) {
      items.push({
        id: 'nt-summary',
        type: 'text',
        x: 3,
        y: 1,
        width: leftAvail,
        text: fitText('пока пусто', leftAvail, true),
        color: PALETTE.dim,
      });
    } else {
      const countTxt = `всего: ${list.length}`;
      const hintTxt = ' · клик копирует';
      if (textWidth(countTxt) + textWidth(hintTxt) <= leftAvail) {
        items.push({
          id: 'nt-summary',
          type: 'rich',
          x: 3,
          y: 1,
          width: leftAvail,
          runs: [
            { text: countTxt, color: PALETTE.muted },
            { text: hintTxt, color: PALETTE.dim },
          ],
        });
      } else {
        items.push({
          id: 'nt-summary',
          type: 'text',
          x: 3,
          y: 1,
          width: leftAvail,
          text: fitText(countTxt, leftAvail, true),
          color: PALETTE.muted,
        });
      }
    }
  }

  const scrollY = 3;
  const scrollW = Math.max(10, w - 2);
  const scrollH = Math.max(3, h - 4);
  const listInnerW = Math.max(10, scrollW - 4);
  const scrollItems = [];
  let ry = 1;

  if (list.length === 0) {
    scrollItems.push({
      id: 'nt-empty-title',
      type: 'text',
      x: 2,
      y: ry++,
      width: listInnerW,
      text: 'уведомлений пока нет',
      color: PALETTE.muted,
    });
    ry++;
    for (const [li, ln] of wrapWords('здесь собираются все уведомления из нижней строки статуса', listInnerW).entries()) {
      scrollItems.push({
        id: `nt-empty-hint-${li}`,
        type: 'text',
        x: 2,
        y: ry++,
        width: listInnerW,
        text: ln,
        color: PALETTE.dim,
      });
    }
  } else {
    const wide = listInnerW >= 36;
    const now = Date.now();

    list.forEach((entry) => {
      const isFresh = freshIds.has(entry.id);
      const timeStr = formatNoticeTime(entry.ts, now);
      const timeW = textWidth(timeStr);
      const groupKey = `nt-item-${entry.id}`;
      const textColor = isFresh ? PALETTE.foreground : PALETTE.muted;
      const rawLines = normalizeNoticeText(entry.text).split('\n');
      const onActivate = () => { void copyNotice(entry.text); };

      if (wide) {
        const prefixW = 2 + timeW + 2;
        const textX = 2 + prefixW;
        const textW = Math.max(10, listInnerW - prefixW);
        const wrapped = [];
        for (const ln of rawLines) {
          wrapped.push(...wrapWords(ln || ' ', textW));
        }
        if (!wrapped.length) wrapped.push('');

        if (isFresh) {
          scrollItems.push({
            id: `nt-mk-${entry.id}`,
            type: 'text',
            x: 2,
            y: ry,
            width: 2,
            text: '✦ ',
            color: PALETTE.amber,
          });
        }
        scrollItems.push({
          id: `nt-tm-${entry.id}`,
          type: 'text',
          x: 4,
          y: ry,
          width: timeW,
          text: timeStr,
          color: PALETTE.dim,
        });

        wrapped.forEach((wl, wi) => {
          scrollItems.push({
            id: `nt-txt-${entry.id}-${wi}`,
            type: 'button',
            x: textX,
            y: ry + wi,
            width: textW,
            fullHitWidth: true,
            ellipsis: false,
            marquee: false,
            buttonGroup: groupKey,
            text: wl,
            color: textColor,
            hoverColor: PALETTE.amber,
            label: `скопировать уведомление: ${entry.text}`,
            onActivate,
          });
        });
        ry += wrapped.length + 1;
      } else {
        if (isFresh) {
          scrollItems.push({
            id: `nt-mk-${entry.id}`,
            type: 'text',
            x: 2,
            y: ry,
            width: 2,
            text: '✦ ',
            color: PALETTE.amber,
          });
        }
        scrollItems.push({
          id: `nt-tm-${entry.id}`,
          type: 'text',
          x: isFresh ? 4 : 2,
          y: ry,
          width: Math.min(timeW, listInnerW),
          text: timeStr,
          color: PALETTE.dim,
        });
        ry++;

        const wrapped = [];
        for (const ln of rawLines) {
          wrapped.push(...wrapWords(ln || ' ', listInnerW));
        }
        if (!wrapped.length) wrapped.push('');

        wrapped.forEach((wl, wi) => {
          scrollItems.push({
            id: `nt-txt-${entry.id}-${wi}`,
            type: 'button',
            x: 2,
            y: ry + wi,
            width: listInnerW,
            fullHitWidth: true,
            ellipsis: false,
            marquee: false,
            buttonGroup: groupKey,
            text: wl,
            color: textColor,
            hoverColor: PALETTE.amber,
            label: `скопировать уведомление: ${entry.text}`,
            onActivate,
          });
        });
        ry += wrapped.length + 1;
      }
    });
  }

  items.push({
    id: 'nt-scroll',
    type: 'scroll',
    x: 1,
    y: scrollY,
    width: scrollW,
    height: scrollH,
    label: 'список уведомлений',
    contentRows: Math.max(scrollH, ry),
    items: scrollItems,
  });

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: list.length ? `уведомления: ${list.length}` : 'уведомления',
    onDismiss: dismiss,
    items,
  };
}
