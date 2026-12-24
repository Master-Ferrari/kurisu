import { PALETTE } from './constants.js';
import { fitText, textWidth } from '../framemono/grid.js';
import { ACTIONS } from './ui-actions.js';

export const PLUGIN_SIDEBAR_ROWS = Symbol.for('amadeus.pluginSidebarRows');

const MAX_NAV_ROWS = 7;
const MAX_ROW_BUTTONS = 8;
const MAX_ROW_DOTS = 4;
const ACTIVE_NAV_MARKER_RE = /^[\[(]\s*[●•·◉▪]\s*(.+?)\s*[\])]$/;
const WRAPPED_NAV_LABEL_RE = /^[\[(]\s*(.+?)\s*[\])]$/;

function stripBrackets(raw) {
  let s = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!s) return '';
  if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('(') && s.endsWith(')'))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function sanitizeIdPart(raw, fallback) {
  const clean = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || String(fallback);
}

function resolveDotTone(raw) {
  const t = String(raw ?? '').trim().toLowerCase();
  if (t === 'amber' || t === 'warn' || t === 'warning' || t === 'active' || t === 'yellow') return 'amber';
  if (t === 'negative' || t === 'danger' || t === 'error' || t === 'red') return 'negative';
  if (t === 'dim' || t === 'muted') return 'dim';
  if (t === 'light' || t === 'accent') return 'light';
  if (t === 'foreground' || t === 'fg') return 'foreground';
  return 'green';
}

function dotColorForTone(tone, palette = PALETTE) {
  switch (tone) {
    case 'amber': return palette?.amber ?? PALETTE.amber;
    case 'negative': return palette?.negative ?? PALETTE.negative;
    case 'dim': return palette?.dim ?? PALETTE.dim;
    case 'light': return palette?.light ?? PALETTE.light;
    case 'foreground': return palette?.foreground ?? PALETTE.foreground;
    default: return palette?.green ?? PALETTE.green;
  }
}

export function normalizeSidebarNotifications(raw) {
  if (raw === null || raw === undefined || raw === false || raw === 0) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const entry of list) {
    if (out.length >= MAX_ROW_DOTS) break;
    if (entry === true) {
      out.push({ count: null, countText: '', tone: 'green' });
      continue;
    }
    if (typeof entry === 'number') {
      const n = Math.floor(entry);
      if (Number.isFinite(n) && n > 0) {
        out.push({ count: n, countText: n > 9999 ? '9999+' : String(n), tone: 'green' });
      }
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    if (entry.visible === false || entry.show === false) continue;
    const tone = resolveDotTone(entry.tone ?? entry.color ?? entry.intent);
    if (entry.count !== undefined && entry.count !== null && entry.count !== false) {
      if (entry.count === true) {
        out.push({ count: null, countText: '', tone });
      } else {
        const n = Math.floor(Number(entry.count));
        if (Number.isFinite(n) && n > 0) {
          out.push({ count: n, countText: n > 9999 ? '9999+' : String(n), tone });
        }
      }
      continue;
    }
    if (entry.dot === false) continue;
    out.push({ count: null, countText: '', tone });
  }
  return out;
}

function buildNotificationRuns(dots, mode, palette = PALETTE) {
  if (!dots.length || mode === 'none') return { runs: [], width: 0 };
  const dim = palette?.dim ?? PALETTE.dim;
  const runs = [];
  if (mode === 'full') {
    runs.push({ text: ' · ', color: dim });
    dots.forEach((dot, i) => {
      if (i > 0) runs.push({ text: ' ', color: dim });
      runs.push({ text: '●', color: dotColorForTone(dot.tone, palette) });
      if (dot.countText) runs.push({ text: ' ' + dot.countText, color: dim });
    });
  } else if (mode === 'compact') {
    runs.push({ text: ' ', color: dim });
    dots.forEach((dot, i) => {
      if (i > 0) runs.push({ text: ' ', color: dim });
      runs.push({ text: '●', color: dotColorForTone(dot.tone, palette) });
      if (dot.countText) runs.push({ text: dot.countText, color: dim });
    });
  } else if (mode === 'dots-only') {
    runs.push({ text: ' ', color: dim });
    dots.forEach((dot) => {
      runs.push({ text: '●', color: dotColorForTone(dot.tone, palette) });
    });
  }
  const width = runs.reduce((acc, r) => acc + textWidth(r.text), 0);
  return { runs, width };
}

