import { modelsForEngine, preferredModelId } from './model-selection.js';
import { PALETTE } from './constants.js';
import { DESKTOP_LATEST_VERSION } from './desktop-release.js';

// Stable sort keeps the API's recency order within each group.
export function sortSidebarSessions(sessions, isWorking) {
  const rank = s => (s.pinned ? 0 : 2) + (isWorking(s) ? 0 : 1);
  return sessions.sort((a, b) => rank(a) - rank(b));
}

export function sidebarSessionPage(total, limit = 6) {
  return {
    visible: Math.min(total, limit),
    nextLimit: total > limit ? limit + (limit === 6 ? 6 : 10) : null,
  };
}

export function sessionIndicator(session, { hasQuestion, isWorking, blinkOn } = {}) {
  if (hasQuestion) return { text: '?', color: PALETTE.amber, bold: true };
  const filled = session.pinned ? '★' : '●';
  const hollow = session.pinned ? '☆' : '○';
  if (isWorking) return blinkOn
    ? { text: filled, color: PALETTE.amber }
    : { text: hollow, color: PALETTE.amberDim };
  if (!session.unread) return { text: hollow, color: PALETTE.dim };
  return { text: filled, color: session.lastTurnStatus === 'complete' ? PALETTE.green : PALETTE.dim };
}

export function sessionModelId(session, state) {
  if (session.model) return session.model;
  const engine = session.source === 'agy' || session.engine === 'agy' ? 'agy' : 'codex';
  return preferredModelId(engine, modelsForEngine(state.models, engine));
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatShortTime(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
  } catch {
    return '';
  }
}

