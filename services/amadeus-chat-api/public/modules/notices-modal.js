import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { connectionTokens } from './workspace.js';

export const NOTICES_STORAGE_KEY = 'amadeus.notices.v1';
export const MAX_NOTICES = 200;
export const DEFAULT_NOTICE_MS = 3600;

function normalizeNoticeText(raw) {
  return String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function decodeURIComponentSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function normalizeNoticeLink(raw, fallbackLabel = '') {
  if (!raw) return null;
  let urlRaw = '';
  let labelRaw = fallbackLabel;
  if (typeof raw === 'string') {
    urlRaw = raw;
  } else if (typeof raw === 'object') {
    urlRaw = raw.url ?? raw.href ?? raw.link ?? '';
    if (raw.label !== undefined || raw.title !== undefined) {
      labelRaw = raw.label ?? raw.title ?? '';
    }
  } else {
    return null;
  }

  const trimmed = String(urlRaw || '').trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f]/.test(trimmed)) return null;

  let url = '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      url = parsed.href;
    } catch {
      return null;
    }
  } else if (/^amadeus:\/\//i.test(trimmed)) {
    const rest = trimmed.slice('amadeus://'.length);
    if (!rest || /\s/.test(rest)) return null;
    const host = rest.split(/[/?#]/)[0];
    if (!host || !/^[a-z0-9][a-z0-9._-]*$/i.test(host)) return null;
    url = 'amadeus://' + rest;
  } else {
    return null;
  }

  const label = String(labelRaw || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return label ? { url, label } : { url };
}

export function parseNoticeLink(raw) {
  const norm = normalizeNoticeLink(raw);
  if (!norm) return null;
  if (/^https?:\/\//i.test(norm.url)) {
    return { kind: 'web', url: norm.url, label: norm.label || '' };
  }
  const rest = norm.url.slice('amadeus://'.length);
  const pathPart = rest.split(/[?#]/)[0].replace(/\/+$/, '');
  const rawParts = pathPart.split('/').filter(Boolean);
  const route = String(rawParts[0] || '').toLowerCase();
  const decodedParts = rawParts.map(decodeURIComponentSafe);
  const param = decodedParts[1] || '';
  const subpath = decodedParts.slice(1).join('/');
  const tail = decodedParts.slice(2).join('/');
  return {
    kind: 'amadeus',
    url: norm.url,
    label: norm.label || '',
    route,
    param,
    subpath,
    tail,
    parts: decodedParts,
  };
}

export async function dispatchNoticeLink(link, handlers = {}) {
  const parsed = parseNoticeLink(link);
  if (!parsed) return false;
  if (parsed.kind === 'web') {
    handlers.openWebLink?.(parsed.url);
    return true;
  }
  handlers.closeNoticesModal?.();
  switch (parsed.route) {
    case 'chat':
    case 'legacy':
    case 'self':
      await handlers.openChatRef?.(parsed.url, parsed.label);
      return true;
    case 'plugins':
      if (parsed.param) handlers.openPluginSettings?.(parsed.param);
      else await handlers.openPluginsView?.();
      return true;
    case 'plugin':
      if (parsed.param) {
        if (parsed.tail === 'settings') handlers.openSettingsModal?.(`plugin:${parsed.param}`);
        else handlers.openPluginSettings?.(parsed.param);
      } else {
        await handlers.openPluginsView?.();
      }
      return true;
    case 'settings':
      handlers.openSettingsModal?.(parsed.subpath || 'appearance');
      return true;
    case 'clients':
      handlers.openClientsModal?.();
      return true;
    case 'mcp':
      handlers.openMcpModal?.();
      return true;
    case 'limits':
      await handlers.openLimitsModal?.();
      return true;
    case 'help':
      handlers.openHelpModal?.();
      return true;
    case 'prompts':
      handlers.openPromptTemplatesModal?.();
      return true;
    case 'storage':
      handlers.openStorageView?.(parsed.subpath || null);
      return true;
    case 'artifacts':
      handlers.openArtifactsView?.(parsed.param === 'files' || parsed.param === 'media' ? parsed.param : null);
      return true;
    case 'console':
      handlers.openConsoleView?.();
      return true;
    case 'snapshots':
      await handlers.openSnapshotsView?.();
      return true;
    case 'pages':
    case 'web-artifacts':
      handlers.openWebArtifacts?.();
      return true;
    case 'viewer':
      handlers.openViewerView?.();
      return true;
    case 'audio':
      handlers.openAudioModal?.();
      return true;
    case 'radio':
      handlers.openRadioTrackModal?.();
      return true;
    default:
      return false;
  }
}

export function parseShowNoticeArgs(msg, msOrOpts = DEFAULT_NOTICE_MS, maybeOpts = null) {
  let rawText = msg;
  let opts = null;
  let ms = DEFAULT_NOTICE_MS;

  if (msg && typeof msg === 'object') {
    rawText = msg.text ?? msg.message ?? '';
    opts = msg;
  }
  if (typeof msOrOpts === 'number' && Number.isFinite(msOrOpts) && msOrOpts > 0) {
    ms = msOrOpts;
  } else if (msOrOpts && typeof msOrOpts === 'object') {
    opts = opts ? { ...opts, ...msOrOpts } : msOrOpts;
  }
  if (maybeOpts && typeof maybeOpts === 'object') {
    opts = opts ? { ...opts, ...maybeOpts } : maybeOpts;
  }
  if (opts && typeof opts.ms === 'number' && Number.isFinite(opts.ms) && opts.ms > 0) {
    ms = opts.ms;
  }

  const linkSource = opts
    ? opts.link !== undefined
      ? opts.link
      : opts.url !== undefined || opts.href !== undefined
        ? { url: opts.url ?? opts.href, label: opts.label }
        : null
    : null;
  const link = normalizeNoticeLink(linkSource, opts?.label || '');
  return {
    text: String(rawText ?? ''),
    ms,
    link,
  };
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
      const link = normalizeNoticeLink(item.link);
      out.push({
        id,
        text,
        ts: Number.isFinite(ts) && ts > 0 ? ts : 0,
        unread: Boolean(item.unread),
        ...(link ? { link } : {}),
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

export function recordNotice(list, msg, { now = Date.now(), max = MAX_NOTICES, markRead = false, link = null } = {}) {
  const prev = Array.isArray(list) ? list : [];
  const text = normalizeNoticeText(msg);
  if (!text) return { list: prev, entry: null };
  let maxId = 0;
  for (const item of prev) {
    const id = Number(item?.id || 0);
    if (id > maxId) maxId = id;
  }
  const normLink = normalizeNoticeLink(link);
  const entry = {
    id: maxId + 1,
    text,
    ts: Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now(),
    unread: !markRead,
    ...(normLink ? { link: normLink } : {}),
  };
  const limit = Math.max(1, Number(max) || MAX_NOTICES);
  return { list: [entry, ...prev].slice(0, limit), entry };
}

export function removeNoticeById(list, id) {
  const prev = Array.isArray(list) ? list : [];
  const next = prev.filter((item) => item && item.id !== id);
  return { list: next, removed: next.length !== prev.length };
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
  const { state, draw, clearNotices, removeNotice, openNoticeLink, copyTextToClipboard } = ctx;
  if (!m || m.kind !== 'notices') return null;

  const list = Array.isArray(state.notices) ? state.notices : [];
  const freshIds = m.freshIds instanceof Set ? m.freshIds : new Set();
  if (!(m.expandedIds instanceof Set)) m.expandedIds = new Set();
  const expandedIds = m.expandedIds;

  const w = Math.max(30, Math.min(state.cols - 4, 90));
  const h = Math.max(12, Math.min(state.rows - 4, 32));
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
        m.expandedIds = new Set();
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
      items.push({
        id: 'nt-summary',
        type: 'text',
        x: 3,
        y: 1,
        width: leftAvail,
        text: fitText(`всего: ${list.length}`, leftAvail, true),
        color: PALETTE.muted,
      });
    }
  }

  const scrollY = 3;
  const scrollW = Math.max(10, w - 2);
  const scrollH = Math.max(3, h - 4);
  const cardX = 1;
  const cardW = Math.max(20, scrollW - 3);
  const scrollItems = [];
  let ry = 0;

  if (list.length === 0) {
    const emptyW = Math.max(10, scrollW - 4);
    ry = 1;
    scrollItems.push({
      id: 'nt-empty-title',
      type: 'text',
      x: 2,
      y: ry++,
      width: emptyW,
      text: 'уведомлений пока нет',
      color: PALETTE.muted,
    });
    ry++;
    for (const [li, ln] of wrapWords('здесь собираются все уведомления из нижней строки статуса', emptyW).entries()) {
      scrollItems.push({
        id: `nt-empty-hint-${li}`,
        type: 'text',
        x: 2,
        y: ry++,
        width: emptyW,
        text: ln,
        color: PALETTE.dim,
      });
    }
  } else {
    const now = Date.now();
    const FULL_SHOW_TXT = '[▾ показать]';
    const FULL_HIDE_TXT = '[▴ скрыть]';
    const FULL_TOGGLE_SLOT_W = Math.max(textWidth(FULL_SHOW_TXT), textWidth(FULL_HIDE_TXT));

    list.forEach((entry) => {
      const isFresh = freshIds.has(entry.id);
      const isExpanded = expandedIds.has(entry.id);
      const timeStr = formatNoticeTime(entry.ts, now);
      const link = normalizeNoticeLink(entry.link);
      const hasLink = Boolean(link);
      const rawLines = normalizeNoticeText(entry.text).split('\n');
      const singleLine = rawLines.map((ln) => ln.trim()).filter(Boolean).join(' ');

      const fixedBtnsW = 3 + (hasLink ? 3 : 0) + 3; // (❐) + optional (↗) + (×)
      const textWNoToggle = Math.max(4, cardW - fixedBtnsW - 7);
      const needsExpand = rawLines.length > 1 || textWidth(singleLine) > textWNoToggle;

      let toggleSlotW = 0;
      let toggleGap = 0;
      let toggleText = '';
      if (needsExpand) {
        const useFullToggle = cardW - (FULL_TOGGLE_SLOT_W + 1 + fixedBtnsW) - 7 >= 14;
        toggleSlotW = useFullToggle ? FULL_TOGGLE_SLOT_W : 3;
        toggleGap = useFullToggle ? 1 : 0;
        toggleText = useFullToggle
          ? (isExpanded ? FULL_HIDE_TXT : FULL_SHOW_TXT)
          : (isExpanded ? '[▴]' : '[▾]');
      }

      const btnsW = toggleSlotW + toggleGap + fixedBtnsW;
      const textW = Math.max(4, cardW - btnsW - 7);
      const divX = cardX + 2 + textW + 1;
      const btnsStartX = divX + 2;

      const textColor = isFresh ? PALETTE.foreground : PALETTE.muted;
      const bodyLines = [];
      if (isExpanded && needsExpand) {
        for (const ln of rawLines) {
          for (const wl of wrapWords(ln || ' ', textW)) {
            bodyLines.push({ text: wl, color: textColor });
          }
        }
        if (link && !entry.text.includes(link.url)) {
          for (const wl of wrapWords(`↗ ${link.url}`, textW)) {
            bodyLines.push({ text: wl, color: PALETTE.dim });
          }
        }
      } else {
        bodyLines.push({ text: fitText(singleLine, textW, true), color: textColor });
      }
      if (!bodyLines.length) bodyLines.push({ text: '', color: textColor });

      const bodyRows = bodyLines.length;
      const cardH = bodyRows + 2;
      const borderColor = isFresh ? PALETTE.muted : PALETTE.line;
      const rawTitle = isFresh ? `✦ ${timeStr}` : timeStr;
      const maxTitleW = divX - (cardX + 4) - 1;
      const cardTitle = maxTitleW >= 5 ? fitText(rawTitle, maxTitleW, true) : '';

      scrollItems.push({
        id: `nt-card-${entry.id}`,
        type: 'box',
        x: cardX,
        y: ry,
        width: cardW,
        height: cardH,
        ...(cardTitle ? { title: cardTitle, titleColor: isFresh ? PALETTE.amber : PALETTE.dim } : {}),
        color: borderColor,
      });

      // Vertical divider between text and button block with crisp ┬ │ ┴ junctions.
      scrollItems.push(
        { id: `nt-div-top-${entry.id}`, type: 'text', x: divX, y: ry, width: 1, text: '┬', color: borderColor },
        { id: `nt-div-bot-${entry.id}`, type: 'text', x: divX, y: ry + cardH - 1, width: 1, text: '┴', color: borderColor }
      );
      for (let dr = 0; dr < bodyRows; dr++) {
        scrollItems.push({
          id: `nt-div-${entry.id}-${dr}`,
          type: 'text',
          x: divX,
          y: ry + 1 + dr,
          width: 1,
          text: '│',
          color: borderColor,
        });
      }

      bodyLines.forEach((bl, dr) => {
        scrollItems.push({
          id: `nt-txt-${entry.id}-${dr}`,
          type: 'text',
          x: cardX + 2,
          y: ry + 1 + dr,
          width: textW,
          ellipsis: false,
          marquee: false,
          text: bl.text,
          color: bl.color,
        });
      });

      let bx = btnsStartX;
      if (needsExpand) {
        const tw = textWidth(toggleText);
        const toggleX = bx + Math.max(0, toggleSlotW - tw);
        scrollItems.push({
          id: `nt-tog-${entry.id}`,
          type: 'button',
          x: toggleX,
          y: ry + 1,
          text: toggleText,
          label: isExpanded ? 'скрыть уведомление' : 'показать уведомление полностью',
          onActivate: () => {
            if (expandedIds.has(entry.id)) expandedIds.delete(entry.id);
            else expandedIds.add(entry.id);
            draw();
          },
        });
        bx += toggleSlotW + toggleGap;
      }

      scrollItems.push({
        id: `nt-cpy-${entry.id}`,
        type: 'button',
        x: bx,
        y: ry + 1,
        text: '[❐]',
        label: 'скопировать уведомление',
        onActivate: () => { void copyNotice(entry.text); },
      });
      bx += 3;

      if (hasLink) {
        scrollItems.push({
          id: `nt-lnk-${entry.id}`,
          type: 'button',
          x: bx,
          y: ry + 1,
          text: '[↗]',
          label: link.label ? `перейти: ${link.label}` : `перейти: ${link.url}`,
          onActivate: () => { void openNoticeLink?.(link); },
        });
        bx += 3;
      }

      scrollItems.push({
        id: `nt-del-${entry.id}`,
        type: 'button',
        x: bx,
        y: ry + 1,
        text: '[×]',
        intent: 'danger',
        label: 'удалить уведомление',
        onActivate: () => {
          expandedIds.delete(entry.id);
          freshIds.delete(entry.id);
          removeNotice?.(entry.id);
        },
      });

      ry += cardH;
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
    contentRows: Math.max(scrollH, ry + 1),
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