function collectButtonCandidates(btn) {
  const actionDef = typeof btn.action === 'string' && Object.hasOwn(ACTIONS, btn.action)
    ? ACTIONS[btn.action]
    : null;
  const raw = [];
  const push = (val) => {
    if (Array.isArray(val)) {
      for (const item of val) push(item);
      return;
    }
    if (typeof val !== 'string') return;
    const clean = stripBrackets(val);
    if (clean && !raw.includes(clean)) raw.push(clean);
  };
  if (Array.isArray(btn.variants)) push(btn.variants);
  else if (Array.isArray(btn.labels)) push(btn.labels);
  else {
    push(btn.text);
    if (!raw.length && actionDef) push(actionDef.label);
    if (!raw.length) push(btn.label);
  }
  push(btn.shortText);
  push(btn.compactText);
  push(btn.icon);
  if (actionDef) push(actionDef.icon);
  return raw;
}

function normalizeRowButtons(rowSpec, pluginKey) {
  let rawButtons = null;
  if (Array.isArray(rowSpec)) {
    rawButtons = rowSpec;
  } else if (rowSpec && typeof rowSpec === 'object') {
    if (Array.isArray(rowSpec.buttons)) {
      rawButtons = rowSpec.buttons;
    } else if (
      rowSpec.text !== undefined ||
      rowSpec.action !== undefined ||
      rowSpec.icon !== undefined ||
      rowSpec.label !== undefined ||
      Array.isArray(rowSpec.variants) ||
      Array.isArray(rowSpec.labels)
    ) {
      rawButtons = [rowSpec];
    }
  }
  if (!Array.isArray(rawButtons) || !rawButtons.length) return [];

  const usedIds = new Set();
  const out = [];
  for (let i = 0; i < rawButtons.length && out.length < MAX_ROW_BUTTONS; i++) {
    const btn = rawButtons[i];
    if (!btn || typeof btn !== 'object') continue;
    const candidates = collectButtonCandidates(btn);
    if (!candidates.length) continue;
    const baseId = sanitizeIdPart(btn.id, out.length);
    let localId = baseId;
    let suffix = 2;
    while (usedIds.has(localId)) localId = `${baseId}-${suffix++}`;
    usedIds.add(localId);

    const actionDef = typeof btn.action === 'string' && Object.hasOwn(ACTIONS, btn.action)
      ? ACTIONS[btn.action]
      : null;
    const fullLabel = stripBrackets(btn.label) || actionDef?.label || candidates[0];
    const intent = btn.intent === 'success' || btn.intent === 'danger' ? btn.intent : undefined;
    out.push({
      id: `plg-sb-${pluginKey}-${localId}`,
      candidates,
      fullLabel,
      active: Boolean(btn.active),
      disabled: Boolean(btn.disabled),
      intent,
      onActivate: typeof btn.onActivate === 'function' ? btn.onActivate : undefined,
      onSecondaryActivate: typeof btn.onSecondaryActivate === 'function' ? btn.onSecondaryActivate : undefined,
      onContextMenu: typeof btn.onContextMenu === 'function' ? btn.onContextMenu : undefined,
    });
  }
  return out;
}

function formatButtonText(btn, rawLabel, isFirst) {
  if (btn.active) return isFirst ? ' ' + rawLabel : rawLabel;
  return '[' + rawLabel + ']';
}

function minButtonWidth(btn, isFirst) {
  if (btn.active) return isFirst ? 2 : 1;
  return 3;
}

