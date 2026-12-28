import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';

export const NOTICES_STORAGE_KEY = 'amadeus.notices.v1';
export const MAX_NOTICES = 200;
export const DEFAULT_NOTICE_MS = 3600;

function normalizeNoticeText(raw) {
  return String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function normalizeNoticeKey(raw) {
  if (raw === undefined || raw === null) return '';
  const cleaned = String(raw).replace(/[\x00-\x1f\x7f]/g, '').trim();
  return cleaned ? cleaned.slice(0, 160) : '';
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
  const key = normalizeNoticeKey(opts?.key ?? opts?.replaceKey);
  const silent = Boolean(opts?.silent);
  return {
    text: String(rawText ?? ''),
    ms,
    link,
    ...(key ? { key } : {}),
    ...(silent ? { silent: true } : {}),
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
      const key = normalizeNoticeKey(item.key);
      out.push({
        id,
        text,
        ts: Number.isFinite(ts) && ts > 0 ? ts : 0,
        unread: Boolean(item.unread),
        ...(key ? { key } : {}),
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

export function recordNotice(
  list,
  msg,
  { now = Date.now(), max = MAX_NOTICES, markRead = false, link = undefined, key = '', silent = false } = {}
) {
  const prev = Array.isArray(list) ? list : [];
  const text = normalizeNoticeText(msg);
  if (!text) return { list: prev, entry: null };
  const ts = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now();
  const limit = Math.max(1, Number(max) || MAX_NOTICES);
  const normKey = normalizeNoticeKey(key);

  if (normKey) {
    const existingIdx = prev.findIndex((item) => item && item.key === normKey);
    if (existingIdx >= 0) {
      const existing = prev[existingIdx];
      const normLink = link === undefined ? normalizeNoticeLink(existing.link) : normalizeNoticeLink(link);
      const unread = markRead ? false : existing.unread ? true : !silent;
      const entry = {
        id: existing.id,
        text,
        ts,
        unread,
        key: normKey,
        ...(normLink ? { link: normLink } : {}),
      };
      if (silent || existingIdx === 0) {
        const next = prev.slice(0, limit);
        if (existingIdx < next.length) {
          next[existingIdx] = entry;
          return { list: next, entry };
        }
      }
      const next = [entry, ...prev.slice(0, existingIdx), ...prev.slice(existingIdx + 1)].slice(0, limit);
      return { list: next, entry };
    }
  }

  let maxId = 0;
  for (const item of prev) {
    const id = Number(item?.id || 0);
    if (id > maxId) maxId = id;
  }
  const normLink = normalizeNoticeLink(link);
  const entry = {
    id: maxId + 1,
    text,
    ts,
    unread: !markRead,
    ...(normKey ? { key: normKey } : {}),
    ...(normLink ? { link: normLink } : {}),
  };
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
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}`;
}

export function buildFooterStatusItems({
  statusY,
  maxStatusW = null,
  pendingPairingHidden = false,
  notice = '',
  unreadCount = 0,
  onOpenPairing = () => {},
  onOpenNotices = () => {},
} = {}) {
  const items = [];
  const hasLimit = typeof maxStatusW === 'number' && Number.isFinite(maxStatusW);
  const availW = hasLimit ? Math.max(0, maxStatusW) : Infinity;

  const unread = Math.max(0, Number(unreadCount || 0));
  const btnText = unread > 99 ? '[✦ 99+]' : `[✦ ${unread}]`;
  const btnW = textWidth(btnText);
  const label = unread > 0 ? `уведомления (${unread})` : 'уведомления';
  if (btnW > availW) return { items, width: 0 };

  items.push({
    id: 'st-notices-btn',
    type: 'button',
    x: 1,
    y: statusY,
    text: btnText,
    color: unread > 0 ? PALETTE.amber : PALETTE.muted,
    hoverColor: unread > 0 ? PALETTE.light : PALETTE.amber,
    label,
    onActivate: onOpenNotices,
  });

  let usedW = btnW;
  const remainingW = hasLimit ? Math.max(0, availW - usedW - 1) : Infinity;

  if (pendingPairingHidden) {
    const pairTxt = '[подключение пк]';
    const pairW = textWidth(pairTxt);
    if (pairW <= remainingW) {
      items.push({
        id: 'st-pair-open',
        type: 'button',
        x: 1 + usedW + 1,
        y: statusY,
        text: pairTxt,
        onActivate: onOpenPairing,
      });
      usedW += 1 + pairW;
    }
    return { items, width: usedW };
  }

  const cleanNotice = String(notice || '').replace(/\s+/g, ' ').trim();
  if (cleanNotice && remainingW >= 2) {
    const fullW = textWidth(cleanNotice);
    const width = hasLimit ? Math.min(remainingW, fullW) : fullW;
    items.push({
      id: 'st-status',
      type: 'button',
      x: 1 + usedW + 1,
      y: statusY,
      width,
      text: cleanNotice,
      color: PALETTE.amber,
      hoverColor: PALETTE.light,
      marquee: true,
      label: `уведомления: ${cleanNotice}`,
      onActivate: onOpenNotices,
    });
    usedW += 1 + width;
    return { items, width: usedW };
  }

  return { items, width: usedW };
}

export function formatChatFinishedNotice({ session = null, sessionKey = '', kind = '', preview = '', chatRef = '' } = {}) {
  const title = String(session?.title || '').replace(/\s+/g, ' ').trim() || 'диалог';
  const cleanPreview = String(preview || '').replace(/\s+/g, ' ').trim();
  const text = kind === 'compaction'
    ? `сжатие контекста · ${title}`
    : cleanPreview
      ? `${title}: ${cleanPreview}`
      : `${title}: ответ готов`;
  const fallbackRef = !chatRef && sessionKey
    ? (String(sessionKey).startsWith('self:')
      ? 'amadeus://self/notes'
      : `amadeus://chat/${String(sessionKey).split(':').pop()}`)
    : chatRef;
  const link = normalizeNoticeLink(fallbackRef, title);
  return { text, link };
}

export function buildNoticesModal(ctx, m, modalCloseBtn) {
  const { state, draw, clearNotices, removeNotice, openNoticeLink, copyTextToClipboard } = ctx;
  if (!m || m.kind !== 'notices') return null;

  const list = Array.isArray(state.notices) ? state.notices : [];
  const freshIds = m.freshIds instanceof Set ? m.freshIds : new Set();
  if (!(m.expandedIds instanceof Set)) m.expandedIds = new Set();
  const expandedIds = m.expandedIds;

  const w = Math.max(30, Math.min(state.cols - 4, 96));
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

  const closeBtn = modalCloseBtn('nt-close', w, dismiss);
  const closeX = Number.isInteger(closeBtn?.x) ? closeBtn.x : Math.max(2, w - 5);
  const clearTxt = '[очистить]';
  const clearW = textWidth(clearTxt);
  const dotTxt = ' · ';
  const dotW = textWidth(dotTxt);
  const dotX = closeX - dotW;
  const clearX = dotX - clearW;
  const showClear = list.length > 0 && clearX >= 9;
  const rightActionX = showClear ? clearX : closeX;
  const maxTitleW = Math.max(4, rightActionX - 5);
  const baseTitle = list.length > 0 ? `уведомления: ${list.length}` : 'уведомления';
  const boxTitle = m.feedback
    ? fitText(
        textWidth(`${baseTitle} · ✦ ${m.feedback}`) <= maxTitleW
          ? `${baseTitle} · ✦ ${m.feedback}`
          : `✦ ${m.feedback}`,
        maxTitleW,
        true
      )
    : fitText(baseTitle, maxTitleW, true);

  const items = [
    {
      id: 'nt-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: boxTitle,
      ...(m.feedback ? { titleColor: PALETTE.amber } : {}),
      color: PALETTE.muted,
    },
  ];

  if (showClear) {
    items.push(
      {
        id: 'nt-clear',
        type: 'button',
        x: clearX,
        y: 0,
        text: clearTxt,
        bg: PALETTE.background,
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
      },
      {
        id: 'nt-clear-dot',
        type: 'text',
        x: dotX,
        y: 0,
        width: dotW,
        text: dotTxt,
        color: PALETTE.muted,
        bg: PALETTE.background,
      }
    );
  }
  items.push(closeBtn);

  const scrollY = 1;
  const scrollW = Math.max(10, w - 2);
  const scrollH = Math.max(3, h - 2);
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
    const LEFT_BTNS_W = 9; // fixed 3 slots: (↗) (❐) (▾)/(▴)
    const leftBtnsX = cardX + 2;
    const leftDivX = cardX + 3 + LEFT_BTNS_W;
    const textX = leftDivX + 2;
    const rightDivX = cardX + cardW - 7;
    const delX = rightDivX + 2;
    const textW = Math.max(1, rightDivX - textX - 1);
    const borderColor = PALETTE.line;
    const textColor = PALETTE.muted;

    const pushCard = (entry) => {
      const isExpanded = expandedIds.has(entry.id);
      const timeStr = formatNoticeTime(entry.ts, now);
      const link = normalizeNoticeLink(entry.link);
      const hasLink = Boolean(link);

      let cardHeader = '';
      let bodySourceText = normalizeNoticeText(entry.text);
      if (entry.title) {
        cardHeader = String(entry.title).replace(/\s+/g, ' ').trim();
      } else if (link?.label && bodySourceText.startsWith(`${link.label}: `)) {
        const rest = bodySourceText.slice(link.label.length + 2).trim();
        if (rest) {
          cardHeader = link.label;
          bodySourceText = rest;
        }
      }

      const rawLines = bodySourceText.split('\n');
      const singleLine = rawLines.map((ln) => ln.trim()).filter(Boolean).join(' ');
      const needsExpand = rawLines.length > 1 || textWidth(singleLine) > textW;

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

      scrollItems.push({
        id: `nt-card-${entry.id}`,
        type: 'box',
        x: cardX,
        y: ry,
        width: cardW,
        height: cardH,
        color: borderColor,
      });

      // Vertical dividers: (↗)(❐)(▾) | текст | (×) with crisp ┬ │ ┴ junctions.
      scrollItems.push(
        { id: `nt-ldiv-top-${entry.id}`, type: 'text', x: leftDivX, y: ry, width: 1, text: '┬', color: borderColor },
        { id: `nt-ldiv-bot-${entry.id}`, type: 'text', x: leftDivX, y: ry + cardH - 1, width: 1, text: '┴', color: borderColor },
        { id: `nt-rdiv-top-${entry.id}`, type: 'text', x: rightDivX, y: ry, width: 1, text: '┬', color: borderColor },
        { id: `nt-rdiv-bot-${entry.id}`, type: 'text', x: rightDivX, y: ry + cardH - 1, width: 1, text: '┴', color: borderColor }
      );
      for (let dr = 0; dr < bodyRows; dr++) {
        scrollItems.push(
          {
            id: `nt-ldiv-${entry.id}-${dr}`,
            type: 'text',
            x: leftDivX,
            y: ry + 1 + dr,
            width: 1,
            text: '│',
            color: borderColor,
          },
          {
            id: `nt-rdiv-${entry.id}-${dr}`,
            type: 'text',
            x: rightDivX,
            y: ry + 1 + dr,
            width: 1,
            text: '│',
            color: borderColor,
          }
        );
      }

      // Optional source/chat title on top border above text.
      if (cardHeader) {
        const maxTitleSlot = rightDivX - leftDivX - 4;
        if (maxTitleSlot >= 5) {
          const titleTxt = ` ${fitText(cardHeader, maxTitleSlot - 2, true)} `;
          scrollItems.push({
            id: `nt-hdr-${entry.id}`,
            type: 'text',
            x: leftDivX + 2,
            y: ry,
            width: textWidth(titleTxt),
            text: titleTxt,
            color: PALETTE.dim,
            bg: PALETTE.background,
          });
        }
      }

      // Date/time tucked into the bottom border directly under the left button column.
      const timeSlotW = leftDivX - (cardX + 1); // 11 cells
      const timeTxt = ` ${fitText(timeStr, Math.max(1, timeSlotW - 2), true)} `;
      const timeW = textWidth(timeTxt);
      if (timeW <= timeSlotW) {
        const timeX = cardX + 1 + Math.floor((timeSlotW - timeW) / 2);
        scrollItems.push({
          id: `nt-time-${entry.id}`,
          type: 'text',
          x: timeX,
          y: ry + cardH - 1,
          width: timeW,
          text: timeTxt,
          color: PALETTE.dim,
          bg: PALETTE.background,
        });
      }

      // Fixed left button slots: (↗) at +0, (❐) at +3, (▾)/(▴) at +6.
      if (hasLink) {
        scrollItems.push({
          id: `nt-lnk-${entry.id}`,
          type: 'button',
          x: leftBtnsX,
          y: ry + 1,
          text: '[↗]',
          label: link.label ? `перейти: ${link.label}` : `перейти: ${link.url}`,
          onActivate: () => { void openNoticeLink?.(link); },
        });
      }

      scrollItems.push({
        id: `nt-cpy-${entry.id}`,
        type: 'button',
        x: leftBtnsX + 3,
        y: ry + 1,
        text: '[❐]',
        label: 'скопировать уведомление',
        onActivate: () => { void copyNotice(entry.text); },
      });

      if (needsExpand) {
        scrollItems.push({
          id: `nt-tog-${entry.id}`,
          type: 'button',
          x: leftBtnsX + 6,
          y: ry + 1,
          text: isExpanded ? '[▴]' : '[▾]',
          label: isExpanded ? 'скрыть уведомление' : 'показать уведомление полностью',
          onActivate: () => {
            if (expandedIds.has(entry.id)) expandedIds.delete(entry.id);
            else expandedIds.add(entry.id);
            draw();
          },
        });
      }

      // Middle column: notification text.
      bodyLines.forEach((bl, dr) => {
        scrollItems.push({
          id: `nt-txt-${entry.id}-${dr}`,
          type: 'text',
          x: textX,
          y: ry + 1 + dr,
          width: textW,
          ellipsis: false,
          marquee: false,
          text: bl.text,
          color: bl.color,
        });
      });

      // Right column: (×) delete button.
      scrollItems.push({
        id: `nt-del-${entry.id}`,
        type: 'button',
        x: delX,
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
    };

    const newItems = list.filter((it) => freshIds.has(it.id));
    const oldItems = list.filter((it) => !freshIds.has(it.id));
    if (newItems.length > 0 && oldItems.length > 0) {
      newItems.forEach(pushCard);
      ry++;
      const divY = ry++;
      scrollItems.push({
        id: 'nt-read-div',
        type: 'text',
        x: cardX,
        y: divY,
        width: cardW,
        text: '─'.repeat(cardW),
        color: PALETTE.line,
      });
      const divLbl = ` ${fitText('прочитанное', Math.max(4, cardW - 6), true)} `;
      const divLblW = textWidth(divLbl);
      if (cardW >= divLblW + 4) {
        scrollItems.push({
          id: 'nt-read-div-label',
          type: 'text',
          x: cardX + 2,
          y: divY,
          width: divLblW,
          text: divLbl,
          color: PALETTE.muted,
          bg: PALETTE.background,
        });
      }
      ry++;
      oldItems.forEach(pushCard);
    } else {
      list.forEach(pushCard);
    }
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
