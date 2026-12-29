import { modelsForEngine, preferredModelId } from './model-selection.js';
import { PALETTE } from './constants.js';
import { DESKTOP_LATEST_VERSION } from './desktop-release.js';

// Stable sort keeps the API's recency order within each group.
export function sortSidebarSessions(sessions, isWorking) {
  const rank = s => (!s.parentKey && s.pinned ? 0 : 2) + (isWorking(s) ? 0 : 1);
  return sessions.sort((a, b) => rank(a) - rank(b));
}

export function sidebarSessionPage(total, limit = 6) {
  return {
    visible: Math.min(total, limit),
    nextLimit: total > limit ? limit + (limit === 6 ? 6 : 10) : null,
  };
}

export function sessionIndicator(session, { hasQuestion, isWorking, isWaiting, blinkOn } = {}) {
  if (hasQuestion) return { text: '?', color: PALETTE.amber, bold: true };
  const isSubchat = Boolean(session?.parentKey);
  const isMuted = isSubchat && Boolean(session?.muted);
  const isPinned = !isSubchat && Boolean(session?.pinned);
  const filled = isPinned ? '★' : isMuted ? '∙' : '●';
  const hollow = isPinned ? '☆' : isMuted ? '◦' : '○';
  const waiting = isWaiting ?? (Number(session?.activeWaitsCount || 0) > 0);
  if (isWorking || waiting) return (blinkOn ?? true)
    ? { text: filled, color: PALETTE.amber }
    : { text: hollow, color: PALETTE.amberDim };
  if (!session.unread) return { text: hollow, color: PALETTE.dim };
  return { text: filled, color: session.lastTurnStatus === 'complete' ? PALETTE.green : PALETTE.dim };
}

export function sessionModelId(session, state) {
  if (session.model) return session.model;
  const engine = session.source === 'agy' || session.engine === 'agy' ? 'agy' : session.source === 'claude' || session.engine === 'claude' ? 'claude' : 'codex';
  const id = session.nodeId || 'nd1';
  const models = state.nodeModels?.[id] || (id === 'nd1' ? state.models : null) || state.models;
  return preferredModelId(engine, modelsForEngine(models, engine));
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
  const m = Math.floor(sec / 60);
  const remSec = String(sec % 60).padStart(2, '0');
  if (m < 10) return `${m}м${remSec}с`;
  if (m < 60) return `${m}м${remSec}`;
  const h = Math.floor(m / 60);
  const remMin = String(m % 60).padStart(2, '0');
  if (h < 10) return `${h}ч${remMin}м`;
  if (h < 100) return `${h}ч${remMin}`;
  const d = Math.floor(h / 24);
  const remHr = String(h % 24).padStart(2, '0');
  if (d < 10) return `${d}д${remHr}ч`;
  return `${Math.min(99, d)}д${remHr}`;
}

export function formatCountdownCompact(fireAt, now = Date.now()) {
  const target = Number(fireAt || 0);
  if (!Number.isFinite(target) || target <= 0) return '';
  const remMs = target - Number(now || Date.now());
  if (remMs <= 0) return 'скоро';
  const sec = Math.ceil(remMs / 1000);
  if (sec < 60) return `${sec}с`;
  const m = Math.floor(sec / 60);
  const remSec = String(sec % 60).padStart(2, '0');
  if (m < 60) return `${m}м${remSec}с`;
  const h = Math.floor(m / 60);
  const remMin = String(m % 60).padStart(2, '0');
  if (h < 24) return `${h}ч${remMin}м`;
  const d = Math.floor(h / 24);
  const remHr = String(h % 24).padStart(2, '0');
  return `${d}д${remHr}ч`;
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

const MIN_MS = 60_000;
const HOUR_MS = 3600_000;
const DAY_MS = 86400_000;

const WORD_NUMBERS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, twelve: 12,
};