function fitButtonsInWidth(btnList, budget) {
  if (!btnList.length) return { ok: true, texts: [], widths: [] };
  const gaps = Math.max(0, btnList.length - 1);
  const minWs = btnList.map((b, i) => minButtonWidth(b, i === 0));
  const minTotal = minWs.reduce((a, w) => a + w, 0) + gaps;
  if (minTotal > budget) return { ok: false };

  const selectedIdx = btnList.map(() => 0);
  const texts = btnList.map((b, i) => formatButtonText(b, b.candidates[0], i === 0));
  const widths = texts.map(t => textWidth(t));
  const totalWidth = () => widths.reduce((a, w) => a + w, 0) + gaps;

  // Phase 1: step down author-provided FrameMono variants (widest reducible button first).
  while (totalWidth() > budget) {
    let bestIdx = -1;
    let bestWidth = -1;
    let bestNextCand = -1;
    for (let i = 0; i < btnList.length; i++) {
      const btn = btnList[i];
      let nextCand = -1;
      for (let c = selectedIdx[i] + 1; c < btn.candidates.length; c++) {
        const w = textWidth(formatButtonText(btn, btn.candidates[c], i === 0));
        if (w < widths[i]) {
          nextCand = c;
          break;
        }
      }
      if (nextCand === -1) continue;
      if (widths[i] > bestWidth || (widths[i] === bestWidth && i > bestIdx)) {
        bestIdx = i;
        bestWidth = widths[i];
        bestNextCand = nextCand;
      }
    }
    if (bestIdx === -1) break;
    selectedIdx[bestIdx] = bestNextCand;
    texts[bestIdx] = formatButtonText(btnList[bestIdx], btnList[bestIdx].candidates[bestNextCand], bestIdx === 0);
    widths[bestIdx] = textWidth(texts[bestIdx]);
  }

  if (totalWidth() <= budget) {
    return { ok: true, texts, widths };
  }

  // Phase 2: water-filling ellipsis truncation preserving brackets () and full accessible label.
  const alloc = [...widths];
  let excess = totalWidth() - budget;
  while (excess > 0) {
    let bestIdx = -1;
    let bestAlloc = -1;
    for (let i = 0; i < btnList.length; i++) {
      if (alloc[i] <= minWs[i]) continue;
      if (alloc[i] > bestAlloc || (alloc[i] === bestAlloc && i > bestIdx)) {
        bestIdx = i;
        bestAlloc = alloc[i];
      }
    }
    if (bestIdx === -1) break;
    alloc[bestIdx]--;
    excess--;
  }

  for (let i = 0; i < btnList.length; i++) {
    if (alloc[i] >= widths[i]) continue;
    const btn = btnList[i];
    const raw = btn.candidates[selectedIdx[i]];
    if (btn.active) {
      const lead = i === 0 ? ' ' : '';
      const innerBudget = Math.max(1, alloc[i] - lead.length);
      texts[i] = lead + fitText(raw, innerBudget, true);
    } else {
      const innerBudget = Math.max(1, alloc[i] - 2);
      texts[i] = '[' + fitText(raw, innerBudget, true) + ']';
    }
    widths[i] = textWidth(texts[i]);
  }

  return { ok: totalWidth() <= budget, texts, widths };
}