export function formatElapsed(startedAt, finishedAt = 0) {
  const s = Number(startedAt || 0);
  if (!s) return '';
  const end = Number(finishedAt || 0) || Date.now();
  const sec = Math.max(0, Math.floor((end - s) / 1000));
  if (sec < 60) return `${sec}с`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}м ${String(sec % 60).padStart(2, '0')}с`;
  const h = Math.floor(m / 60);
  return `${h}ч ${String(m % 60).padStart(2, '0')}м`;
}

export function formatElapsedCompact(startedAt, finishedAt = 0) {
  const s = Number(startedAt || 0);
  if (!s) return '';
  const end = Number(finishedAt || 0) || Date.now();
  const sec = Math.max(0, Math.floor((end - s) / 1000));
  if (sec < 60) return `${sec}с`;
  const m = Math.floor(sec / 60);
  if (m < 10) return `${m}м${String(sec % 60).padStart(2, '0')}с`;
  if (m < 60) return `${m}м`;
  const h = Math.floor(m / 60);
  return `${h}ч${String(m % 60).padStart(2, '0')}м`;
}

export function formatTokensShort(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

export function formatDateTimeFull(ts) {
  if (!ts) return '—';
  try {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '—';
  }
}

export function formatResetInfo(ts) {
  if (!ts) return '';
  const diff = Number(ts) - Date.now();
  if (!Number.isFinite(diff) || diff <= 0) return 'скоро сброс';
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `сброс через ${mins}м`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hrs < 48) return `сброс через ${hrs}ч ${remM}м`;
  return `сброс ${formatDateTimeFull(ts)}`;
}

export function quotaColor(remainingPct) {
  if (remainingPct <= 10) return PALETTE.negative;
  if (remainingPct <= 30) return PALETTE.amber;
  return PALETTE.green;
}

export function quotaBar(remainingPct, width = 16) {
  const clamped = Math.max(0, Math.min(100, Number(remainingPct || 0)));
  const filled = Math.round((clamped / 100) * width);
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}

export function localizeWindowLabel(label) {
  const s = String(label || '').trim();
  if (/^5h$/i.test(s)) return '5 часов';
  if (/^week$/i.test(s) || /^weekly$/i.test(s) || /^7d$/i.test(s)) return 'неделя';
  if (/^day$/i.test(s) || /^daily$/i.test(s) || /^24h$/i.test(s)) return 'сутки';
  return s || 'лимит';
}

export function compareSemver(a, b) {
  const pa = String(a || '').trim().replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').trim().replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da < db) return -1;
    if (da > db) return 1;
  }
  return 0;
}

export function parseDesktopReleaseVersion(source) {
  const m = String(source || '').match(/DESKTOP_LATEST_VERSION\s*=\s*["']([^"']+)["']/);
  return m ? m[1].trim() : '';
}

export function latestDesktopVersion(state) {
  let best = DESKTOP_LATEST_VERSION;
  for (const candidate of [state.me?.desktopLatestVersion, state.desktopLatestVersion]) {
    if (candidate && compareSemver(candidate, best) > 0) best = candidate;
  }
  return best;
}

export function isDesktopOutdated(state, isNative) {
  if (!isNative) return false;
  const latest = latestDesktopVersion(state);
  if (!state.me) return false;
  const current = String(state.desktopVersion || '').trim();
  if (!current) return true; // Legacy .exe/.dmg without GetAppVersion()
  return compareSemver(current, latest) < 0;
}

export function detectDesktopPlatform(state) {
  const p = String(state.platform || '').toLowerCase();
  if (p.includes('darwin') || p.includes('mac')) {
    const ua = String(typeof navigator !== 'undefined' ? navigator.userAgent || '' : '').toLowerCase();
    return ua.includes('intel') ? 'darwin-x64' : 'darwin-arm64';
  }
  return 'windows';
}

export function formatSelfUpdateStatus(upd, barWidth = 18) {
  if (!upd || typeof upd !== 'object') return '';
  const stage = String(upd.stage || '').trim();
  const msg = String(upd.message || '').trim();
  if (stage === 'error') return msg || 'ошибка обновления';
  if (stage === 'restarting') return `${quotaBar(100, barWidth)} 100% · ${msg || 'перезапуск Amadeus…'}`;
  if (stage === 'installing') return `${quotaBar(100, barWidth)} 100% · ${msg || 'установка обновления…'}`;
  if (stage === 'verifying') return `${quotaBar(100, barWidth)} 100% · ${msg || 'проверка файла…'}`;
  const total = Number(upd.total || 0);
  const downloaded = Number(upd.downloaded || 0);
  if (total > 0) {
    const rawPct = Number.isFinite(Number(upd.percent)) && Number(upd.percent) > 0
      ? Math.round(Number(upd.percent))
      : Math.round((downloaded / total) * 100);
    const pct = Math.max(0, Math.min(100, rawPct));
    const fmtMb = (b) => `${(Math.max(0, b) / (1024 * 1024)).toFixed(1)} мб`;
    return `${quotaBar(pct, barWidth)} ${pct}% · ${fmtMb(downloaded)} / ${fmtMb(total)}`;
  }
  if (downloaded > 0) {
    return `скачивание · ${(downloaded / (1024 * 1024)).toFixed(1)} мб…`;
  }
  return msg || 'подготовка загрузки…';
}

export function getDeviceDisplayName(state) {
  const fromMount = String(state.pcMount?.deviceLabel || '').trim();
  if (fromMount) return fromMount;
  const fromFolder = String(state.me?.folder?.deviceLabel || '').trim();
  if (fromFolder) return fromFolder;
  const fromDevices = String(state.me?.devices?.[0]?.label || '').trim();
  if (fromDevices) return fromDevices;
  const fromActive = String(state.me?.activeDevices?.[0]?.label || '').trim();
  if (fromActive) return fromActive;
  const fromPaired = String(state.me?.pairedDevices?.[0]?.label || '').trim();
  if (fromPaired) return fromPaired;
  return state.platform === 'darwin' ? 'mac' : 'ПК';
}

export const HEADER_CONTEXT_INTERVAL_MS = 3 * 60 * 1000;
export const HEADER_CONTEXT_WARN_TOKENS = 180_000;
export const HEADER_CONTEXT_DANGER_TOKENS = 320_000;

export function headerContextColor(used) {
  const n = Number(used || 0);
  if (!Number.isFinite(n)) return PALETTE.muted;
  if (n > HEADER_CONTEXT_DANGER_TOKENS) return PALETTE.negative;
  if (n > HEADER_CONTEXT_WARN_TOKENS) return PALETTE.amber;
  return PALETTE.muted;
}

export function formatHeaderContext(usage, { availWidth = 0, titleWidth = 0, readOnly = false, measure = null } = {}) {
  if (!usage || !Number.isFinite(usage.contextUsed) || usage.contextUsed < 0) return null;
  const used = usage.contextUsed;
  const lim = Number(usage.contextLimit || 0);
  const pct = lim > 0 ? Math.min(100, Math.round((used / lim) * 100)) : 0;
  const usedStr = formatTokensShort(used);
  const limStr = lim > 0 ? formatTokensShort(lim) : '';
  const widthOf = typeof measure === 'function' ? measure : (str) => [...String(str ?? '')].length;
  const roExtra = readOnly ? 6 : 0;
  const baseTitle = Math.max(1, Number(titleWidth || 0));
  const candidates = lim > 0
    ? [
        { text: `контекст: ${usedStr}/${limStr} · ${pct}%`, minTitle: Math.min(baseTitle, 16) + roExtra },
        { text: `${usedStr}/${limStr} · ${pct}%`, minTitle: Math.min(baseTitle, 14) + roExtra },
        { text: `${usedStr} · ${pct}%`, minTitle: Math.min(baseTitle, 12) + roExtra },
      ]
    : [
        { text: `контекст: ${usedStr} ток.`, minTitle: Math.min(baseTitle, 16) + roExtra },
        { text: `${usedStr} ток.`, minTitle: Math.min(baseTitle, 12) + roExtra },
      ];
  for (const cand of candidates) {
    const width = widthOf(cand.text);
    // Keep 2 spaces between title and context + 2 spaces before (···).
    if (availWidth - width - 4 >= cand.minTitle) {
      return { text: cand.text, width, pct, used, color: headerContextColor(used) };
    }
  }
  return null;
}

export function createHeaderContextTracker({ intervalMs = HEADER_CONTEXT_INTERVAL_MS } = {}) {
  const entries = new Map();

  function alignedSyncAt(startedAt, now) {
    const start = Number(startedAt || 0);
    if (!start || start >= now) return now;
    const elapsed = now - start;
    return now - (elapsed % intervalMs);
  }

  function sync(session, { working = false, force = false, startedAt = 0, now = Date.now() } = {}) {
    if (!session?.key) return false;
    const liveUsed = !session.engineThreadId && !working
      ? 0
      : Number.isFinite(session.contextUsed) && session.contextUsed >= 0
        ? session.contextUsed
        : null;
    const liveLimit = Number(session.contextLimit || 0);
    const runStart = Number(startedAt || session.activeRunStartedAt || 0);
    const prev = entries.get(session.key);

    if (!prev) {
      entries.set(session.key, {
        contextUsed: liveUsed,
        contextLimit: liveLimit,
        lastRunSyncAt: working ? alignedSyncAt(runStart, now) : 0,
        wasWorking: working,
      });
      return liveUsed !== null;
    }

    if (!prev.wasWorking && working) {
      prev.wasWorking = true;
      prev.lastRunSyncAt = alignedSyncAt(runStart, now);
      if (force && liveUsed !== null && (prev.contextUsed !== liveUsed || prev.contextLimit !== liveLimit)) {
        prev.contextUsed = liveUsed;
        prev.contextLimit = liveLimit;
        return true;
      }
      return false;
    }

    if (working && !force) {
      if (now - prev.lastRunSyncAt < intervalMs) return false;
      prev.lastRunSyncAt = now;
      if (liveUsed !== null && (prev.contextUsed !== liveUsed || prev.contextLimit !== liveLimit)) {
        prev.contextUsed = liveUsed;
        prev.contextLimit = liveLimit;
        return true;
      }
      return false;
    }

    prev.wasWorking = working;
    prev.lastRunSyncAt = working ? now : 0;
    if (liveUsed !== null && (prev.contextUsed !== liveUsed || prev.contextLimit !== liveLimit)) {
      prev.contextUsed = liveUsed;
      prev.contextLimit = liveLimit;
      return true;
    }
    return false;
  }

  function get(sessionKey) {
    const entry = entries.get(sessionKey);
    if (!entry || !Number.isFinite(entry.contextUsed)) return null;
    return { contextUsed: entry.contextUsed, contextLimit: entry.contextLimit };
  }

  function nextDueAt(workingKeys, now = Date.now()) {
    let earliest = Infinity;
    for (const key of workingKeys) {
      const entry = entries.get(key);
      if (!entry || !entry.wasWorking) continue;
      const due = (entry.lastRunSyncAt || now) + intervalMs;
      if (due < earliest) earliest = due;
    }
    return Number.isFinite(earliest) ? earliest : null;
  }

  function prune(validKeys) {
    for (const key of entries.keys()) {
      if (!validKeys.has(key)) entries.delete(key);
    }
  }

  function clear() {
    entries.clear();
  }

  return { sync, get, nextDueAt, prune, clear };
}

export function buildStepsDividerItems({ idx, y, innerW, color, toggle = null, measure = null }) {
  const widthOf = typeof measure === 'function' ? measure : (s) => [...String(s ?? '')].length;
  const edge = 1;
  const available = Math.max(1, innerW - 2);
  const items = [];
  let x = edge;
  const place = (part, col = color) => {
    const width = widthOf(part.text);
    items.push({ ...part, color: col, hoverColor: col, width, x, y });
    x += width;
  };
  place({ id: `mst-dl-${idx}`, type: 'text', text: '├─' });
  if (toggle) {
    place(toggle);
  }
  const used = x - edge;
  const target = Math.min(available, Math.max(used + 6, 28));
  const fill = Math.max(0, target - used);
  if (fill > 0) place({ id: `mst-df-${idx}`, type: 'text', text: '─'.repeat(fill) });
  return { items, nextY: y + 1 };
}

export function formatNotificationTitle({ sessionKey = '', sessions = [], projects = [], fallback = '' } = {}) {
  const key = String(sessionKey || '').trim();
  const sess = key && Array.isArray(sessions) ? sessions.find((s) => s?.key === key) : null;
  const projectId = String(sess?.projectId || '').trim();
  const proj = projectId && projectId !== '__ungrouped__' && Array.isArray(projects)
    ? projects.find((p) => p?.id === projectId)
    : null;
  const projectName = String(proj?.name || '').replace(/\s+/g, ' ').trim();
  if (projectName) return `Amadeus · ${projectName}`;
  const dialogTitle = String(sess?.title || '').replace(/\s+/g, ' ').trim();
  if (dialogTitle) return `Amadeus · ${dialogTitle}`;
  const fb = String(fallback || '').replace(/\s+/g, ' ').trim();
  return fb ? `Amadeus · ${fb}` : 'Amadeus';
}
