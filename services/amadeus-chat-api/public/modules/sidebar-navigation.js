import { PALETTE } from './constants.js';

const MAX_NAV_ROWS = 7;
const ACTIVE_NAV_MARKER_RE = /^[\[(]\s*[●•·◉▪]\s*(.+?)\s*[\])]$/;
const WRAPPED_NAV_LABEL_RE = /^[\[(]\s*(.+?)\s*[\])]$/;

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
// and dock buttons, others append rows to the end of the session list.
export function layoutSidebarNavigation(items, palette = PALETTE) {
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
  if (!buttons.length) return;

  // Reserve a divider and at least one dialog row even in short windows.
  const height = Math.min(MAX_NAV_ROWS, buttons.length, bottom - sessions.y - 2);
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
  const activeColor = palette?.foreground ?? PALETTE.foreground;
  const mutedColor = palette?.muted ?? PALETTE.muted;
  const dimColor = palette?.dim ?? PALETTE.dim;
  if (navItems.some(item => item.bold && item.color === activeColor)) {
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
    contentRows: buttons.length,
    items: navItems,
  });
}