export function layoutPluginSidebarRow(rowSpec, { y = 0, maxWidth = 30, palette = PALETTE } = {}) {
  const pluginKey = sanitizeIdPart(rowSpec?.pluginId ?? rowSpec?.id, 'plugin');
  const buttons = normalizeRowButtons(rowSpec, pluginKey);
  if (!buttons.length) return [];

  const availW = Math.max(3, Math.floor(maxWidth || 0));
  const dots = normalizeSidebarNotifications(
    rowSpec?.notifications ?? rowSpec?.dots ?? rowSpec?.badge
  );
  const dotModes = dots.length ? ['full', 'compact', 'dots-only', 'none'] : ['none'];

  let chosenButtons = buttons;
  let overflowButtons = [];
  let fitted = null;
  let dotInfo = { runs: [], width: 0 };

  // Try keeping all buttons visible with the richest dots mode that fits.
  for (const mode of dotModes) {
    const candidateDots = buildNotificationRuns(dots, mode, palette);
    const res = fitButtonsInWidth(buttons, availW - candidateDots.width);
    if (res.ok) {
      fitted = res;
      dotInfo = candidateDots;
      break;
    }
  }

  // Phase 3: extreme narrow fallback — move overflow buttons into a compact [...] menu.
  if (!fitted) {
    const menuW = 3; // '[…]'
    outer: for (let keep = buttons.length - 1; keep >= 0; keep--) {
      const lead = buttons.slice(0, keep);
      const rest = buttons.slice(keep);
      const reserve = menuW + (keep > 0 ? 1 : 0);
      for (const mode of dotModes) {
        const candidateDots = buildNotificationRuns(dots, mode, palette);
        const budget = availW - reserve - candidateDots.width;
        if (budget < 0) continue;
        const res = fitButtonsInWidth(lead, budget);
        if (res.ok) {
          chosenButtons = lead;
          overflowButtons = rest;
          fitted = res;
          dotInfo = candidateDots;
          break outer;
        }
      }
    }
  }

  if (!fitted) {
    chosenButtons = [];
    overflowButtons = buttons;
    fitted = { ok: true, texts: [], widths: [] };
    dotInfo = { runs: [], width: 0 };
  }

  const activeColor = palette?.foreground ?? PALETTE.foreground;
  const dimColor = palette?.dim ?? PALETTE.dim;
  const rowOnContextMenu = typeof rowSpec?.onContextMenu === 'function' ? rowSpec.onContextMenu : undefined;
  const rowItems = [];
  let cx = 1;
  let endX = 1;

  const singleFullWidth = chosenButtons.length === 1 && !overflowButtons.length && !dotInfo.runs.length;
  chosenButtons.forEach((btn, i) => {
    const text = fitted.texts[i];
    const width = singleFullWidth ? availW : fitted.widths[i];
    const onContextMenu = btn.onContextMenu || rowOnContextMenu;
    const item = {
      id: btn.id,
      type: 'button',
      x: cx,
      y,
      width,
      text,
      label: btn.fullLabel,
      buttonSurface: 'sidebar',
      ...(singleFullWidth ? { fullHitWidth: true } : {}),
      ...(btn.active
        ? { color: activeColor, bold: true, hoverColor: activeColor }
        : btn.disabled
          ? { disabled: true, color: dimColor }
          : btn.intent
            ? { intent: btn.intent }
            : {}),
      ...(btn.onActivate ? { onActivate: btn.onActivate } : {}),
      ...(btn.onSecondaryActivate ? { onSecondaryActivate: btn.onSecondaryActivate } : {}),
      ...(onContextMenu ? { onContextMenu } : {}),
    };
    rowItems.push(item);
    endX = cx + fitted.widths[i];
    cx = endX + 1;
  });

  if (overflowButtons.length) {
    const menuItem = {
      id: `plg-sb-${pluginKey}-more`,
      type: 'menu',
      x: cx,
      y,
      width: 3,
      text: '[…]',
      compact: true,
      openUp: true,
      buttonSurface: 'sidebar',
      label: 'ещё действия',
      ...(rowOnContextMenu ? { onContextMenu: rowOnContextMenu } : {}),
      options: overflowButtons.map((btn) => ({
        text: btn.fullLabel,
        ...(btn.intent ? { intent: btn.intent } : {}),
        ...(btn.disabled ? { disabled: true } : {}),
        ...(btn.onActivate ? { onActivate: btn.onActivate } : {}),
      })),
    };
    rowItems.push(menuItem);
    endX = cx + 3;
    cx = endX + 1;
  }

  if (dotInfo.runs.length) {
    rowItems.push({
      id: `plg-sb-${pluginKey}-dots`,
      type: 'rich',
      x: endX,
      y,
      width: dotInfo.width,
      runs: dotInfo.runs,
    });
  }

  return rowItems;
}

export function attachPluginSidebarRows(items, rows) {
  if (!Array.isArray(items)) return items;
  if (Array.isArray(rows) && rows.length) {
    items[PLUGIN_SIDEBAR_ROWS] = rows;
  } else {
    delete items[PLUGIN_SIDEBAR_ROWS];
  }
  return items;
}