function formatDurationCompact(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'лимит';
  if (ms % DAY_MS === 0) return `${ms / DAY_MS}д`;
  if (ms % HOUR_MS === 0) return `${ms / HOUR_MS}ч`;
  return `${Math.max(1, Math.round(ms / MIN_MS))}м`;
}

function parseDurationFromText(text) {
  const s = String(text || '').trim().toLowerCase();
  if (!s) return 0;

  const numMatch = s.match(
    /(?:^|[^a-zа-яё0-9])(\d+)\s*[- ]?\s*(недел[а-яё]*|weeks?|w(?=$|[^a-zа-яё0-9])|сут[а-яё]*|дн[а-яё]*|день|days?|д(?=$|[^a-zа-яё0-9])|d(?=$|[^a-zа-яё0-9])|час[а-яё]*|hours?|hrs?|ч(?=$|[^a-zа-яё0-9])|h(?=$|[^a-zа-яё0-9])|мин[а-яё]*|mins?|minutes?|м(?=$|[^a-zа-яё0-9])|m(?=$|[^a-zа-яё0-9]))/
  );
  if (numMatch) {
    const n = Number(numMatch[1]);
    const u = numMatch[2];
    if (n > 0) {
      if (/^(недел|week|w)/.test(u)) return n * 7 * DAY_MS;
      if (/^(сут|дн|день|day|д|d)/.test(u)) return n * DAY_MS;
      if (/^(час|hour|hr|ч|h)/.test(u)) return n * HOUR_MS;
      if (/^(мин|min|м|m)/.test(u)) return n * MIN_MS;
    }
  }

  if (/twenty[- ]?four\s*[- ]?\s*hours?/.test(s)) return DAY_MS;
  const wordMatch = s.match(
    /\b(one|two|three|four|five|six|seven|eight|nine|ten|twelve)\s*[- ]?\s*(weeks?|days?|hours?|minutes?)\b/
  );
  if (wordMatch) {
    const n = WORD_NUMBERS[wordMatch[1]] || 0;
    const u = wordMatch[2];
    if (n > 0) {
      if (u.startsWith('week')) return n * 7 * DAY_MS;
      if (u.startsWith('day')) return n * DAY_MS;
      if (u.startsWith('hour')) return n * HOUR_MS;
      if (u.startsWith('minute')) return n * MIN_MS;
    }
  }

  if (/\b(weekly|week)\b|недел/.test(s)) return 7 * DAY_MS;
  if (/\b(daily|day)\b|сутк|день/.test(s)) return DAY_MS;
  if (/\b(hourly|hour)\b|час/.test(s)) return HOUR_MS;
  if (/\bmin(?:ute)?s?\b|мин/.test(s)) return MIN_MS;

  return 0;
}

export function parseQuotaWindow(label, windowId = '') {
  const raw = String(label || '').trim();
  const id = String(windowId || '').trim();
  const low = raw.toLowerCase();

  if (/аудио/.test(low)) {
    const dur = parseDurationFromText(low) || HOUR_MS;
    return { label: `${formatDurationCompact(dur)} аудио`, durationMs: dur };
  }
  if (/токен/.test(low)) {
    const dur = parseDurationFromText(low) || MIN_MS;
    return { label: `${formatDurationCompact(dur)} ток`, durationMs: dur };
  }
  if (/запрос/.test(low)) {
    const dur = parseDurationFromText(low) || DAY_MS;
    return { label: `${formatDurationCompact(dur)} запр`, durationMs: dur };
  }

  const dur = parseDurationFromText(id) || parseDurationFromText(low);
  if (dur > 0) {
    return { label: formatDurationCompact(dur), durationMs: dur };
  }

  return { label: (raw || 'лимит').toLowerCase(), durationMs: 0 };
}

