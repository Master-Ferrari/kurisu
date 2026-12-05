import { PALETTE } from './constants.js';
import { DESKTOP_LATEST_VERSION } from './desktop-release.js';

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
  if (session.source === 'agy') {
    return state.models.find(m => m.engine === 'agy' || m.provider === 'agy')?.id || 'agy/gemini-4-neon';
  }
  return state.defaultModel || 'gpt-6.2-astra';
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

export function latestDesktopVersion(state) {
  const reported = state.me?.desktopLatestVersion;
  return compareSemver(reported, DESKTOP_LATEST_VERSION) > 0 ? reported : DESKTOP_LATEST_VERSION;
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
    const ua = String(navigator.userAgent || '').toLowerCase();
    return ua.includes('intel') ? 'darwin-x64' : 'darwin-arm64';
  }
  return 'windows';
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