function normalizeNavButton(button, palette = PALETTE) {
  const next = { ...button };
  const rawText = typeof next.text === 'string' ? next.text : '';
  const markerMatch = rawText.match(ACTIVE_NAV_MARKER_RE);
  const bgColor = palette?.background ?? PALETTE.background;
  const hasActiveBg = Boolean(next.bg) && next.bg !== bgColor;

  if (markerMatch || hasActiveBg) {
    const activeColor = palette?.foreground ?? PALETTE.foreground;
    const cleanLabel = markerMatch
      ? markerMatch[1]
      : (rawText.match(WRAPPED_NAV_LABEL_RE)?.[1] ?? rawText.replace(/^\s*[●•·◉▪]\s*/, '').trim());
    delete next.bg;
    if (cleanLabel) next.text = ' ' + cleanLabel;
    next.color = activeColor;
    next.bold = true;
    next.hoverColor = activeColor;
  }

  return next;
}

// Plugins see the original sidebar layout in onDraw. Some move the divider
// and dock buttons, others append rows to the end of the session list,
// and modern plugins declare their row via amadeus.sidebar.setRow().
export function layoutSidebarNavigation(items, palette = PALETTE, pluginRows = items?.[PLUGIN_SIDEBAR_ROWS]) {
  const sidebar = items.find(item => item.id === 'box-sidebar');
  const sessions = items.find(item => item.id === 'scroll-sessions');
  if (!sidebar || !sessions) return;

  const bottom = sidebar.y + sidebar.height - 1;
  const docked = items.filter(item => item.type === 'button' &&
    item.x >= sessions.x && item.x < sidebar.x + sidebar.width - 1 &&
    item.y >= sessions.y && item.y < bottom &&
    (item.buttonSurface === 'sidebar' || item.x === sessions.x + 1));
  const appended = sessions.items.filter(item => item.type === 'button' &&
    item.y >= sessions.sessionRows && (item.buttonSurface === 'sidebar' || item.x === 1));
  const buttons = [...docked, ...appended];

  const rowMaxW = Math.max(3, (sessions.width || Math.max(6, sidebar.width - 1)) - 3);
  const builtPluginRows = [];
  if (Array.isArray(pluginRows) && pluginRows.length) {
    for (const rowSpec of pluginRows) {
      if (!rowSpec) continue;
      const rowY = buttons.length + builtPluginRows.length;
      const rowItems = layoutPluginSidebarRow(rowSpec, { y: rowY, maxWidth: rowMaxW, palette });
      if (rowItems.length) builtPluginRows.push(rowItems);
    }
  }

  const totalRows = buttons.length + builtPluginRows.length;
  if (!totalRows) return;

  // Reserve a divider and at least one dialog row even in short windows.
  const height = Math.min(MAX_NAV_ROWS, totalRows, bottom - sessions.y - 2);
  if (height < 1) return;
  const top = bottom - height;
  sessions.height = top - 1 - sessions.y;
  sidebar.dividers = sidebar.dividers.filter(row => sidebar.y + row < sessions.y);
  sidebar.dividers.push(top - 1 - sidebar.y);

  if (appended.length) {
    sessions.items = sessions.items.filter(item => !appended.includes(item));
    sessions.contentRows = sessions.sessionRows;
  }
  const navItems = buttons.map((button, y) => ({ ...normalizeNavButton(button, palette), x: 1, y }));
  for (const rowItems of builtPluginRows) {
    navItems.push(...rowItems);
  }

  const activeColor = palette?.foreground ?? PALETTE.foreground;
  const mutedColor = palette?.muted ?? PALETTE.muted;
  const dimColor = palette?.dim ?? PALETTE.dim;
  if (navItems.some(item => item.type === 'button' && item.bold && item.color === activeColor)) {
    for (const item of sessions.items) {
      if (item?.type === 'button' && typeof item.id === 'string' && item.id.startsWith('sess-') && item.bold) {
        item.bold = false;
        if (item.color === activeColor) item.color = mutedColor;
      } else if (item?.type === 'rich' && typeof item.id === 'string' && item.id.startsWith('sdot-') && Array.isArray(item.runs)) {
        for (const run of item.runs) {
          if (run?.color === activeColor) run.color = dimColor;
        }
      }
    }
  }
  for (const button of docked) items.splice(items.indexOf(button), 1);
  items.splice(items.indexOf(sessions) + 1, 0, {
    id: 'scroll-sidebar-nav', type: 'scroll', x: sessions.x, y: top,
    width: sessions.width, height, label: 'навигация', buttonSurface: 'sidebar',
    contentRows: totalRows,
    items: navItems,
  });
}