export function formatResetCompact(ts, now = Date.now()) {
  const t = Number(ts || 0);
  if (!Number.isFinite(t) || t <= 0) return '—';
  if (t <= now) return 'скоро';
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function calcQuotaBurnRate(remainingPercent, resetAt, durationMs, now = Date.now()) {
  const dur = Number(durationMs || 0);
  const rst = Number(resetAt || 0);
  const rem = Number(remainingPercent);
  if (!Number.isFinite(dur) || dur <= 0) return null;
  if (!Number.isFinite(rst) || rst <= now) return null;
  if (!Number.isFinite(rem)) return null;

  const usedFraction = Math.max(0, Math.min(1, (100 - rem) / 100));
  const elapsedMs = dur - (rst - now);
  if (elapsedMs <= 0) return usedFraction === 0 ? 0 : null;

  return usedFraction / (elapsedMs / dur);
}

export function formatBurnRate(rate) {
  if (rate == null || !Number.isFinite(Number(rate)) || Number(rate) < 0) return '—';
  const r = Number(rate);
  if (r >= 99.5) return '>99×';
  if (r >= 9.95) return `${Math.round(r)}×`;
  return `${r.toFixed(1)}×`;
}

export function burnRateColor(rate) {
  if (rate == null || !Number.isFinite(Number(rate)) || Number(rate) < 0) return PALETTE.dim;
  const r = Number(rate);
  const rounded = r >= 9.95 ? Math.round(r) : Math.round(r * 10) / 10;
  if (rounded <= 0) return PALETTE.dim;
  if (rounded <= 1.0) return PALETTE.green;
  if (rounded <= 1.5) return PALETTE.amber;
  return PALETTE.negative;
}

const QUOTA_PACE_HORIZON_FRACTION = 2 / 7;

export function calcQuotaBudget(remainingPercent, resetAt, durationMs, now = Date.now()) {
  const dur = Number(durationMs || 0);
  const rst = Number(resetAt || 0);
  const rem = Number(remainingPercent);
  if (!Number.isFinite(dur) || dur <= 0) return null;
  if (!Number.isFinite(rst) || rst <= now) return null;
  if (!Number.isFinite(rem)) return null;

  const remPct = Math.max(0, Math.min(100, rem));
  const remMs = Math.min(dur, rst - now);
  const timeLeftFraction = remMs / dur;
  const remFraction = remPct / 100;
  const ratio = remFraction / timeLeftFraction;
  const horizonFraction = Math.min(timeLeftFraction, QUOTA_PACE_HORIZON_FRACTION);
  const horizonRem = remFraction - (timeLeftFraction - horizonFraction);
  const pace = horizonRem > 0 ? horizonFraction / horizonRem : Infinity;

  let unitMs = 1000;
  let unit = 'с';
  if (dur > DAY_MS) {
    unitMs = DAY_MS;
    unit = 'д';
  } else if (dur > HOUR_MS) {
    unitMs = HOUR_MS;
    unit = 'ч';
  } else if (dur > MIN_MS) {
    unitMs = MIN_MS;
    unit = 'м';
  }

  const perUnit = remPct / (remMs / unitMs);
  return { perUnit, unit, ratio, pace, timeLeftFraction, horizonFraction, horizonRem };
}

export function formatQuotaBudget(budget) {
  const raw = budget && typeof budget === 'object' ? budget.pace : budget;
  if (raw == null || raw === '' || Number.isNaN(Number(raw)) || Number(raw) < 0) {
    return '—';
  }
  const r = Number(raw);
  if (!Number.isFinite(r) || r >= 99.5) return '>99×';
  if (r >= 9.95) return `${Math.round(r)}×`;
  return `${r.toFixed(1)}×`;
}

export function quotaBudgetColor(budget) {
  const raw = budget && typeof budget === 'object' ? budget.pace : budget;
  if (raw == null || raw === '' || Number.isNaN(Number(raw)) || Number(raw) < 0) {
    return PALETTE.dim;
  }
  const r = Number(raw);
  if (!Number.isFinite(r)) return PALETTE.negative;
  const rounded = r >= 9.95 ? Math.round(r) : Math.round(r * 10) / 10;
  if (rounded <= 1.1) return PALETTE.green;
  if (rounded <= 2.0) return PALETTE.amber;
  return PALETTE.negative;
}

export function formatAgyGroup(group) {
  return String(group || '')
    .trim()
    .replace(/\s+models?\s*$/i, '')
    .replace(/\s+and\s+/gi, ' / ')
    .trim()
    .toLowerCase();
}

export function localizeWindowLabel(label) {
  return parseQuotaWindow(label).label;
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
  const live = String(state?.desktopLatestVersion || state?.me?.desktopLatestVersion || '').trim();
  return live || DESKTOP_LATEST_VERSION;
}

export function isDesktopOutdated(state, isNative) {
  if (!isNative) return false;
  const latest = latestDesktopVersion(state);
  if (!state.me) return false;
  const current = String(state.desktopVersion || '').trim();
  if (!current) return true; // Legacy .exe/.dmg without GetAppVersion()
  return compareSemver(current, latest) < 0;
}

export function compareCoreVersion(a, b) {
  const sa = String(a ?? '').trim().replace(/^[v/]+/i, '');
  const sb = String(b ?? '').trim().replace(/^[v/]+/i, '');
  const aInt = /^\d+$/.test(sa);
  const bInt = /^\d+$/.test(sb);
  if (aInt && bInt) return Number(sa) - Number(sb);
  if (aInt !== bInt) return aInt ? 1 : -1;
  return compareSemver(sa, sb);
}

export function formatClientVersion(clientVersion, webVersion = '') {
  const cli = String(clientVersion ?? '').trim().replace(/^v/i, '');
  const web = String(webVersion ?? '').trim().replace(/^[v/]+/i, '');
  if (!cli) return web;
  return web ? `${cli}/${web}` : cli;
}

export function parseWebReleaseInfo(source) {
  const txt = String(source || '');
  const webMatch = txt.match(/WEB_VERSION\s*=\s*(\d+)/) || txt.match(/WEB_REVISION\s*=\s*(\d+)/);
  const verMatch = txt.match(/OFFICIAL_CLIENT_VERSION\s*=\s*["']([^"']+)["']/);
  const verStr = verMatch ? verMatch[1].trim() : '';
  const webVer = webMatch
    ? parseInt(webMatch[1], 10)
    : (/^\d+$/.test(verStr) ? parseInt(verStr, 10) : 0);
  return {
    webVersion: webVer,
    revision: webVer,
    version: verStr || (webVer ? String(webVer) : ''),
  };
}

export function isWebUiOutdated(state, currentWebVersion = 0, legacyVersion = '') {
  const latestWeb = Number(state?.webLatestVersion || state?.webLatestRevision || 0);
  const curWeb = typeof currentWebVersion === 'number'
    ? currentWebVersion
    : (/^\d+$/.test(String(currentWebVersion || '').trim()) ? parseInt(String(currentWebVersion).trim(), 10) : 0);
  if (latestWeb > 0 && curWeb > 0 && latestWeb > curWeb) {
    return true;
  }
  const latestVer = String(state?.webLatestVersion || '').trim();
  const currentVersion = String(
    legacyVersion || (typeof currentWebVersion === 'string' ? currentWebVersion : '')
  ).trim();
  if (latestVer && currentVersion && compareCoreVersion(latestVer, currentVersion) > 0) {
    return true;
  }
  return false;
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

export function resolveSidebarMetaColumns({ innerW = 0, wsTagWidth = 0, nodeWidth = 0, hasAnyTg = false } = {}) {
  const width = Number(innerW) || 0;
  const wsW = Math.max(0, Number(wsTagWidth) || 0);
  const nodeW = Math.max(0, Number(nodeWidth) || 0);
  const dateColW = 5; // "HH:MM" or "DD.MM"
  const engColW = 3 + (hasAnyTg ? 3 : 0);
  const showDate = width >= 24;
  const showEngTag = showDate && width >= 27 + engColW;
  const showWsTag = showEngTag && wsW > 0 && width >= 32 + engColW + wsW;
  const wsPartW = showWsTag ? wsW + 1 : 0;
  const showNodeTag = (wsW > 0 ? showWsTag : showEngTag) && nodeW > 0 && width >= 36 + engColW + wsPartW + nodeW;
  const tagColW = (showEngTag ? engColW : 0) + wsPartW + (showNodeTag ? nodeW + 1 : 0);
  const rightColW = tagColW + (tagColW && showDate ? 1 : 0) + (showDate ? dateColW : 0);
  return { dateColW, engColW, showDate, showEngTag, showWsTag, showNodeTag, tagColW, rightColW };
}

export const MESSAGE_BUBBLE_MIN_COMFORT_COLS = 64;
export const MESSAGE_BUBBLE_WIDTH_RATIO = 0.7;
export const MESSAGE_BUBBLE_MAX_COLS = 100;
export const MESSAGE_TRACK_MAX_COLS = 180;
export const SYSTEM_MESSAGE_WIDTH_RATIO = 0.72;
export const SYSTEM_MESSAGE_MAX_COLS = 64;

// Caps the horizontal track of the dialog feed at MESSAGE_TRACK_MAX_COLS and centers it
// when innerW exceeds the cap so left/right bubbles stop drifting apart on ultrawide screens.
export function resolveMessageTrackLayout(innerW) {
  const w = Math.max(20, Math.floor(Number(innerW) || 0));
  const trackW = Math.min(w, MESSAGE_TRACK_MAX_COLS);
  const offsetX = Math.max(0, Math.floor((w - trackW) / 2));
  return { trackW, offsetX };
}

// Standard typographic clamp: min(available, clamp(MIN_COMFORT, 70% of trackW, MAX_COLS)).
// Narrow viewports use available width (with a small leading gap for right-aligned user bubbles),
// medium viewports settle around 70%, and wide screens cap at 100 cols within the centered track.
export function resolveMessageBubbleBodyWidth(innerW, { alignRight = false } = {}) {
  const { trackW: w } = resolveMessageTrackLayout(innerW);
  const contentW = Math.max(20, w - 3);
  const rightRailX = Math.max(4, w - 2);
  const fullAvailW = alignRight ? Math.max(12, rightRailX - 2) : Math.max(12, contentW - 2);
  const narrowAvailW =
    alignRight && fullAvailW > 25
      ? Math.max(25, fullAvailW - Math.max(6, Math.floor(w * 0.15)))
      : fullAvailW;
  const clampedTarget = Math.max(
    MESSAGE_BUBBLE_MIN_COMFORT_COLS,
    Math.min(MESSAGE_BUBBLE_MAX_COLS, Math.floor(w * MESSAGE_BUBBLE_WIDTH_RATIO))
  );
  return Math.max(12, Math.min(narrowAvailW, clampedTarget));
}

// Maximum outer frame width for centered system cards: always narrower than regular
// message bubbles while staying readable on narrow viewports and capped on wide screens.
export function resolveSystemMessageMaxWidth(innerW) {
  const { trackW } = resolveMessageTrackLayout(innerW);
  const normalFrameW = resolveMessageBubbleBodyWidth(trackW, { alignRight: false }) + 2;
  const availW = Math.max(18, trackW - 2);
  const ratioTarget = Math.floor(normalFrameW * SYSTEM_MESSAGE_WIDTH_RATIO);
  const narrowerCap = Math.max(18, normalFrameW - 2);
  const target = Math.min(SYSTEM_MESSAGE_MAX_COLS, Math.max(18, ratioTarget));
  return Math.max(18, Math.min(availW, narrowerCap, target));
}
