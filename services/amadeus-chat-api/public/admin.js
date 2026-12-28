import { FrameMono, textWidth, fitText, wrapWords } from '/app/framemono/index.js';
import {
  CELL_H,
  CELL_W,
  DEFAULT_FONT_SIZE,
  FONT_FAMILY_PREF_KEY,
  FONT_SIZE,
  FONT_SIZES,
  MONO_FONTS,
  THEMES,
  THEME_PREF_KEY,
} from '/app/modules/constants.js';
import {
  NODE_STATS_USER_COLORS,
  buildLimitChartPlot as buildSharedLimitChartPlot,
  nodeChartEngines,
  poolDisplayLabel,
} from '/app/modules/limit-chart.js?v=1.0.2';
import { formatDownloadProgressNotice, saveBlobNative } from '/app/modules/native-download.js';
import { ROUTING_TAB_ID, createRoutingState, buildRoutingTabItems } from '/app/modules/admin-routing.js';

function loadAdminPref(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

const ADMIN_FONT_SIZE_PREF_KEY = 'amadeus.admin.fontSize';
const DEFAULT_ADMIN_FONT_SIZE =
  FONT_SIZES[Math.min(FONT_SIZES.length - 1, Math.max(0, FONT_SIZES.indexOf(DEFAULT_FONT_SIZE)) + 1)] || 15;
const MAX_COLS = 108;
const MAX_ROWS = 52;

function saveAdminPref(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {}
}

function getCellMetrics(fontSize) {
  return fontSize === FONT_SIZE
    ? { cellWidth: CELL_W, cellHeight: CELL_H, fontSize: FONT_SIZE }
    : {
        cellWidth: Math.max(6, Math.round((CELL_W * fontSize) / FONT_SIZE)),
        cellHeight: Math.max(10, Math.round((CELL_H * fontSize) / FONT_SIZE)),
        fontSize,
      };
}

const initialFontSize = (() => {
  const saved = loadAdminPref(ADMIN_FONT_SIZE_PREF_KEY, null);
  if (saved !== null) {
    const n = Number(saved);
    if (FONT_SIZES.includes(n)) return n;
  }
  return DEFAULT_ADMIN_FONT_SIZE;
})();

const activeFontObj = (() => {
  const saved = loadAdminPref(FONT_FAMILY_PREF_KEY, MONO_FONTS[0].id);
  return MONO_FONTS.find((f) => f.id === saved) || MONO_FONTS[0];
})();

const activeFontFamily =
  !activeFontObj || activeFontObj.id === 'pt-mono'
    ? '"PT Mono", monospace'
    : `"${activeFontObj.family}", "PT Mono", monospace`;

let cellMetrics = getCellMetrics(initialFontSize);

const themeId = loadAdminPref(THEME_PREF_KEY, 'amadeus');
const colors = (THEMES.find(t => t.id === themeId) || THEMES[0]).palette;
const PALETTE = { ...colors, positive: colors.green };
document.documentElement.style.setProperty('--app-bg', PALETTE.background);
document.documentElement.style.setProperty('--app-fg', PALETTE.foreground);

const state = {
  cols: 108,
  rows: 42,
  fontSize: initialFontSize,
  loading: true,
  authChecking: true,
  authed: false,
  me: null,
  users: [],
  accessRequests: [],
  managed: [],
  managedWorkspaces: [],
  panels: {},
  coreDefaults: {
    exec: false,
    quotaMb: 2048,
    limits: { enabled: false, codexMax: 1900, agyMax: 1900, claudeMax: 1900, restrictModels: false, allowExpensive: true },
  },
  tab: null,
  panel: null,
  summary: { totalAllowed: 0, totalAdmins: 0, totalExec: 0, totalTokens: 0, totalMessages: 0, totalSessions: 0, activeDialogs: 0, activeByEngine: { codex: 0, agy: 0, claude: 0 }, activeByNode: {} },
  sortBy: 'active', // 'active' | 'tokens' | 'rights'
  filterBy: 'all',
  nodeSortBy: 'access', // 'access' | 'name' (used for non-admin node owners)
  nodeFilterBy: 'all', // 'all' | 'granted'
  search: '',
  loginMode: 'tg',  // 'tg' | 'token'
  loginStep: 'target', // 'target' | 'code'
  loginTarget: '',
  loginDisplay: '',
  loginCode: '',
  loginToken: '',
  loginBusy: false,
  loginError: '',
  loginInfo: '',
  loginCanRequestAccess: false,
  loginAccessSent: false,
  notice: '',
  noticeTimer: null,
  modal: null,
  routing: createRoutingState(),
};

function computeGridSize() {
  return {
    cols: Math.max(32, Math.min(MAX_COLS, Math.floor(window.innerWidth / cellMetrics.cellWidth))),
    rows: Math.max(22, Math.min(MAX_ROWS, Math.floor(window.innerHeight / cellMetrics.cellHeight))),
  };
}

const initialSize = computeGridSize();
state.cols = initialSize.cols;
state.rows = initialSize.rows;

const surfaceEl = document.querySelector('#surface');
let outerScrim = null;
if (surfaceEl && typeof document.createElement === 'function') {
  outerScrim = document.createElement('div');
  Object.assign(outerScrim.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '1',
    background: PALETTE.scrim || 'rgba(12,8,22,0.72)',
    display: 'none',
    pointerEvents: 'auto',
  });
  outerScrim.addEventListener('pointerdown', (e) => {
    if (e.target === outerScrim && state.modal) {
      state.modal = null;
      draw();
    }
  });
  surfaceEl.append(outerScrim);
}

const frame = new FrameMono({
  columns: state.cols,
  rows: state.rows,
  cellWidth: cellMetrics.cellWidth,
  cellHeight: cellMetrics.cellHeight,
  fontSize: cellMetrics.fontSize,
  fontFamily: activeFontFamily,
  palette: {
    ...PALETTE,
    surface: PALETTE.background,
    overlayBg: PALETTE.background,
    hoverBg: PALETTE.background,
  },
  label: 'Kurisu · управление',
}).mount(surfaceEl);

if (frame?.element?.style) {
  Object.assign(frame.element.style, {
    position: 'relative',
    zIndex: '2',
    background: PALETTE.background,
  });
}

function applyFontSize(nextSize) {
  const clamped = FONT_SIZES.includes(nextSize)
    ? nextSize
    : FONT_SIZES.reduce((best, s) => (Math.abs(s - nextSize) < Math.abs(best - nextSize) ? s : best), DEFAULT_ADMIN_FONT_SIZE);
  if (clamped === state.fontSize) return;
  state.fontSize = clamped;
  saveAdminPref(ADMIN_FONT_SIZE_PREF_KEY, clamped);
  cellMetrics = getCellMetrics(clamped);
  const next = computeGridSize();
  state.cols = next.cols;
  state.rows = next.rows;
  frame.setMetricsAndGrid(cellMetrics, state.cols, state.rows);
  draw();
}

function stepFontSize(delta) {
  const idx = FONT_SIZES.indexOf(state.fontSize);
  const curIdx = idx >= 0 ? idx : FONT_SIZES.indexOf(DEFAULT_ADMIN_FONT_SIZE);
  const nextIdx = Math.max(0, Math.min(FONT_SIZES.length - 1, curIdx + delta));
  applyFontSize(FONT_SIZES[nextIdx]);
}

function showNotice(msg, ms = 3800) {
  state.notice = String(msg || '');
  clearTimeout(state.noticeTimer);
  if (state.notice) {
    state.noticeTimer = setTimeout(() => {
      state.notice = '';
      draw();
    }, ms);
  }
  draw();
}

window.__amadeusDownloadEvent = (ev) => {
  const msg = formatDownloadProgressNotice(ev);
  if (!msg) return;
  const ttl = ev?.stage === 'downloading' ? 6000 : ev?.stage === 'error' ? 5000 : 4000;
  showNotice(msg, ttl);
};

function formatTokens(n) {
  const v = Number(n || 0);
  if (!v) return '0';
  if (v >= 1_000_000_000) return (v / 1_000_000_000).toFixed(2) + 'B';
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + 'M';
  if (v >= 1_000) return (v / 1_000).toFixed(1) + 'K';
  return String(v);
}

function formatDateTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return (
    d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' }) +
    ' ' +
    d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  );
}

const ADMIN_BASE = location.pathname.startsWith('/app/admin') ? '/app/admin' : '/admin';

async function api(url, opts = {}) {
  const fullUrl = url.startsWith('/admin/') ? ADMIN_BASE + url.slice('/admin'.length) : url;
  const res = await fetch(fullUrl, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function loadUsers(forceRefresh = false) {
  state.loading = true;
  draw();
  try {
    const me = await api('/admin/api/check');
    const isAdmin = Boolean(me.admin || me.isAdmin);
    const ownsNode = Boolean(me.nodeOwner || me.ownsNode);
    const ownsWorkspace = Boolean(me.ownsWorkspace || me.workspaceOwner);
    const limited = !isAdmin && (ownsNode || ownsWorkspace);
    const [data, managed, managedWs] = await Promise.all([
      limited ? {} : api('/admin/api/users'),
      (isAdmin || ownsNode) ? accessApi({ action: 'list' }).catch(() => ({ nodes: [] })) : { nodes: [] },
      (isAdmin || ownsWorkspace) ? workspaceAccessApi({ action: 'list' }).catch(() => ({ workspaces: [] })) : { workspaces: [] },
    ]);
    state.managed = managed.nodes || [];
    state.managedWorkspaces = Array.isArray(managedWs?.workspaces) ? managedWs.workspaces : [];
    state.authed = true;
    state.me = { ...me, ...data.me, admin: isAdmin, nodeOwner: ownsNode, ownsWorkspace };
    state.users = data.users || [];
    state.accessRequests = Array.isArray(data.accessRequests) ? data.accessRequests : [];
    state.summary = data.summary || state.summary;
    if (data.userDefaults) state.coreDefaults = data.userDefaults;
    if (forceRefresh) state.panels = {};
    const current = state.managed.find(n => n.id === state.tab) || getManagedWorkspaces().find(w => w.id === state.tab);
    await selectTab(current?.id ?? (limited ? (state.managed[0]?.id ?? getManagedWorkspaces()[0]?.id ?? null) : null), { refresh: Boolean(forceRefresh) });
    state.loginError = '';
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      state.authed = false;
      state.modal = null;
      if (err.status === 403) state.loginError = 'нет доступа к панели управления';
    } else {
      showNotice('ошибка загрузки: ' + err.message);
    }
  } finally {
    state.loading = false;
    draw();
  }
}

async function requestAdminCode() {
  const target = state.loginTarget.trim();
  if (!target) {
    state.loginError = 'введи логин Telegram';
    state.loginCanRequestAccess = false;
    state.loginInfo = '';
    draw();
    setTimeout(() => frame.focus('lg-target'), 0);
    return;
  }
  state.loginBusy = true;
  state.loginError = '';
  state.loginInfo = '';
  state.loginCanRequestAccess = false;
  state.loginAccessSent = false;
  draw();
  try {
    const res = await api('/admin/auth/request-code', {
      method: 'POST',
      body: JSON.stringify({ target }),
    });
    state.loginStep = 'code';
    state.loginDisplay = res.display || target;
    state.loginCode = '';
    state.loginError = '';
    state.loginInfo = '';
    state.loginBusy = false;
    draw();
    setTimeout(() => frame.focus('lg-code'), 0);
  } catch (err) {
    state.loginBusy = false;
    state.loginError = err.message || 'ошибка проверки логина';
    state.loginCanRequestAccess = Boolean(err?.data?.canRequestAccess);
    draw();
    setTimeout(() => frame.focus('lg-target'), 0);
  }
}

async function requestAdminAccess() {
  const target = state.loginTarget.trim();
  if (!target || state.loginBusy) return;
  state.loginBusy = true;
  state.loginError = '';
  draw();
  try {
    const res = await api('/admin/auth/request-access', {
      method: 'POST',
      body: JSON.stringify({ target }),
    });
    state.loginBusy = false;
    if (res.alreadyAllowed) {
      state.loginCanRequestAccess = false;
      state.loginInfo = res.message || 'права уже есть — запроси код входа!';
    } else {
      state.loginAccessSent = true;
      state.loginCanRequestAccess = false;
      state.loginInfo = res.message || 'запрос отправлен админам в Telegram.';
    }
    draw();
  } catch (err) {
    state.loginBusy = false;
    state.loginError = err.message || 'не удалось отправить запрос админам';
    draw();
  }
}

async function verifyAdminCode() {
  const target = state.loginTarget.trim();
  const code = state.loginCode.trim();
  if (!code) {
    state.loginError = 'введи код из Telegram';
    draw();
    setTimeout(() => frame.focus('lg-code'), 0);
    return;
  }
  state.loginBusy = true;
  state.loginError = '';
  state.loginInfo = '';
  draw();
  try {
    await api('/admin/auth/verify-code', {
      method: 'POST',
      body: JSON.stringify({ target, code }),
    });
    state.loginCode = '';
    state.loginStep = 'target';
    state.loginBusy = false;
    await loadUsers();
  } catch (err) {
    state.loginBusy = false;
    state.loginError = err.message || 'неверный код';
    draw();
    setTimeout(() => frame.focus('lg-code'), 0);
  }
}

async function loginByToken() {
  const token = state.loginToken.trim();
  if (!token) {
    state.loginError = 'введи токен администратора';
    draw();
    return;
  }
  state.loginBusy = true;
  state.loginError = '';
  draw();
  try {
    await api('/admin/auth/login-token', { method: 'POST', body: JSON.stringify({ token }) });
    state.loginToken = '';
    await loadUsers();
  } catch (err) {
    state.loginError = err.message;
  } finally {
    state.loginBusy = false;
    draw();
  }
}

async function copyTextToClipboard(text) {
  const val = String(text ?? '');
  if (!val) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(val);
      return true;
    }
  } catch {}
  let ta;
  try {
    ta = document.createElement('textarea');
    ta.value = val;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, val.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta?.remove();
  }
}

async function issueTokenForAdmin(id) {
  try {
    const res = await api('/admin/api/tokens/issue', { method: 'POST', body: JSON.stringify({ id }) });
    if (res.token) {
      const copied = await copyTextToClipboard(res.token);
      state.modal = { kind: 'issued-token', owner: res.owner, token: res.token };
      draw();
      showNotice(copied ? 'новый токен выдан и скопирован в буфер' : 'новый токен выдан');
    }
  } catch (err) {
    showNotice('ошибка выдачи токена: ' + err.message, 5000);
  }
}

const ACTIVE_NODE_UPDATE_PHASES = new Set(['checking', 'waiting', 'draining', 'switching']);
let nodeUpdatePollTimer = null;
let nodeUpdatePollInFlight = false;

function stopNodeUpdatePoll() {
  if (nodeUpdatePollTimer) {
    clearInterval(nodeUpdatePollTimer);
    nodeUpdatePollTimer = null;
  }
}

function shouldPollNodeUpdate() {
  if (!state.authed || !state.tab || !state.panel || state.panel.id !== state.tab) return false;
  const targetObj = isWorkspaceTabId(state.tab) ? state.panel.workspace : state.panel.node;
  const phase = targetObj?.updateStatus?.phase;
  return ACTIVE_NODE_UPDATE_PHASES.has(phase);
}

async function pollNodeUpdateOnce() {
  if (nodeUpdatePollInFlight) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  if (!shouldPollNodeUpdate()) {
    stopNodeUpdatePoll();
    return;
  }
  const id = state.tab;
  const panel = state.panel;
  nodeUpdatePollInFlight = true;
  if (isWorkspaceTabId(id)) {
    try {
      const data = await workspaceAccessApi({ action: 'get', id });
      const ws = data?.workspace || null;
      if (state.tab === id && state.panel === panel && ws) {
        panel.workspace = ws;
        if (data.users) panel.users = data.users;
        state.panels[id] = panel;
        const cached = getManagedWorkspaces().find(w => w.id === id);
        if (cached) {
          cached.online = ws.online;
          cached.autoUpdate = ws.autoUpdate;
          cached.updateStatus = ws.updateStatus;
        }
        draw();
      }
    } catch {
      // Ignore transient errors while workspace or core restarts.
    } finally {
      nodeUpdatePollInFlight = false;
      syncNodeUpdatePoll();
    }
    return;
  }
  try {
    const data = await accessApi({ action: 'get', id });
    if (state.tab === id && state.panel === panel && data?.node) {
      panel.node = data.node;
      if (data.users) panel.users = data.users;
      state.panels[id] = panel;
      const cached = state.managed.find(n => n.id === id);
      if (cached) {
        cached.online = data.node.online;
        cached.autoUpdate = data.node.autoUpdate;
        cached.updateStatus = data.node.updateStatus;
      }
      draw();
    }
  } catch {
    // Ignore transient errors while node or core restarts.
  } finally {
    nodeUpdatePollInFlight = false;
    syncNodeUpdatePoll();
  }
}

function syncNodeUpdatePoll() {
  if (!shouldPollNodeUpdate()) {
    stopNodeUpdatePoll();
    return;
  }
  if (!nodeUpdatePollTimer && typeof setInterval === 'function') {
    nodeUpdatePollTimer = setInterval(() => {
      void pollNodeUpdateOnce();
    }, 2500);
  }
}

async function logout() {
  stopNodeUpdatePoll();
  await api('/admin/auth/logout', { method: 'POST' }).catch(() => {});
  state.authed = false;
  state.authChecking = false;
  state.users = [];
  state.search = '';
  state.filterBy = 'all';
  state.nodeFilterBy = 'all';
  state.nodeSortBy = 'access';
  state.me = null;
  state.managed = [];
  state.managedWorkspaces = [];
  state.panels = {};
  state.tab = state.panel = null;
  state.modal = null;
  draw();
}

async function refreshActivePanel() {
  state.panels = {};
  const id = state.tab;
  if (!id || !state.panel || state.panel.id !== id) return;
  if (isWorkspaceTabId(id)) {
    const panel = state.panel;
    try {
      const data = await workspaceAccessApi({ action: 'get', id });
      if (state.panel === panel) {
        Object.assign(panel, data);
        state.panels[id] = panel;
        draw();
      }
    } catch {}
    return;
  }
  const panel = state.panel;
  try {
    const data = await accessApi({ action: 'get', id });
    if (state.panel === panel) {
      Object.assign(panel, data);
      state.panels[id] = panel;
      draw();
    }
  } catch {}
}

async function upsertUser(payload, okMsg) {
  try {
    const data = await api('/admin/api/users/upsert', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    state.users = data.users || [];
    if (Array.isArray(data.accessRequests)) state.accessRequests = data.accessRequests;
    state.summary = data.summary || state.summary;
    showNotice(okMsg || 'права обновлены и синхронизированы');
    refreshActivePanel();
  } catch (err) {
    showNotice('ошибка: ' + err.message, 5000);
  }
}

async function refreshAccessRequests({ notifyNew = false, silent = true } = {}) {
  if (!state.authed || !state.me?.admin) return;
  try {
    const prevIds = new Set((state.accessRequests || []).map(r => r.id));
    const data = await api('/admin/api/access-requests');
    const next = Array.isArray(data.accessRequests) ? data.accessRequests : [];
    const added = next.filter(r => !prevIds.has(r.id));
    const changed = next.length !== prevIds.size || added.length > 0;
    state.accessRequests = next;
    if (notifyNew && added.length > 0) {
      const label = added.length === 1 ? 'новый запрос доступа' : `новые запросы доступа: ${added.length}`;
      showNotice(label, 5000);
    } else if (changed) {
      draw();
    }
  } catch (err) {
    if (!silent) showNotice('ошибка: ' + err.message, 5000);
  }
}

async function resolveAccessRequestUi(req, decision) {
  const m = state.modal;
  if (!req || (m && m.kind === 'access-requests' && m.busyId)) return;
  if (m && m.kind === 'access-requests') {
    m.busyId = req.id;
    draw();
  }
  try {
    const res = await api('/admin/api/users/access-requests/resolve', {
      method: 'POST',
      body: JSON.stringify({ id: req.id, decision }),
    });
    if (Array.isArray(res.accessRequests)) {
      state.accessRequests = res.accessRequests;
    } else {
      state.accessRequests = (state.accessRequests || []).filter(r => r.id !== req.id);
    }
    if (m && m.kind === 'access-requests') m.busyId = null;
    showNotice(decision === 'approve' ? 'доступ одобрен' : 'запрос отклонён');
    if (decision === 'approve') {
      await loadUsers();
    } else {
      draw();
    }
  } catch (err) {
    if (m && m.kind === 'access-requests') m.busyId = null;
    showNotice(err.message || 'не удалось обработать запрос', 5000);
    draw();
  }
}

function openAccessRequestsModal() {
  state.modal = { kind: 'access-requests', busyId: null };
  draw();
  refreshAccessRequests({ silent: true });
}

async function removeUser(id) {
  try {
    const data = await api('/admin/api/users/remove', {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
    state.users = data.users || [];
    state.summary = data.summary || state.summary;
    showNotice(`пользователь ${id} удалён из списка дозволенных`);
    refreshActivePanel();
  } catch (err) {
    showNotice('ошибка удаления: ' + err.message, 5000);
  }
}

async function saveCoreDefaults(payload) {
  const data = await api('/admin/api/defaults', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (data.userDefaults) state.coreDefaults = data.userDefaults;
  showNotice('настройки по умолчанию сохранены');
  return data.userDefaults;
}

function getFilteredSortedWsUsers(panel) {
  const raw = Array.isArray(panel?.users) ? panel.users : [];
  const ownerId = panel?.workspace?.owner;
  const hasAccess = (u) => Boolean(u && (u.id === ownerId || u.granted || u.enabled || u.access));
  const query = state.search.trim().toLowerCase();
  let list = raw.filter(u => !query || [u.id, u.username]
    .some(v => v && String(v).toLowerCase().includes(query)));
  if (state.nodeFilterBy === 'granted') {
    list = list.filter(hasAccess);
  }
  if (state.nodeSortBy === 'name') {
    list.sort((a, b) => String(a.username || a.id).localeCompare(String(b.username || b.id), 'ru'));
  } else {
    list.sort(
      (a, b) =>
        Number(b.id === ownerId) - Number(a.id === ownerId) ||
        Number(hasAccess(b)) - Number(hasAccess(a)) ||
        String(a.username || a.id).localeCompare(String(b.username || b.id), 'ru')
    );
  }
  return list;
}

function getFilteredSortedNodeUsers(panel) {
  const raw = Array.isArray(panel?.users) ? panel.users : [];
  const ownerId = panel?.node?.owner;
  const weeklyByUser = panel?.limitHistory?.weeklyByUser || {};
  const userWeeklySum = (id) => {
    const w = weeklyByUser[id];
    return w ? Number(w.codex || 0) + Number(w.agy || 0) + Number(w.agy_claude || 0) + Number(w.claude || 0) : 0;
  };
  const query = state.search.trim().toLowerCase();
  let list = raw.filter(u => !query || [u.id, u.username]
    .some(v => v && String(v).toLowerCase().includes(query)));
  if (state.nodeFilterBy === 'granted') {
    list = list.filter(u => u.id === ownerId || (u.engines && u.engines.length > 0));
  }
  if (state.nodeSortBy === 'name') {
    list.sort((a, b) => String(a.username || a.id).localeCompare(String(b.username || b.id), 'ru'));
  } else if (state.nodeSortBy === 'usage') {
    list.sort(
      (a, b) =>
        userWeeklySum(b.id) - userWeeklySum(a.id) ||
        Number(b.id === ownerId) - Number(a.id === ownerId) ||
        String(a.username || a.id).localeCompare(String(b.username || b.id), 'ru')
    );
  } else {
    list.sort(
      (a, b) =>
        Number(b.id === ownerId) - Number(a.id === ownerId) ||
        (b.engines?.length || 0) - (a.engines?.length || 0) ||
        userWeeklySum(b.id) - userWeeklySum(a.id) ||
        String(a.username || a.id).localeCompare(String(b.username || b.id), 'ru')
    );
  }
  return list;
}

function getFilteredSortedUsers() {
  const query = state.search.trim().toLowerCase();
  let list = state.users.filter(u => !query || [u.id, u.username, userNote(u)]
    .some(v => v && String(v).toLowerCase().includes(query)));
  if (state.filterBy === 'limited') list = list.filter(u => u.allowed && (u.limits?.enabled || u.limits?.restrictModels));
  if (state.filterBy === 'allowed') list = list.filter((u) => u.allowed);
  else if (state.filterBy === 'admin') list = list.filter((u) => u.admin);
  else if (state.filterBy === 'exec') list = list.filter((u) => u.exec);

  if (state.sortBy === 'tokens') {
    list.sort((a, b) => (b.usage?.totalTokens || 0) - (a.usage?.totalTokens || 0));
  } else if (state.sortBy === 'rights') {
    list.sort(
      (a, b) =>
        Number(b.admin) - Number(a.admin) ||
        Number(b.exec) - Number(a.exec) ||
        Number(b.allowed) - Number(a.allowed) ||
        (b.usage?.lastActiveAt || 0) - (a.usage?.lastActiveAt || 0)
    );
  } else {
    list.sort(
      (a, b) =>
        (b.usage?.lastActiveAt || 0) - (a.usage?.lastActiveAt || 0) ||
        Number(b.allowed) - Number(a.allowed)
    );
  }
  return list;
}

function modalCloseBtn(id, w) {
  return {
    id,
    type: 'button',
    x: Math.max(2, w - 5),
    y: 0,
    text: '[×]',
    bg: PALETTE.background,
    label: 'закрыть',
    onActivate: () => {
      state.modal = null;
      draw();
    },
  };
}

function modalFooterPair(w, h, cancel, ok, dotId = 'm-act-dot') {
  const okW = textWidth(ok.text);
  const cancelW = textWidth(cancel.text);
  let okX = Math.max(2, w - okW - 2);
  let dotX = okX - 3;
  let cancelX = dotX - cancelW;
  let dotText = ' · ';
  let dotW = 3;
  if (cancelX < 2) {
    cancelX = 2;
    if (cancelX + cancelW + 3 + okW <= w - 1) {
      dotX = cancelX + cancelW;
      okX = dotX + 3;
    } else if (cancelX + cancelW + 1 + okW <= w - 1) {
      dotText = '·';
      dotW = 1;
      dotX = cancelX + cancelW;
      okX = dotX + 1;
    } else {
      dotText = '';
      okX = Math.max(cancelX + cancelW + 1, w - okW - 1);
    }
  }
  const items = [{ ...cancel, type: 'button', x: cancelX, y: h - 1, bg: PALETTE.background }];
  if (dotText) {
    items.push({ id: dotId, type: 'text', x: dotX, y: h - 1, width: dotW, text: dotText, color: PALETTE.muted, bg: PALETTE.background });
  }
  items.push({ ...ok, type: 'button', x: okX, y: h - 1, bg: PALETTE.background });
  return items;
}

function buildCheckingItems() {
  const cols = state.cols;
  const rows = state.rows;
  const w = Math.min(cols - 2, 42);
  const h = 5;
  const x = Math.floor((cols - w) / 2);
  const y = Math.max(2, Math.floor((rows - h) / 2));
  const msg = 'проверка сессии…';
  const items = [];
  buildHeaderBar(items);
  items.push(
    { id: 'chk-box', type: 'box', x, y, width: w, height: h, title: 'Kurisu', color: PALETTE.line, titleColor: PALETTE.muted },
    { id: 'chk-txt', type: 'text', x: x + Math.max(2, Math.floor((w - textWidth(msg)) / 2)), y: y + 2, width: w - 4, text: msg, color: PALETTE.muted },
  );
  buildFooterBar(items, false);
  return items;
}

function buildLoginItems() {
  const cols = state.cols;
  const rows = state.rows;
  const items = [];
  buildHeaderBar(items);

  const w = Math.min(cols - 2, 56);
  const innerW = Math.max(20, w - 6);
  const isToken = state.loginMode === 'token';
  const step = state.loginStep || 'target';
  const errLines = state.loginError ? wrapWords('✗ ' + state.loginError, innerW).slice(0, 3) : [];
  const infoLines = state.loginInfo ? wrapWords('✦ ' + state.loginInfo, innerW).slice(0, 4) : [];
  const showReqBtn = !isToken && step === 'target' && state.loginCanRequestAccess && !state.loginAccessSent;

  let extraH = 0;
  if (errLines.length) extraH += 1 + errLines.length;
  if (showReqBtn) extraH += 2;
  if (infoLines.length) extraH += 1 + infoLines.length;
  const h = 9 + extraH;
  const x = Math.floor((cols - w) / 2);
  const y = Math.max(2, Math.floor((rows - h) / 2));

  const title = isToken
    ? 'вход по токену'
    : step === 'target'
      ? 'вход'
      : 'код из Telegram';

  items.push({ id: 'lg-box', type: 'box', x, y, width: w, height: h, title, color: PALETTE.muted });

  if (isToken) {
    const backTxt = w < 42 ? '[назад]' : '[через ТГ]';
    items.push(
      { id: 'lg-lbl', type: 'text', x: x + 3, y: y + 2, width: innerW, text: 'токен администратора', color: PALETTE.muted },
      {
        id: 'lg-token',
        type: 'input',
        inputType: 'password',
        x: x + 3,
        y: y + 4,
        width: innerW,
        value: state.loginToken,
        placeholder: 'ka_...',
        label: 'токен администратора',
        maxLength: 128,
        onInput: (v) => { state.loginToken = v; },
        onSubmit: () => loginByToken(),
      },
      {
        id: 'lg-ok',
        type: 'button',
        x: x + 3,
        y: y + 6,
        text: state.loginBusy ? '[проверка…]' : '[войти]',
        disabled: state.loginBusy,
        onActivate: () => loginByToken(),
      },
      {
        id: 'lg-mode-tg',
        type: 'button',
        x: x + w - textWidth(backTxt) - 3,
        y: y + 6,
        text: backTxt,
        onActivate: () => {
          state.loginMode = 'tg';
          state.loginStep = 'target';
          state.loginError = '';
          state.loginInfo = '';
          draw();
          setTimeout(() => frame.focus('lg-target'), 0);
        },
      }
    );
  } else if (step === 'target') {
    const tokTxt = '[по токену]';
    items.push(
      { id: 'lg-lbl', type: 'text', x: x + 3, y: y + 2, width: innerW, text: 'логин в ТГ', color: PALETTE.muted },
      {
        id: 'lg-target',
        type: 'input',
        x: x + 3,
        y: y + 4,
        width: innerW,
        value: state.loginTarget,
        placeholder: '@username',
        label: 'логин Telegram',
        maxLength: 80,
        onInput: (v) => {
          state.loginTarget = v;
          if (state.loginError || state.loginCanRequestAccess || state.loginInfo || state.loginAccessSent) {
            state.loginError = '';
            state.loginInfo = '';
            state.loginCanRequestAccess = false;
            state.loginAccessSent = false;
            draw();
          }
        },
        onSubmit: () => requestAdminCode(),
      },
      {
        id: 'lg-req',
        type: 'button',
        x: x + 3,
        y: y + 6,
        text: state.loginBusy ? '[отправка…]' : w < 36 ? '[код]' : '[получить код]',
        disabled: state.loginBusy,
        onActivate: () => requestAdminCode(),
      },
      {
        id: 'lg-mode-tok',
        type: 'button',
        x: x + w - textWidth(tokTxt) - 3,
        y: y + 6,
        text: tokTxt,
        onActivate: () => {
          state.loginMode = 'token';
          state.loginError = '';
          state.loginInfo = '';
          state.loginCanRequestAccess = false;
          draw();
          setTimeout(() => frame.focus('lg-token'), 0);
        },
      }
    );
  } else {
    items.push(
      {
        id: 'lg-sub',
        type: 'text',
        x: x + 3,
        y: y + 2,
        width: innerW,
        text: fitText('код в ЛС · ' + (state.loginDisplay || state.loginTarget), innerW, true),
        color: PALETTE.muted,
      },
      {
        id: 'lg-code',
        type: 'input',
        x: x + 3,
        y: y + 4,
        width: innerW,
        value: state.loginCode,
        placeholder: '123456',
        label: 'код из Telegram',
        maxLength: 16,
        onInput: (v) => {
          state.loginCode = v;
          if (state.loginError) {
            state.loginError = '';
            draw();
          }
        },
        onSubmit: () => verifyAdminCode(),
      },
      {
        id: 'lg-verify',
        type: 'button',
        x: x + 3,
        y: y + 6,
        text: state.loginBusy ? '[проверка…]' : '[войти]',
        disabled: state.loginBusy,
        onActivate: () => verifyAdminCode(),
      }
    );
  }

  let curY = y + 8;
  errLines.forEach((line, i) => {
    items.push({
      id: `lg-err-${i}`,
      type: 'text',
      x: x + 3,
      y: curY++,
      width: innerW,
      text: line,
      color: PALETTE.negative,
    });
  });
  if (showReqBtn) {
    curY++;
    items.push({
      id: 'lg-ask-access',
      type: 'button',
      x: x + 3,
      y: curY,
      text: state.loginBusy ? '[отправка…]' : '[запросить доступ]',
      disabled: state.loginBusy,
      onActivate: () => requestAdminAccess(),
    });
    curY += 2;
  }
  infoLines.forEach((line, i) => {
    items.push({
      id: `lg-info-${i}`,
      type: 'text',
      x: x + 3,
      y: curY++,
      width: innerW,
      text: line,
      color: PALETTE.green,
    });
  });
  buildFooterBar(items, false);
  return items;
}

// FrameMono centers a grid of at least 76 columns, even on phones.
function visibleColumns() {
  return Math.min(state.cols, Math.floor(window.innerWidth / cellMetrics.cellWidth));
}

function nodeWindowWidth(max) {
  return Math.min(max, Math.max(30, visibleColumns() - 2));
}

function isWorkspaceTabId(id) {
  return typeof id === 'string' && id.startsWith('ws');
}

function getManagedWorkspaces() {
  return Array.isArray(state.managedWorkspaces) ? state.managedWorkspaces : [];
}

function workspaceAccessApi(body) {
  return api('/admin/api/workspace-access', { method: 'POST', body: JSON.stringify(body) });
}

function workspaceEnrollmentApi(body) {
  return api('/admin/api/workspace-enrollment', { method: 'POST', body: JSON.stringify(body) });
}

function accessApi(body) {
  return api('/admin/api/node-access', { method: 'POST', body: JSON.stringify(body) });
}

let lastTabMeta = [];

function scrollTabsBy(deltaCols) {
  const entry = frame.getNode('scroll-tabs');
  if (!entry?.el) return;
  const max = Math.max(0, entry.el.scrollWidth - entry.el.clientWidth);
  const next = Math.max(0, Math.min(max, entry.el.scrollLeft + deltaCols * cellMetrics.cellWidth));
  entry.el.scrollLeft = Math.round(next / cellMetrics.cellWidth) * cellMetrics.cellWidth;
  entry.view?.paintCanvas();
  frame.updateScrollbar(entry);
}

function scrollActiveTabIntoView() {
  const entry = frame.getNode('scroll-tabs');
  if (!entry?.el) return;
  const active = lastTabMeta.find(t => t.id === state.tab);
  if (!active) return;
  const cw = cellMetrics.cellWidth;
  const tabLeft = active.relX * cw;
  const tabRight = (active.relX + active.width) * cw;
  const viewLeft = entry.el.scrollLeft;
  const viewRight = viewLeft + entry.el.clientWidth;
  if (tabLeft < viewLeft) {
    entry.el.scrollLeft = Math.max(0, tabLeft);
    entry.view?.paintCanvas();
    frame.updateScrollbar(entry);
  } else if (tabRight > viewRight) {
    entry.el.scrollLeft = Math.max(0, tabRight - entry.el.clientWidth);
    entry.view?.paintCanvas();
    frame.updateScrollbar(entry);
  }
}

let lastChartScrollKey = '';
let desiredChartScrollKey = '';
let lastStatsChartScrollKey = '';
let desiredStatsChartScrollKey = '';

function collectNodeStatsUsers(history, engines, panelUsers) {
  const byOwner = new Map();
  const weekly = history?.weeklyByUser || {};
  const seriesList = Array.isArray(history?.userSeries) ? history.userSeries : [];
  const ensure = (owner) => {
    const id = String(owner || '');
    if (!byOwner.has(id)) {
      const fromPanel = (panelUsers || []).find((u) => u.id === id)?.username;
      const fromCore = (state.users || []).find((u) => u.id === id)?.username;
      byOwner.set(id, {
        id,
        label: fromPanel || fromCore || id,
        weekly: {},
        totalCurrent: 0,
        maxPct: 0,
        hasSeries: false,
      });
    }
    return byOwner.get(id);
  };
  for (const s of seriesList) {
    if (!s || !engines.includes(s.engine)) continue;
    const rec = ensure(s.owner);
    rec.hasSeries = true;
    rec.maxPct = Math.max(rec.maxPct, Number(s.maxPct || 0));
    if (Number(s.currentPct || 0) > 0 && rec.weekly[s.engine] == null) {
      rec.weekly[s.engine] = Number(s.currentPct);
    }
  }
  for (const [owner, engMap] of Object.entries(weekly)) {
    if (!engMap || typeof engMap !== 'object') continue;
    for (const eng of engines) {
      const v = Number(engMap[eng] || 0);
      if (v > 0) {
        const rec = ensure(owner);
        rec.weekly[eng] = v;
        rec.maxPct = Math.max(rec.maxPct, v);
      }
    }
  }
  const list = [...byOwner.values()];
  for (const rec of list) {
    rec.totalCurrent = engines.reduce((sum, e) => sum + Number(rec.weekly[e] || 0), 0);
  }
  list.sort((a, b) => b.totalCurrent - a.totalCurrent || b.maxPct - a.maxPct || a.label.localeCompare(b.label, 'ru'));
  list.forEach((rec, idx) => {
    rec.color = NODE_STATS_USER_COLORS[idx % NODE_STATS_USER_COLORS.length];
  });
  return list;
}

function nodeLimitPools(node, history) {
  const base = (node?.engines?.length ? node.engines : ['codex', 'agy', 'claude'])
    .filter((e) => e === 'codex' || e === 'agy' || e === 'claude');
  const hasClaudePts = Array.isArray(history?.engines?.agy_claude) && history.engines.agy_claude.length > 0;
  const hasClaudeWeekly = Object.values(history?.weeklyByUser || {}).some((w) => Number(w?.agy_claude || 0) > 0);
  const hasClaudeSeries = Array.isArray(history?.userSeries) && history.userSeries.some((s) => s?.engine === 'agy_claude');
  if ((hasClaudePts || hasClaudeWeekly || hasClaudeSeries) && !base.includes('agy_claude')) {
    return [...base, 'agy_claude'];
  }
  return base;
}

function openNodeStatsModal(node, panel) {
  if (!node) return;
  const engines = nodeChartEngines(node);
  const usersList = collectNodeStatsUsers(panel?.limitHistory, engines, panel?.users);
  const topIds = usersList.filter((u) => u.maxPct >= 0.5).slice(0, 6).map((u) => u.id);
  const defaultIds = topIds.length ? topIds : usersList.slice(0, 6).map((u) => u.id);
  const owners = {};
  for (const id of defaultIds) owners[id] = true;
  lastStatsChartScrollKey = '';
  state.modal = {
    kind: 'node-stats',
    nodeId: node.id,
    showRemaining: true,
    engines: Object.fromEntries(engines.map((e) => [e, true])),
    owners,
  };
  draw();
}

async function loadRouting({ force = false } = {}) {
  const rt = state.routing;
  if (!state.me?.admin || rt.loading) return;
  if (rt.loaded && !force) return;
  rt.loading = true;
  rt.error = '';
  draw();
  try {
    const data = await api('/admin/api/routing');
    if (data?.config) {
      rt.savedConfig = JSON.parse(JSON.stringify(data.config));
      if (!rt.dirty || !rt.loaded) {
        rt.config = JSON.parse(JSON.stringify(data.config));
        rt.dirty = false;
      }
    }
    if (Array.isArray(data?.snapshot)) {
      rt.snapshot = data.snapshot;
    }
    rt.loaded = true;
  } catch (err) {
    rt.error = err?.message || 'не удалось загрузить роутинг';
  } finally {
    rt.loading = false;
    draw();
  }
}

async function saveRouting() {
  const rt = state.routing;
  if (!state.me?.admin || rt.saving) return;
  rt.saving = true;
  rt.error = '';
  draw();
  try {
    const data = await api('/admin/api/routing', {
      method: 'POST',
      body: JSON.stringify({ config: rt.config }),
    });
    if (data?.config) {
      rt.savedConfig = JSON.parse(JSON.stringify(data.config));
      rt.config = JSON.parse(JSON.stringify(data.config));
    }
    if (Array.isArray(data?.snapshot)) {
      rt.snapshot = data.snapshot;
    }
    rt.dirty = false;
    rt.loaded = true;
    showNotice('схема роутинга сохранена');
  } catch (err) {
    rt.error = err?.message || 'не удалось сохранить роутинг';
  } finally {
    rt.saving = false;
    draw();
  }
}

async function selectTab(id, { refresh = false } = {}) {
  stopNodeUpdatePoll();
  state.tab = id;
  state.modal = null;
  lastChartScrollKey = '';
  if (!id) {
    state.panel = null;
    draw();
    scrollActiveTabIntoView();
    return;
  }
  if (id === ROUTING_TAB_ID) {
    state.panel = null;
    draw();
    scrollActiveTabIntoView();
    void loadRouting({ force: refresh || !state.routing.loaded });
    return;
  }
  const cached = state.panels[id];
  const panel = state.panel = cached ? { ...cached, id, error: '' } : { id };
  if (isWorkspaceTabId(id)) {
    draw();
    scrollActiveTabIntoView();
    try {
      const data = await workspaceAccessApi({ action: 'get', id });
      if (state.panel === panel) {
        Object.assign(panel, data);
        state.panels[id] = panel;
      }
    } catch (error) {
      if (state.panel === panel) panel.error = error.message;
    }
    draw();
    return;
  }
  draw();
  scrollActiveTabIntoView();
  try {
    const data = await accessApi({ action: 'get', id });
    if (state.panel === panel) {
      Object.assign(panel, data);
      state.panels[id] = panel;
    }
  } catch (error) {
    if (state.panel === panel) panel.error = error.message;
  }
  draw();
  if (state.panel === panel && panel.node?.online) {
    const hist = panel.limitHistory;
    const latest = Math.max(
      0,
      ...(hist?.engines?.codex || []).map(p => Number(p.ts || 0)),
      ...(hist?.engines?.agy || []).map(p => Number(p.ts || 0)),
      ...(hist?.engines?.claude || []).map(p => Number(p.ts || 0)),
    );
    if (refresh || !latest || Date.now() - latest > 5 * 60 * 1000) {
      accessApi({ action: 'limits-history', id, refresh: true })
        .then((res) => {
          if (state.panel === panel && res?.limitHistory) {
            panel.limitHistory = res.limitHistory;
            state.panels[id] = panel;
            draw();
          }
        })
        .catch(() => {});
    }
  }
}

function userNoteModal(m) {
  const u = state.users.find((x) => x.id === m.user.id) || m.user;
  const w = Math.min(state.cols - 2, 56);
  const inner = w - 6;
  const h = 7;
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.floor((state.rows - h) / 2);
  const save = async () => {
    const nextNote = m.note ?? u.note ?? '';
    state.modal = null;
    draw();
    await upsertUser({ id: u.id, allowed: u.allowed, note: nextNote }, 'заметка сохранена');
  };
  const items = [
    { id: 'un-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText('заметка · ' + (u.username || u.id), w - 10, true), color: PALETTE.muted },
    modalCloseBtn('un-close', w),
    {
      id: 'un-input',
      type: 'textarea',
      x: 3,
      y: 2,
      width: inner + 1,
      height: 3,
      value: m.note ?? u.note ?? '',
      placeholder: 'заметка…',
      label: 'заметка',
      onInput: (v) => { m.note = v; },
      onSubmit: save,
    },
    ...modalFooterPair(
      w,
      h,
      { id: 'un-cancel', text: '[отмена]', onActivate: () => { state.modal = null; draw(); } },
      { id: 'un-save', text: '[сохранить]', color: PALETTE.positive, onActivate: save },
      'un-act-dot'
    ),
  ];
  return {
    id: 'modal-overlay',
    type: 'overlay',
    scrimTopRows: 0,
    x,
    y,
    width: w,
    height: h,
    label: 'заметка ' + (u.username || u.id),
    onDismiss: () => { state.modal = null; draw(); },
    items,
  };
}

function limitModal(m) {
  const w = nodeWindowWidth(46);
  const h = 14;
  const close = () => { state.modal = null; draw(); };
  const save = async unlimited => {
    if (m.panel !== state.panel || m.panel.busy) return;
    const personal = unlimited ? null : Number(m.personal);
    const shared = unlimited ? null : Number(m.shared);
    const totalRaw = String(m.total ?? '').trim();
    const total = unlimited || totalRaw === '' ? null : Number(totalRaw);
    if (!unlimited && (![m.personal, m.shared].every(v => /^\d{1,2}$/.test(v)) || !(personal + shared))) {
      m.error = 'нужно хотя бы одно место';
      draw();
      return;
    }
    if (!unlimited && totalRaw !== '' && (!/^\d{1,2}$/.test(totalRaw) || total < 1)) {
      m.error = 'общий лимит: от 1 до 99 или пусто';
      draw();
      return;
    }
    m.error = '';
    if (await changeAccess(m.panel, { action: 'limit', engine: m.engine, personal, shared, total }) && state.modal === m) close();
  };
  const infoText = m.error || 'сверх лимита сперва режется общий пул';
  const items = [
    { id: 'limit-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'агенты · ' + m.engine, color: PALETTE.muted },
    modalCloseBtn('limit-close', w),
    caption('limit-hint', 2, 1, w - 4, 'одновременно · от 0 до 99'),
    caption('limit-personal', 2, 3, w - 9, 'каждому пользователю'),
    caption('limit-shared', 2, 5, w - 9, 'общий пул на ноде'),
    caption('limit-total', 2, 7, w - 9, 'общий лимит на ноде'),
    caption('limit-error', 2, 9, w - 4, fitText(infoText, Math.max(4, w - 4), true), m.error ? PALETTE.amber : PALETTE.dim),
    action('limit-save', w - 13, 11, '[сохранить]', () => save(false), { disabled: m.panel.busy, color: PALETTE.positive }),
  ];
  if (m.engine !== 'agy') items.push(action('limit-off', 2, 11, '[без лимита]', () => save(true), { disabled: m.panel.busy }));
  [
    { key: 'personal', label: 'каждому' },
    { key: 'shared', label: 'общий пул' },
    { key: 'total', label: 'общий лимит', placeholder: '∞' },
  ].forEach(({ key, label, placeholder }, i) => items.push({
    id: 'limit-input-' + key, type: 'input', x: w - 6, y: 3 + i * 2, width: 3, maxLength: 2,
    label, ...(placeholder ? { placeholder } : {}), value: m[key] ?? '',
    onInput: value => { m[key] = value; if (m.error) { m.error = ''; draw(); } },
    onSubmit: () => save(false),
  }));
  return { id: 'modal-overlay', type: 'overlay', scrimTopRows: 0, width: w, height: h,
    x: Math.floor((state.cols - w) / 2), y: Math.floor((state.rows - h) / 2),
    label: 'параллельные агенты', items, onDismiss: close };
}

function nodeRenameModal(m) {
  const node = m.panel?.node;
  const w = nodeWindowWidth(46);
  const h = 10;
  const close = () => { state.modal = null; draw(); };
  const save = async reset => {
    if (m.panel !== state.panel || m.panel.busy) return;
    const nextName = reset ? null : String(m.value || '').trim();
    if (!reset && !/^(?:[a-zA-Z]{3}|[а-яА-ЯёЁ]{3})$/.test(nextName)) {
      m.error = 'три буквы, один алфавит';
      draw();
      return;
    }
    m.error = '';
    if (await changeAccess(m.panel, { action: 'rename', name: nextName }) && state.modal === m) close();
  };
  const currentVal = String(m.value ?? '');
  const trimmed = currentVal.trim().toLowerCase();
  const saveDisabled = m.panel.busy || !trimmed || trimmed === (node?.name || '');
  const items = [
    { id: 'nr-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'имя ноды · ' + (node?.id || ''), color: PALETTE.muted },
    modalCloseBtn('nr-close', w),
    caption('nr-hint', 2, 1, w - 4, 'три буквы, один алфавит'),
    caption('nr-lbl', 2, 3, w - 11, 'короткое имя', PALETTE.foreground),
    {
      id: 'node-rename-input',
      type: 'input',
      x: w - 8,
      y: 3,
      width: 5,
      maxLength: 3,
      label: 'имя ноды',
      placeholder: node?.id || '···',
      value: currentVal,
      disabled: m.panel.busy,
      onInput: value => { m.value = value; m.error = ''; draw(); },
      onSubmit: () => save(false),
    },
    caption('nr-error', 2, 5, w - 4, m.error || '', PALETTE.amber),
    action('nr-save', w - 13, 7, '[сохранить]', () => save(false), { disabled: saveDisabled, color: PALETTE.positive }),
  ];
  if (node?.name) {
    items.push(action('nr-reset', 2, 7, '[сбросить]', () => save(true), { disabled: m.panel.busy, label: 'вернуть ' + node.id }));
  }
  return {
    id: 'modal-overlay',
    type: 'overlay',
    scrimTopRows: 0,
    width: w,
    height: h,
    x: Math.floor((state.cols - w) / 2),
    y: Math.floor((state.rows - h) / 2),
    label: 'имя ноды',
    items,
    onDismiss: close,
  };
}

function wsRenameModal(m) {
  const ws = m.panel?.workspace;
  const w = Math.min(state.cols - 2, 42);
  const h = 8;
  const close = () => { state.modal = null; draw(); };
  const save = async (reset = false) => {
    if (m.panel.busy) return;
    const nextName = reset ? null : String(m.value ?? '').trim().toLowerCase();
    if (!reset && !/^(?:[a-zA-Z]{3}|[а-яА-ЯёЁ]{3})$/.test(nextName)) {
      m.error = 'три буквы, один алфавит';
      draw();
      return;
    }
    m.error = '';
    if (await changeWorkspaceAccess(m.panel, { action: 'rename', name: nextName }) && state.modal === m) close();
  };
  const currentVal = String(m.value ?? '');
  const trimmed = currentVal.trim().toLowerCase();
  const saveDisabled = m.panel.busy || !trimmed || trimmed === (ws?.name || '');
  const items = [
    { id: 'wr-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'имя среды · ' + (ws?.id || ''), color: PALETTE.muted },
    modalCloseBtn('wr-close', w),
    caption('wr-hint', 2, 1, w - 4, 'три буквы, один алфавит'),
    caption('wr-lbl', 2, 3, w - 11, 'короткое имя', PALETTE.foreground),
    {
      id: 'ws-rename-input',
      type: 'input',
      x: w - 8,
      y: 3,
      width: 5,
      maxLength: 3,
      label: 'имя среды',
      placeholder: ws?.id || '···',
      value: currentVal,
      disabled: m.panel.busy,
      onInput: value => { m.value = value; m.error = ''; draw(); },
      onSubmit: () => save(false),
    },
    caption('wr-error', 2, 5, w - 4, m.error || '', PALETTE.amber),
    action('wr-save', w - 13, 7, '[сохранить]', () => save(false), { disabled: saveDisabled, color: PALETTE.positive }),
  ];
  if (ws?.name) {
    items.push(action('wr-reset', 2, 7, '[сбросить]', () => save(true), { disabled: m.panel.busy, label: 'вернуть ' + ws.id }));
  }
  return {
    id: 'modal-overlay',
    type: 'overlay',
    scrimTopRows: 0,
    width: w,
    height: h,
    x: Math.floor((state.cols - w) / 2),
    y: Math.floor((state.rows - h) / 2),
    label: 'имя среды',
    items,
    onDismiss: close,
  };
}

async function changeWorkspaceAccess(m, change) {
  if (m.busy || state.panel !== m || !m.workspace) return;
  m.busy = true;
  draw();
  try {
    const result = await workspaceAccessApi({ id: m.workspace.id, ...change });
    const ws = result.workspace;
    const cached = getManagedWorkspaces().find(w => w.id === ws?.id);
    if (cached && ws) {
      cached.name = ws.name;
      cached.delegated = ws.delegated;
      cached.defaultGrant = ws.defaultGrant;
      cached.defaultAccess = ws.defaultAccess;
      cached.defaultEnabled = ws.defaultEnabled;
      cached.online = ws.online;
      cached.autoUpdate = ws.autoUpdate;
      cached.updateStatus = ws.updateStatus;
    }
    if (change.action === 'rename' && state.authed) {
      m.draftName = undefined;
      m.nameError = '';
      m.nameSaved = true;
    }
    if (state.panel === m) {
      Object.assign(m, result);
      if (ws?.id) state.panels[ws.id] = m;
    }
    return true;
  } catch (err) {
    if (state.panel !== m) return;
    if (err.status === 403) { state.panel = state.modal = null; await loadUsers(); }
    else if (change.action === 'rename') {
      if (state.modal?.kind === 'ws-rename') state.modal.error = err.message;
      else m.nameError = err.message;
      return;
    } else {
      showNotice(err.message);
    }
  } finally {
    m.busy = false;
    draw();
  }
}

async function changeAccess(m, change) {
  if (m.busy || state.panel !== m) return;
  m.busy = true;
  draw();
  try {
    const result = await accessApi({ id: m.node.id, ...change });
    const cached = state.managed.find(n => n.id === result.node.id);
    if (cached && result.node) {
      cached.name = result.node.name;
      cached.delegated = result.node.delegated;
      cached.defaultEngines = result.node.defaultEngines;
      cached.limits = result.node.limits;
      cached.online = result.node.online;
      cached.autoUpdate = result.node.autoUpdate;
      cached.updateStatus = result.node.updateStatus;
    }
    if (change.action === 'rename' && state.authed) {
      if (result.node.id === 'nd1' && state.me?.baseOwner) state.me.baseName = result.node.name;
      m.draftName = undefined;
      m.nameError = '';
      m.nameSaved = true;
    }
    if (state.panel === m) {
      Object.assign(m, result);
      state.panels[result.node.id] = m;
    }
    return true;
  } catch (err) {
    if (state.panel !== m) return;
    if (err.status === 403) { state.panel = state.modal = null; await loadUsers(); }
    else if (change.action === 'rename') {
      if (state.modal?.kind === 'node-rename') state.modal.error = err.message;
      else m.nameError = err.message;
      return;
    }
    if (state.modal?.kind === 'limit') state.modal.error = err.message;
    else showNotice(err.message);
  } finally {
    m.busy = false;
    draw();
  }
}

function coreDefaultsModal(m) {
  const w = Math.min(state.cols - 2, 58);
  const inner = w - 6;
  const h = Math.min(state.rows - 2, m.limitsEnabled ? 21 : 14);
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.floor((state.rows - h) / 2);
  const close = () => { state.modal = null; draw(); };
  const save = async () => {
    if (m.busy) return;
    const mb = Number(m.quotaMb);
    if (!Number.isFinite(mb) || mb < 10 || mb > 102400) {
      m.error = 'квота должна быть от 10 до 102400 МБ';
      draw();
      return;
    }
    const cx = Number(m.codexMax);
    const ag = Number(m.agyMax);
    const cl = Number(m.claudeMax ?? 1900);
    if (m.limitsEnabled && (!Number.isFinite(cx) || cx < 0 || cx > 1000000 || !Number.isFinite(ag) || ag < 0 || ag > 1000000 || !Number.isFinite(cl) || cl < 0 || cl > 1000000)) {
      m.error = 'максимум должен быть числом от 0 до 1000000';
      draw();
      return;
    }
    m.busy = true;
    m.error = '';
    draw();
    try {
      await saveCoreDefaults({
        exec: Boolean(m.exec),
        quotaMb: Math.round(mb),
        limits: {
          enabled: Boolean(m.limitsEnabled),
          restrictModels: Boolean(m.restrictModels),
          allowExpensive: !m.restrictModels,
          codexMax: Math.round(Number.isFinite(cx) ? cx : 1900),
          agyMax: Math.round(Number.isFinite(ag) ? ag : 1900),
          claudeMax: Math.round(Number.isFinite(cl) ? cl : 1900),
        },
      });
      if (state.modal === m) close();
    } catch (err) {
      m.error = err.message || 'ошибка сохранения';
      m.busy = false;
      draw();
    }
  };
  const items = [
    { id: 'cd-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'по умолчанию · CORE', color: PALETTE.muted },
    modalCloseBtn('cd-close', w),
    caption('cd-hint', 3, 2, inner, 'для новых пользователей', PALETTE.muted),
  ];
  const toggle = (id, row, label, enabled, fn) => items.push(
    caption(id + '-lbl', 3, row, inner - 7, label, PALETTE.foreground),
    action(id, w - 9, row, enabled ? '[вкл]' : '[выкл]', fn, {
      label,
      disabled: m.busy,
      color: enabled ? PALETTE.positive : PALETTE.muted,
    }),
  );
  toggle('cd-exec', 4, 'запуск команд · exec', m.exec, () => { m.exec = !m.exec; draw(); });
  items.push(
    caption('cd-quota-lbl', 3, 6, inner - 9, 'квота диска · МБ', PALETTE.foreground),
    {
      id: 'cd-quota',
      type: 'input',
      x: w - 11,
      y: 6,
      width: 8,
      value: m.quotaMb,
      label: 'квота диска в МБ',
      disabled: m.busy,
      onInput: v => { m.quotaMb = v; m.error = ''; },
      onSubmit: save,
    },
  );
  toggle('cd-lim-en', 8, 'личные лимиты', m.limitsEnabled, () => { m.limitsEnabled = !m.limitsEnabled; draw(); });
  toggle('cd-lim-mod', 10, 'дорогие модели', !m.restrictModels, () => { m.restrictModels = !m.restrictModels; draw(); });
  if (m.limitsEnabled && h >= 18) {
    items.push(
      caption('cd-max-lbl', 3, 12, inner, 'максимум за неделю', PALETTE.muted),
      caption('cd-cx-lbl', 3, 13, inner - 9, 'codex', PALETTE.foreground),
      {
        id: 'cd-lim-cx',
        type: 'input',
        x: w - 11,
        y: 13,
        width: 8,
        value: m.codexMax,
        label: 'недельный максимум codex',
        disabled: m.busy,
        onInput: v => { m.codexMax = v; m.error = ''; },
        onSubmit: save,
      },
      caption('cd-ag-lbl', 3, 15, inner - 9, 'agy', PALETTE.foreground),
      {
        id: 'cd-lim-ag',
        type: 'input',
        x: w - 11,
        y: 15,
        width: 8,
        value: m.agyMax,
        label: 'недельный максимум agy',
        disabled: m.busy,
        onInput: v => { m.agyMax = v; m.error = ''; },
        onSubmit: save,
      },
      ...(h >= 20 ? [
        caption('cd-cl-lbl', 3, 17, inner - 9, 'claude', PALETTE.foreground),
        {
          id: 'cd-lim-cl',
          type: 'input',
          x: w - 11,
          y: 17,
          width: 8,
          value: m.claudeMax ?? '1900',
          label: 'недельный максимум claude',
          disabled: m.busy,
          onInput: v => { m.claudeMax = v; m.error = ''; },
          onSubmit: save,
        },
      ] : []),
    );
  }
  if (m.error) {
    items.push(caption('cd-err', 3, h - 2, inner, m.error, PALETTE.amber));
  }
  items.push(...modalFooterPair(
    w,
    h,
    { id: 'cd-cancel', text: '[отмена]', onActivate: close },
    { id: 'cd-save', text: m.busy ? '[сохранение…]' : '[сохранить]', color: PALETTE.positive, disabled: m.busy, onActivate: save },
    'cd-act-dot'
  ));
  return {
    id: 'modal-overlay',
    type: 'overlay',
    scrimTopRows: 0,
    x,
    y,
    width: w,
    height: h,
    label: 'настройки по умолчанию CORE',
    onDismiss: close,
    items,
  };
}

function ownerNodeCount(user) {
  if (Number.isInteger(user?.nodesCount)) return user.nodesCount;
  const ids = new Set(state.managed.filter(n => n.owner === user.id).map(n => n.id));
  if (state.me?.baseOwner && user.id === state.me.baseOwner) ids.add('nd1');
  return ids.size;
}

function formatNodeCount(n) {
  const v = Math.max(0, Number(n) || 0);
  const m10 = v % 10;
  const m100 = v % 100;
  if (m10 === 1 && m100 !== 11) return `${v} нода`;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return `${v} ноды`;
  return `${v} нод`;
}

function nodeOwnersModal(m) {
  const users = state.users.filter(u => u.allowed);
  const w = nodeWindowWidth(56);
  const h = Math.min(state.rows - 4, Math.max(5, users.length + 4));
  const items = [
    { id: 'no-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText('выбор владельца', w - 10, true), color: PALETTE.muted },
    modalCloseBtn('no-close', w),
  ];
  if (!users.length) {
    items.push({ id: 'no-empty', type: 'text', x: 3, y: 2, width: w - 6, color: PALETTE.muted, text: 'нет аккаунтов с доступом' });
  } else {
    items.push({
      id: 'no-users', type: 'scroll', x: 1, y: 2, width: w - 1, height: Math.max(1, h - 4),
      label: 'аккаунты с доступом', contentRows: users.length,
      items: users.flatMap((user, y) => {
        const cnt = ownerNodeCount(user);
        const cntText = formatNodeCount(cnt);
        const cntW = textWidth(cntText);
        const cntX = Math.max(2, w - 4 - cntW);
        const maxLabelW = Math.max(4, cntX - 5);
        return [
          {
            id: 'no-user-' + user.id, type: 'button', x: 2, y, color: PALETTE.positive,
            text: '[' + fitText(user.id + (user.username ? ' · ' + user.username : ''), maxLabelW, true) + ']',
            onActivate: () => nodeAction(m, 'list', { user }),
          },
          {
            id: 'no-cnt-' + user.id, type: 'text', x: cntX, y, width: cntW,
            text: cntText, color: cnt > 0 ? PALETTE.foreground : PALETTE.muted,
          },
        ];
      }),
    });
  }
  return {
    id: 'modal-overlay', type: 'overlay', scrimTopRows: 0,
    x: Math.floor((state.cols - w) / 2), y: Math.floor((state.rows - h) / 2),
    width: w, height: h, label: 'выбор владельца',
    onDismiss: () => { state.modal = null; draw(); },
    items,
  };
}

async function nodeAction(m, action, { id, origin, user = m.user } = {}) {
  if (m.busy || state.modal !== m) return;
  m.busy = true;
  try {
    const payload = { owner: user.id, action, id };
    if (origin) payload.origin = origin;
    const result = await api('/admin/api/nodes', {
      method: 'POST', body: JSON.stringify(payload),
    });
    if (state.modal !== m) return;
    if (state.me?.baseOwner && user.id === state.me.baseOwner && !result.nodes.some(n => n.id === 'nd1')) result.nodes.push({ id: 'nd1', name: state.me.baseName, online: true, base: true });
    const target = state.users.find(u => u.id === user.id);
    if (target) target.nodesCount = result.nodes.length;
    state.modal = {
      kind: 'nodes',
      user,
      parent: m.parent || m,
      selectedOrigin: m.selectedOrigin || '',
      customOrigin: m.customOrigin,
      ...result,
    };
    draw();
  } catch (err) {
    showNotice(err.message, 5000);
  } finally {
    m.busy = false;
  }
}

function nodeModal(m) {
  const w = nodeWindowWidth(64);
  const inner = w - 6;
  const availableOrigins = Array.isArray(m.availableOrigins) ? m.availableOrigins : [];
  const lanNodesEnabled = Boolean(m.lanNodesEnabled);
  const showOriginPicker = !m.invitation && (availableOrigins.length > 1 || lanNodesEnabled);
  const lanPort = (() => {
    for (const orig of availableOrigins) {
      try {
        const u = new URL(orig);
        if (u.protocol === 'http:' && u.port) return u.port;
      } catch {}
    }
    if (typeof location !== 'undefined' && location.protocol === 'http:' && location.port) {
      return location.port;
    }
    return '24881';
  })();
  const defaultCustomLan = `http://host.docker.internal:${lanPort}`;
  const selectedOrigin =
    m.selectedOrigin &&
    (availableOrigins.includes(m.selectedOrigin) || (lanNodesEnabled && m.selectedOrigin === '__custom__'))
      ? m.selectedOrigin
      : availableOrigins[0] || (lanNodesEnabled ? '__custom__' : '');
  const isCustomOrigin = showOriginPicker && selectedOrigin === '__custom__';
  const extraRows = showOriginPicker ? (isCustomOrigin ? 3 : 2) : 0;
  const count = Math.max(1, Math.min(7, state.rows - 11 - extraRows));
  const offset = m.offset || 0;
  const page = m.nodes.slice(offset, offset + count);
  const lines = m.invitation?.match(new RegExp('.{1,' + inner + '}', 'g')) || [];
  const hasPaging = !m.invitation && (offset > 0 || offset + count < m.nodes.length);
  const listTop = hasPaging ? 4 : 2;
  const h = m.invitation ? 7 + (lines.length || 1) : listTop + (page.length || 1) + extraRows + 2;
  const refresh = () => nodeAction(m, 'list');
  const refText = w < 38 ? '[↻]' : '[обновить]';
  const refX = Math.max(2, w - 8 - textWidth(refText));
  const titleMaxW = m.invitation ? Math.max(6, w - 10) : Math.max(6, refX - 5);
  const items = [
    { id: 'nd-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText('ноды · ' + m.user.id + (m.user.username ? ' · ' + m.user.username : ''), titleMaxW, true), color: PALETTE.muted },
    ...(!m.invitation
      ? [
          { id: 'nd-refresh', type: 'button', x: refX, y: 0, text: refText, color: PALETTE.muted, bg: PALETTE.background, label: 'обновить', onActivate: refresh },
          { id: 'nd-hdr-dot', type: 'text', x: Math.max(5, w - 8), y: 0, width: 3, text: ' · ', color: PALETTE.muted, bg: PALETTE.background },
        ]
      : []),
    modalCloseBtn('nd-close', w),
  ];
  const label = (id, y, text, color = PALETTE.muted, width = inner) =>
    items.push({ id, type: 'text', x: 3, y, text, width, color });
  const button = (id, x, y, text, onActivate) =>
    items.push({ id, type: 'button', x, y, text, onActivate, color: PALETTE.muted });
  if (m.invitation) {
    label('nd-hint', 2, m.nodes[0].id + (inner < 40 ? ' · 15 мин' : ' · одноразовая ссылка на 15 мин'));
    lines.forEach((line, i) => label('nd-link-' + i, 4 + i, line, PALETTE.foreground));
    items.push(...modalFooterPair(w, h,
      { id: 'nd-done', text: '[готово]', onActivate: refresh },
      { id: 'nd-copy', text: '[скопировать]', color: PALETTE.positive, onActivate: async () => {
        const ok = await copyTextToClipboard(m.invitation);
        showNotice(ok ? 'ссылка скопирована' : 'не удалось скопировать ссылку');
      } }));
  } else {
    if (offset) button('nd-prev', w - 11, 2, '[←]', () => { m.offset = offset - count; draw(); });
    if (offset + count < m.nodes.length) button('nd-next', w - 6, 2, '[→]', () => { m.offset = offset + count; draw(); });
    if (!page.length) label('nd-empty', listTop, 'пока нет нод');
    page.forEach(({ id, name, online, paired, base }, i) => {
      const rowY = listTop + i;
      const status = online ? 'в сети' : paired ? 'не в сети' : 'ожидает';
      const btnText = m.confirm === id ? '[точно?]' : '[отозвать токен]';
      const btnW = textWidth(btnText);
      const btnX = w - 3 - btnW;
      const labelW = base ? inner : Math.max(4, btnX - 4);
      const rowText = (name ? name + ' · ' : '') + id + ' · ' + status;
      label('nd-' + id, rowY, fitText(rowText, labelW, true), online ? PALETTE.positive : PALETTE.muted, labelW);
      if (base) return;
      button('nd-drop-' + id, btnX, rowY, btnText, () => {
        if (m.confirm === id) return nodeAction(m, 'revoke', { id });
        m.confirm = id;
        draw();
      });
    });
    const issueWithOrigin = () => {
      if (!showOriginPicker) return nodeAction(m, 'issue');
      const chosen = selectedOrigin === '__custom__'
        ? String(m.customOrigin ?? defaultCustomLan).trim()
        : selectedOrigin;
      return nodeAction(m, 'issue', chosen ? { origin: chosen } : {});
    };
    if (showOriginPicker) {
      const pickerY = listTop + (page.length || 1) + 1;
      const prefix = 'адрес ';
      const menuX = 3 + textWidth(prefix);
      const maxBtnInner = Math.max(8, w - 3 - menuX - 2);
      const currentLabel = selectedOrigin === '__custom__' ? 'свой локальный http' : selectedOrigin;
      const options = availableOrigins.map((orig) => ({
        text: (selectedOrigin === orig ? '● ' : '  ') + orig,
        onActivate: () => {
          m.selectedOrigin = orig;
          draw();
        },
      }));
      if (lanNodesEnabled) {
        options.push({
          text: (selectedOrigin === '__custom__' ? '● ' : '  ') + 'свой локальный http',
          onActivate: () => {
            m.selectedOrigin = '__custom__';
            if (m.customOrigin === undefined) m.customOrigin = defaultCustomLan;
            draw();
          },
        });
      }
      label('nd-orig-lbl', pickerY, prefix, PALETTE.muted, textWidth(prefix));
      items.push({
        id: 'nd-orig-menu',
        type: 'menu',
        compact: true,
        x: menuX,
        y: pickerY,
        label: 'адрес приглашения',
        text: '[' + fitText(currentLabel, maxBtnInner, true) + ']',
        color: PALETTE.muted,
        options,
      });
      if (isCustomOrigin) {
        items.push({
          id: 'nd-orig-custom',
          type: 'input',
          x: 3,
          y: pickerY + 1,
          width: inner,
          label: 'локальный http адрес',
          placeholder: defaultCustomLan,
          value: m.customOrigin ?? defaultCustomLan,
          onInput: (v) => { m.customOrigin = v; },
          onSubmit: issueWithOrigin,
        });
      }
    }
    items.push(...modalFooterPair(w, h,
      { id: 'nd-back', text: '[назад]', onActivate: () => { state.modal = m.parent; draw(); } },
      { id: 'nd-add', text: '[выдать новый токен]', color: PALETTE.positive, onActivate: issueWithOrigin }));
  }
  return { id: 'modal-overlay', type: 'overlay', scrimTopRows: 0,
    x: Math.floor((state.cols - w) / 2), y: Math.floor((state.rows - h) / 2),
    width: w, height: h, label: 'ноды', onDismiss: () => { state.modal = null; draw(); }, items };
}

function openWsEnrollmentModal() {
  const m = {
    kind: 'ws-enrollment',
    loading: true,
    busy: false,
    workspaces: [],
    invitation: '',
    availableOrigins: [],
    lanNodesEnabled: false,
    selectedOrigin: '',
    customOrigin: undefined,
    confirm: '',
    offset: 0,
  };
  state.modal = m;
  draw();
  void wsEnrollmentAction(m, 'list');
}

async function wsEnrollmentAction(m, action, { id, origin } = {}) {
  if (m.busy || state.modal !== m) return;
  m.busy = true;
  draw();
  try {
    const payload = { action };
    if (id) payload.id = id;
    if (origin) payload.origin = origin;
    const result = await workspaceEnrollmentApi(payload);
    if (state.modal !== m) return;
    const next = {
      kind: 'ws-enrollment',
      loading: false,
      busy: false,
      selectedOrigin: m.selectedOrigin || '',
      customOrigin: m.customOrigin,
      offset: m.offset || 0,
      confirm: '',
      workspaces: Array.isArray(result.workspaces) ? result.workspaces : [],
      invitation: result.invitation || '',
      availableOrigins: Array.isArray(result.availableOrigins) ? result.availableOrigins : [],
      lanNodesEnabled: Boolean(result.lanNodesEnabled),
    };
    state.modal = next;
    draw();
    if (action === 'revoke' || action === 'list') {
      workspaceAccessApi({ action: 'list' })
        .then((res) => {
          if (Array.isArray(res?.workspaces)) {
            state.managedWorkspaces = res.workspaces;
            if (isWorkspaceTabId(state.tab) && !state.managedWorkspaces.some(w => w.id === state.tab)) {
              void selectTab(state.me?.admin ? null : (state.managed[0]?.id ?? state.managedWorkspaces[0]?.id ?? null));
            } else {
              draw();
            }
          }
        })
        .catch(() => {});
    }
  } catch (err) {
    if (state.modal === m) m.loading = false;
    showNotice(err.message, 5000);
  } finally {
    m.busy = false;
    draw();
  }
}

function wsEnrollmentModal(m) {
  const w = nodeWindowWidth(64);
  const inner = w - 6;
  const wsItems = Array.isArray(m.workspaces) ? m.workspaces : [];
  const availableOrigins = Array.isArray(m.availableOrigins) ? m.availableOrigins : [];
  const lanNodesEnabled = Boolean(m.lanNodesEnabled);
  const showOriginPicker = !m.invitation && (availableOrigins.length > 1 || lanNodesEnabled);
  const lanPort = (() => {
    for (const orig of availableOrigins) {
      try {
        const u = new URL(orig);
        if (u.protocol === 'http:' && u.port) return u.port;
      } catch {}
    }
    if (typeof location !== 'undefined' && location.protocol === 'http:' && location.port) {
      return location.port;
    }
    return '24881';
  })();
  const defaultCustomLan = `http://host.docker.internal:${lanPort}`;
  const selectedOrigin =
    m.selectedOrigin &&
    (availableOrigins.includes(m.selectedOrigin) || (lanNodesEnabled && m.selectedOrigin === '__custom__'))
      ? m.selectedOrigin
      : availableOrigins[0] || (lanNodesEnabled ? '__custom__' : '');
  const isCustomOrigin = showOriginPicker && selectedOrigin === '__custom__';
  const extraRows = showOriginPicker ? (isCustomOrigin ? 3 : 2) : 0;
  const count = Math.max(1, Math.min(7, state.rows - 11 - extraRows));
  const offset = m.offset || 0;
  const page = wsItems.slice(offset, offset + count);
  const lines = m.invitation?.match(new RegExp('.{1,' + inner + '}', 'g')) || [];
  const hasPaging = !m.invitation && (offset > 0 || offset + count < wsItems.length);
  const listTop = hasPaging ? 4 : 2;
  const h = m.invitation ? 7 + (lines.length || 1) : listTop + (page.length || 1) + extraRows + 2;
  const refresh = () => wsEnrollmentAction(m, 'list');
  const refText = w < 38 ? '[↻]' : '[обновить]';
  const refX = Math.max(2, w - 8 - textWidth(refText));
  const titleMaxW = m.invitation ? Math.max(6, w - 10) : Math.max(6, refX - 5);
  const items = [
    { id: 'ws-enr-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText('среды', titleMaxW, true), color: PALETTE.muted },
    ...(!m.invitation
      ? [
          { id: 'ws-enr-refresh', type: 'button', x: refX, y: 0, text: refText, color: PALETTE.muted, bg: PALETTE.background, label: 'обновить', onActivate: refresh },
          { id: 'ws-enr-hdr-dot', type: 'text', x: Math.max(5, w - 8), y: 0, width: 3, text: ' · ', color: PALETTE.muted, bg: PALETTE.background },
        ]
      : []),
    modalCloseBtn('ws-enr-close', w),
  ];
  const label = (id, y, text, color = PALETTE.muted, width = inner) =>
    items.push({ id, type: 'text', x: 3, y, text, width, color });
  const button = (id, x, y, text, onActivate) =>
    items.push({ id, type: 'button', x, y, text, onActivate, color: PALETTE.muted });
  if (m.invitation) {
    const createdId = wsItems[0]?.id || 'ws';
    label('ws-enr-hint', 2, createdId + (inner < 40 ? ' · 15 мин' : ' · одноразовая ссылка на 15 мин'));
    lines.forEach((line, i) => label('ws-enr-link-' + i, 4 + i, line, PALETTE.foreground));
    items.push(...modalFooterPair(w, h,
      { id: 'ws-enr-done', text: '[готово]', onActivate: refresh },
      { id: 'ws-enr-copy', text: '[скопировать]', color: PALETTE.positive, onActivate: async () => {
        const ok = await copyTextToClipboard(m.invitation);
        showNotice(ok ? 'ссылка скопирована' : 'не удалось скопировать ссылку');
      } }));
  } else {
    if (offset) button('ws-enr-prev', w - 11, 2, '[←]', () => { m.offset = offset - count; draw(); });
    if (offset + count < wsItems.length) button('ws-enr-next', w - 6, 2, '[→]', () => { m.offset = offset + count; draw(); });
    if (m.loading && !wsItems.length) label('ws-enr-load', listTop, 'загрузка…');
    else if (!page.length) label('ws-enr-empty', listTop, 'пока нет сред');
    page.forEach(({ id, name, online, paired }, i) => {
      const rowY = listTop + i;
      const status = online ? 'в сети' : paired ? 'не в сети' : 'ожидает';
      const btnText = m.confirm === id ? '[точно?]' : '[отозвать токен]';
      const btnW = textWidth(btnText);
      const btnX = w - 3 - btnW;
      const labelW = Math.max(4, btnX - 4);
      const rowText = (name ? name + ' · ' : '') + id + ' · ' + status;
      label('ws-enr-' + id, rowY, fitText(rowText, labelW, true), online ? PALETTE.positive : PALETTE.muted, labelW);
      button('ws-drop-' + id, btnX, rowY, btnText, () => {
        if (m.confirm === id) return wsEnrollmentAction(m, 'revoke', { id });
        m.confirm = id;
        draw();
      });
    });
    const issueWithOrigin = () => {
      if (!showOriginPicker) return wsEnrollmentAction(m, 'issue');
      const chosen = selectedOrigin === '__custom__'
        ? String(m.customOrigin ?? defaultCustomLan).trim()
        : selectedOrigin;
      return wsEnrollmentAction(m, 'issue', chosen ? { origin: chosen } : {});
    };
    if (showOriginPicker) {
      const pickerY = listTop + (page.length || 1) + 1;
      const prefix = 'адрес ';
      const menuX = 3 + textWidth(prefix);
      const maxBtnInner = Math.max(8, w - 3 - menuX - 2);
      const currentLabel = selectedOrigin === '__custom__' ? 'свой локальный http' : selectedOrigin;
      const options = availableOrigins.map((orig) => ({
        text: (selectedOrigin === orig ? '● ' : '  ') + orig,
        onActivate: () => {
          m.selectedOrigin = orig;
          draw();
        },
      }));
      if (lanNodesEnabled) {
        options.push({
          text: (selectedOrigin === '__custom__' ? '● ' : '  ') + 'свой локальный http',
          onActivate: () => {
            m.selectedOrigin = '__custom__';
            if (m.customOrigin === undefined) m.customOrigin = defaultCustomLan;
            draw();
          },
        });
      }
      label('ws-enr-orig-lbl', pickerY, prefix, PALETTE.muted, textWidth(prefix));
      items.push({
        id: 'ws-enr-orig-menu',
        type: 'menu',
        compact: true,
        x: menuX,
        y: pickerY,
        label: 'адрес приглашения',
        text: '[' + fitText(currentLabel, maxBtnInner, true) + ']',
        color: PALETTE.muted,
        options,
      });
      if (isCustomOrigin) {
        items.push({
          id: 'ws-enr-orig-custom',
          type: 'input',
          x: 3,
          y: pickerY + 1,
          width: inner,
          label: 'локальный http адрес',
          placeholder: defaultCustomLan,
          value: m.customOrigin ?? defaultCustomLan,
          onInput: (v) => { m.customOrigin = v; },
          onSubmit: issueWithOrigin,
        });
      }
    }
    items.push(...modalFooterPair(w, h,
      { id: 'ws-enr-cancel', text: '[закрыть]', onActivate: () => { state.modal = null; draw(); } },
      { id: 'ws-enr-add', text: '[выдать новый токен]', color: PALETTE.positive, onActivate: issueWithOrigin }));
  }
  return { id: 'modal-overlay', type: 'overlay', scrimTopRows: 0,
    x: Math.floor((state.cols - w) / 2), y: Math.floor((state.rows - h) / 2),
    width: w, height: h, label: 'среды', onDismiss: () => { state.modal = null; draw(); }, items };
}

function accessRequestsModal(m) {
  const list = Array.isArray(state.accessRequests) ? state.accessRequests : [];
  const w = Math.max(28, Math.min(state.cols - 2, 64));
  const inner = Math.max(12, w - 6);
  const stride = 3;
  const contentRows = list.length ? list.length * stride - 1 : 1;
  const h = Math.min(state.rows - 4, Math.max(6, contentRows + 4));
  const titleText = list.length ? `запросы доступа · ${list.length}` : 'запросы доступа';
  const refText = '[↻]';
  const refX = Math.max(3, w - 2 - textWidth('[×]') - 1 - textWidth(refText));
  const items = [
    { id: 'ar-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText(titleText, Math.max(8, refX - 4), true), color: PALETTE.muted },
    action('ar-refresh', refX, 0, refText, () => refreshAccessRequests({ silent: false }), {
      bg: PALETTE.background,
      label: 'обновить запросы',
      disabled: Boolean(m.busyId),
    }),
    modalCloseBtn('ar-close', w),
  ];

  if (!list.length) {
    items.push(caption('ar-empty', 3, 2, inner, 'нет активных запросов', PALETTE.muted));
  } else {
    const rows = [];
    const sepW = Math.max(4, w - 5);
    list.forEach((req, idx) => {
      const y = idx * stride;
      const busy = Boolean(m.busyId);
      const isThisBusy = m.busyId === req.id;
      const scopeTag = req.scope === 'admin' ? 'ADMIN · ' : '';
      const who = req.username
        ? `${req.username}${req.telegramId ? ' · ' + req.telegramId : ''}`
        : req.telegramId
          ? `ID ${req.telegramId}`
          : req.display || req.rawTarget || req.id;
      const ts = formatDateTime(req.createdAt);
      const tsW = textWidth(ts);
      const showTs = inner >= tsW + 12;
      const whoMaxW = Math.max(6, inner - (showTs ? tsW + 2 : 0));
      rows.push(
        caption('ar-who-' + req.id, 2, y, whoMaxW, fitText(scopeTag + who, whoMaxW, true), PALETTE.foreground),
      );
      if (showTs) {
        rows.push(caption('ar-ts-' + req.id, 2 + inner - tsW, y, tsW, ts, PALETTE.muted));
      }

      const appText = isThisBusy ? '[…]' : '[одобрить]';
      const denyText = '[отклонить]';
      const appW = textWidth(appText);
      const denyX = 2 + appW + 1;
      rows.push(
        action('ar-approve-' + req.id, 2, y + 1, appText, () => resolveAccessRequestUi(req, 'approve'), {
          color: PALETTE.positive,
          disabled: busy,
          label: 'одобрить ' + who,
        }),
        action('ar-deny-' + req.id, denyX, y + 1, denyText, () => resolveAccessRequestUi(req, 'deny'), {
          color: PALETTE.muted,
          disabled: busy,
          label: 'отклонить ' + who,
        }),
      );
      const hintX = denyX + textWidth(denyText) + 2;
      if (!req.telegramId && hintX + 9 <= 2 + inner) {
        rows.push(caption('ar-nostart-' + req.id, hintX, y + 1, 2 + inner - hintX, 'нет /start', PALETTE.dim));
      }
      if (idx < list.length - 1) {
        rows.push({
          id: 'ar-sep-' + req.id,
          type: 'text',
          x: 2,
          y: y + 2,
          width: sepW,
          text: '─'.repeat(sepW),
          color: PALETTE.line,
          alpha: 0.75,
        });
      }
    });
    items.push({
      id: 'ar-list',
      type: 'scroll',
      x: 1,
      y: 2,
      width: w - 1,
      height: Math.max(1, h - 4),
      contentRows,
      label: 'запросы доступа',
      items: rows,
    });
  }

  return {
    id: 'modal-overlay',
    type: 'overlay',
    scrimTopRows: 0,
    x: Math.floor((state.cols - w) / 2),
    y: Math.floor((state.rows - h) / 2),
    width: w,
    height: h,
    label: 'запросы доступа',
    onDismiss: () => { state.modal = null; draw(); },
    items,
  };
}

function buildModalOverlay() {
  const m = state.modal;
  if (!m) return null;

  if (m.kind === 'hub-settings') return hubSettingsModal(m);
  if (m.kind === 'access-requests') return accessRequestsModal(m);
  if (m.kind === 'user-note' && m.user) return userNoteModal(m);
  if (m.kind === 'core-defaults') return coreDefaultsModal(m);
  if (m.kind === 'limit') return limitModal(m);
  if (m.kind === 'node-rename') return nodeRenameModal(m);
  if (m.kind === 'node-owners') return nodeOwnersModal(m);
  if (m.kind === 'nodes') return nodeModal(m);
  if (m.kind === 'ws-rename') return wsRenameModal(m);
  if (m.kind === 'ws-enrollment') return wsEnrollmentModal(m);
  if (m.kind === 'issued-token' && m.token) {
    const w = Math.min(state.cols - 2, 64);
    const lines = m.token.match(new RegExp('.{1,' + (w - 6) + '}', 'g'));
    const h = 6 + lines.length;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      scrimTopRows: 0,
      x,
      y,
      width: w,
      height: h,
      label: 'новый токен администратора',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'it-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText('токен · ' + m.owner, w - 10, true), color: PALETTE.muted },
        modalCloseBtn('it-close', w),
        { id: 'it-hint', type: 'text', x: 3, y: 2, width: w - 6, text: 'сохрани токен сейчас', color: PALETTE.muted },
        ...lines.map((line, i) => caption('it-tok-' + i, 3, 4 + i, w - 6, line, PALETTE.foreground)),
        ...modalFooterPair(
          w,
          h,
          {
            id: 'it-copy',
            text: '[копировать]',
            onActivate: async () => {
              const ok = await copyTextToClipboard(m.token);
              showNotice(ok ? 'токен скопирован' : 'не удалось скопировать токен');
            },
          },
          { id: 'it-done', text: '[готово]', intent: 'success', onActivate: () => { state.modal = null; draw(); } },
          'it-act-dot'
        ),
      ],
    };
  }

  if (m.kind === 'add-user') {
    const w = Math.min(state.cols - 2, 54);
    const h = 14;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const submit = async () => {
      const id = (m.id || '').trim();
      const note = (m.note || '').trim();
      if (!id) {
        showNotice('введи Telegram ID или @username');
        return;
      }
      state.modal = null;
      draw();
      await upsertUser(
        { id, username: id.startsWith('@') ? id : '', note, allowed: true, admin: Boolean(m.admin), exec: Boolean(m.exec) },
        `контакт ${id} добавлен в список дозволенных`
      );
    };
    return {
      id: 'modal-overlay',
      type: 'overlay',
      scrimTopRows: 0,
      x,
      y,
      width: w,
      height: h,
      label: 'добавить контакт ТГ',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'au-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'новый контакт', color: PALETTE.muted },
        modalCloseBtn('au-close', w),
        { id: 'au-l1', type: 'text', x: 3, y: 2, width: w - 6, text: 'ID в ТГ или @username', color: PALETTE.muted },
        {
          id: 'au-id',
          type: 'input',
          x: 3,
          y: 3,
          width: w - 6,
          value: m.id || '',
          placeholder: '123456789 или @username',
          label: 'Telegram ID',
          onInput: (v) => { m.id = v; },
          onSubmit: submit,
        },
        { id: 'au-l2', type: 'text', x: 3, y: 5, width: w - 6, text: 'заметка', color: PALETTE.muted },
        {
          id: 'au-note',
          type: 'input',
          x: 3,
          y: 6,
          width: w - 6,
          value: m.note || '',
          placeholder: 'заметка...',
          label: 'заметка',
          onInput: (v) => { m.note = v; },
          onSubmit: submit,
        },
        {
          id: 'au-adm',
          type: 'button',
          x: 3,
          y: 9,
          text: m.admin ? '[● администратор]' : '[○ администратор]',
          onActivate: () => { m.admin = !m.admin; draw(); },
        },
        {
          id: 'au-exec',
          type: 'button',
          x: 3,
          y: 11,
          text: m.exec ? '[● запуск команд]' : '[○ запуск команд]',
          onActivate: () => { m.exec = !m.exec; draw(); },
        },
        ...modalFooterPair(
          w,
          h,
          { id: 'au-cancel', text: '[отмена]', onActivate: () => { state.modal = null; draw(); } },
          { id: 'au-ok', text: '[добавить]', intent: 'success', onActivate: submit },
          'au-act-dot'
        ),
      ],
    };
  }

  if (m.kind === 'confirm-remove' && m.user) {
    const u = m.user;
    const w = Math.min(state.cols - 2, 60);
    const h = 9;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      scrimTopRows: 0,
      x,
      y,
      width: w,
      height: h,
      label: 'удалить пользователя',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'cr-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'удалить доступ', color: PALETTE.muted },
        modalCloseBtn('cr-close', w),
        caption('cr-t', 3, 2, w - 6, u.username || u.id, PALETTE.foreground),
        caption('cr-id', 3, 3, w - 6, 'ID · ' + u.id),
        caption('cr-nodes', 3, 5, w - 6, 'доступ к нодам тоже'),
        caption('cr-warning', 3, 6, w - 6, 'будет отозван'),
        ...modalFooterPair(
          w,
          h,
          { id: 'cr-no', text: '[отмена]', onActivate: () => { state.modal = m.parent; draw(); } },
          {
            id: 'cr-ok',
            text: '[удалить]',
            intent: 'danger',
            onActivate: async () => {
              const id = u.id;
              state.modal = null;
              draw();
              await removeUser(id);
            },
          },
          'cr-act-dot'
        ),
      ],
    };
  }

  if (m.kind === 'user-detail' && m.user) {
    const u = state.users.find((x) => x.id === m.user.id) || m.user;
    const lim = {
      enabled: Boolean(u.limits?.enabled),
      codexMax: u.limits?.codexMax ?? 1900,
      agyMax: u.limits?.agyMax ?? 1900,
      claudeMax: u.limits?.claudeMax ?? 1900,
      restrictModels:
        u.limits?.restrictModels !== undefined
          ? Boolean(u.limits.restrictModels)
          : Boolean(u.limits?.enabled && !u.limits?.allowExpensive),
    };
    const lu = u.limitsUsage || null;
    const w = Math.min(state.cols - 2, 64);
    const h = Math.min(state.rows - 2, 23);
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const usage = u.usage || {};

    const stInfo = u.storage || { usedBytes: 0, quotaBytes: 2 * 1024 * 1024 * 1024 };
    const fmtBytes = (b) => {
      const n = Number(b || 0);
      if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
      if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
      return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    };
    const defaultQuotaMb = String(Math.round((stInfo.quotaBytes || 2 * 1024 * 1024 * 1024) / (1024 * 1024)));
    const saveNote = async () => {
      await upsertUser({ id: u.id, allowed: u.allowed, note: m.note ?? u.note ?? '' }, 'заметка сохранена');
    };
    const saveQuota = async () => {
      if (!u.allowed) return;
      const mb = Number(m.quotaMb !== undefined ? m.quotaMb : defaultQuotaMb);
      if (!Number.isFinite(mb) || mb < 10 || mb > 102400) {
        showNotice('квота должна быть от 10 до 102400 МБ');
        return;
      }
      await upsertUser({ id: u.id, quotaMb: Math.round(mb) }, `квота хранилища: ${Math.round(mb)} МБ`);
    };
    const toggleLimited = async () => {
      const nextEnabled = !lim.enabled;
      delete m.limCodex;
      delete m.limAgy;
      await upsertUser(
        { id: u.id, limits: { ...lim, enabled: nextEnabled, allowExpensive: !lim.restrictModels } },
        nextEnabled ? `${u.username || u.id}: лимит по квотам включён` : `${u.username || u.id}: лимит по квотам снят`
      );
    };
    const toggleRestrictModels = async () => {
      const nextRestrict = !lim.restrictModels;
      await upsertUser(
        { id: u.id, limits: { ...lim, restrictModels: nextRestrict, allowExpensive: !nextRestrict } },
        nextRestrict ? `${u.username || u.id}: дорогие модели и effort ограничены` : `${u.username || u.id}: ограничение моделей снято`
      );
    };
    const saveLimits = async () => {
      if (!u.allowed) return;
      const cx = Number(m.limCodex !== undefined ? m.limCodex : lim.codexMax);
      const ag = Number(m.limAgy !== undefined ? m.limAgy : lim.agyMax);
      const cl = Number(m.limClaude !== undefined ? m.limClaude : lim.claudeMax);
      if (!Number.isFinite(cx) || cx < 0 || cx > 1000000 || !Number.isFinite(ag) || ag < 0 || ag > 1000000 || !Number.isFinite(cl) || cl < 0 || cl > 1000000) {
        showNotice('максимум должен быть числом от 0 до 1000000');
        return;
      }
      delete m.limCodex;
      delete m.limAgy;
      delete m.limClaude;
      await upsertUser(
        {
          id: u.id,
          limits: {
            ...lim,
            enabled: true,
            codexMax: Math.round(cx),
            agyMax: Math.round(ag),
            claudeMax: Math.round(cl),
            allowExpensive: !lim.restrictModels,
          },
        },
        `лимиты обновлены: codex ${Math.round(cx)} · agy ${Math.round(ag)} · claude ${Math.round(cl)}`
      );
    };

    const tabs = { profile: 'профиль', rights: 'права', limits: 'лимиты', stats: 'статистика' };
    const tab = m.tab || 'profile';
    const inner = w - 6;
    const items = [
      { id: 'ud-box', type: 'box', x: 0, y: 0, width: w, height: h,
        title: fitText(u.username || u.id, w - 10, true), color: PALETTE.muted, dividers: [4] },
      modalCloseBtn('ud-close', w),
    ];
    const select = key => { m.tab = key; draw(); };
    if (inner >= 46) {
      let pos = 3;
      for (const [key, label] of Object.entries(tabs)) {
        const text = '[' + label + ']';
        items.push(action('ud-tab-' + key, pos, 2, text, () => select(key),
          { color: key === tab ? PALETTE.positive : PALETTE.muted }));
        pos += textWidth(text) + 2;
      }
    } else {
      items.push({ id: 'ud-tabs', type: 'menu', compact: true, x: 3, y: 2, label: 'раздел профиля',
        text: '[' + tabs[tab] + ']', color: PALETTE.positive,
        options: Object.entries(tabs).map(([key, label]) => ({
          text: (key === tab ? '● ' : '  ') + label, onActivate: () => select(key),
        })) });
    }
    const line = (key, row, text, tone) => items.push(caption('ud-' + key, 3, row, inner, text, tone));
    const pair = (key, row, title, value) => {
      const len = Math.min(textWidth(value), inner - 4);
      items.push(caption('ud-' + key + '-name', 3, row, inner - len - 1, title),
        caption('ud-' + key, w - 3 - len, row, len, value, PALETTE.foreground));
    };
    const input = (id, key, row, label, value, width, onSubmit) => items.push({
      id, type: 'input', x: w - 3 - width, y: row, width, label, value: m[key] ?? value,
      onInput: v => { m[key] = v; }, onSubmit,
    });
    const footer = (...buttons) => rightActions(items, w - 2, h - 1, buttons);
    const save = (id, fn) => action(id, 0, 0, '[сохранить]', fn, { disabled: !u.allowed });
    if (tab === 'profile') {
      pair('id', 6, 'ID', u.id);
      pair('active', 7, inner < 30 ? 'активен' : 'активность', formatDateTime(usage.lastActiveAt));
      line('nl', 9, 'заметка');
      input('ud-note', 'note', 10, 'заметка', u.note || '', inner, saveNote);
      line('storage', 12, 'диск · ' + fmtBytes(stInfo.usedBytes) + ' из ' + fmtBytes(stInfo.quotaBytes));
      line('quota-name', 14, 'квота в МБ');
      input('ud-quota', 'quotaMb', 14, 'квота в МБ', defaultQuotaMb, 8, saveQuota);
      items.push(action('ud-qsave', 3, 16, '[задать квоту]', saveQuota, { disabled: !u.allowed }));
      footer(action('ud-nodes', 0, 0, '[ноды]', () => nodeAction(m, 'list'), { disabled: !u.allowed }),
        action('ud-nsave', 0, 0, w < 34 ? '[сохранить]' : '[сохранить заметку]', saveNote));
    } else if (tab === 'rights') {
      Object.entries(rights).forEach(([key, spec], i) => {
        const row = 6 + i * 2;
        items.push(caption('ud-label-' + key, 3, row, inner - 7, spec.label),
          rightButton(u, key, w - 9, row, true));
      });
      if (u.admin && (!u.nodeOwner || state.me.owner === u.id)) items.push(action('ud-tokbtn', 3, 16, '[выдать токен админа]', () => issueTokenForAdmin(u.id)));
      footer(action('ud-remove', 0, 0, '[удалить доступ]', () => {
        state.modal = { kind: 'confirm-remove', user: u, parent: m };
        draw();
      }, { disabled: !u.allowed || state.me?.owner === u.id }));
    } else if (tab === 'limits') {
      const toggle = (key, y, title, enabled, fn) => items.push(
        caption(key + '-title', 3, y, inner - 7, title),
        action(key, w - 9, y, enabled ? '[вкл]' : '[выкл]', fn,
          { label: title, disabled: !u.allowed, color: enabled ? PALETTE.positive : PALETTE.muted }));
      toggle('ud-lim-en', 6, 'личные лимиты', lim.enabled, toggleLimited);
      toggle('ud-lim-mod', 8, 'дорогие модели', !lim.restrictModels, toggleRestrictModels);
      if (lim.enabled) {
        line('max', 10, 'максимум за неделю');
        for (const [engine, field, row, id] of [['codex', 'limCodex', 11, 'cx'], ['agy', 'limAgy', 13, 'ag'], ['claude', 'limClaude', 15, 'cl']]) {
          const used = lu?.weekly?.[engine + 'Used'];
          items.push(caption('ud-lim-' + id + 'l', 3, row, inner - 9,
            engine + (used == null ? '' : ' · ' + used), PALETTE.foreground));
          input('ud-lim-' + id, field, row, 'недельный максимум ' + engine, String(lim[engine + 'Max']), 8, saveLimits);
        }
        if (lu) {
          pair('5h', 17, 'за 5 часов', (lu.fiveHour?.usedPercent ?? 0) + '%');
          pair('week', 18, 'за неделю', (lu.weekly?.usedPercent ?? 0) + '%');
        }
        footer(save('ud-lim-save', saveLimits));
      }
    } else {
      pair('sessions', 6, 'диалоги', String(usage.sessionsCount || 0));
      pair('messages', 7, 'сообщения', String(usage.messagesCount || 0));
      pair('tokens', 8, 'токены', formatTokens(usage.totalTokens));
      pair('input', 9, 'входящие', formatTokens(usage.inputTokens));
      pair('output', 10, 'исходящие', formatTokens(usage.outputTokens));
    }
    return { id: 'modal-overlay', type: 'overlay', scrimTopRows: 0, x, y, width: w, height: h,
      label: 'профиль ' + (u.username || u.id), onDismiss: () => { state.modal = null; draw(); }, items };
  }

  if (m.kind === 'node-stats') {
    const panel = state.panels[m.nodeId] || (state.panel?.node?.id === m.nodeId ? state.panel : null);
    const node = panel?.node || state.managed.find((n) => n.id === m.nodeId) || { id: m.nodeId, engines: ['codex', 'agy', 'claude'] };
    const history = panel?.limitHistory || null;
    const allEngines = nodeChartEngines(node);
    const activeEngines = allEngines.filter((e) => m.engines?.[e] !== false);
    const statsUsers = collectNodeStatsUsers(history, allEngines, panel?.users);
    const ownerColors = new Map(statsUsers.map((u) => [u.id, u.color]));
    const userLabelMap = new Map(statsUsers.map((u) => [u.id, u.label]));

    const w = Math.max(40, Math.min(state.cols - 2, 92));
    const h = Math.max(18, Math.min(state.rows - 2, 26));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const plotRows = Math.max(5, Math.min(9, h - 12));
    const divChart = plotRows + 2;
    const divCtrl = divChart + 2;
    const nodeTitle = node.name ? `${node.name} · ${node.id}` : node.id;

    const items = [
      {
        id: 'ns-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: fitText('статистика · ' + nodeTitle, w - 10, true),
        color: PALETTE.muted,
        dividers: [divChart, divCtrl],
      },
      modalCloseBtn('ns-close', w),
    ];

    const selectedOwners = new Set(Object.entries(m.owners || {}).filter(([, v]) => v).map(([k]) => k));
    const rawUserSeries = Array.isArray(history?.userSeries) ? history.userSeries : [];
    const filteredUserSeries = rawUserSeries.filter(
      (s) => s && activeEngines.includes(s.engine) && selectedOwners.has(String(s.owner))
    );

    buildLimitChartPlot(items, {
      prefix: 'ns',
      scrollId: 'scroll-stats-chart',
      x: 0,
      y: 0,
      w,
      plotRows,
      engines: activeEngines,
      allEngines,
      history,
      legendRight: w - 6,
      showRemaining: m.showRemaining !== false,
      userSeries: filteredUserSeries,
      ownerColors,
      userLabelFor: (owner) => {
        const raw = String(userLabelMap.get(String(owner)) || owner).replace(/^@+/, '');
        return raw.length > 11 ? raw.slice(0, 10) + '…' : raw;
      },
      onScrollKey: (key) => {
        desiredStatsChartScrollKey = key;
      },
    });

    // Configurable legend controls row (engines, remaining toggle, user presets)
    const ctrlY = divChart + 1;
    let cx = 2;
    const tightCtrl = w < 68 || allEngines.length > 2;
    for (const eng of allEngines) {
      const on = m.engines?.[eng] !== false;
      const lbl = poolDisplayLabel(eng, tightCtrl);
      const text = (on ? '[● ' : '[○ ') + lbl + ']';
      items.push(action('ns-eng-' + eng, cx, ctrlY, text, () => {
        m.engines = { ...(m.engines || {}), [eng]: !on };
        draw();
      }, { color: on ? PALETTE.positive : PALETTE.muted, label: 'квота ' + lbl + (on ? ' · вкл' : ' · выкл') }));
      cx += textWidth(text) + 1;
    }
    const remOn = m.showRemaining !== false;
    const remText = remOn ? (tightCtrl ? '[● ост.]' : '[● остаток]') : (tightCtrl ? '[○ ост.]' : '[○ остаток]');
    if (cx + textWidth(remText) <= w - 18) {
      items.push(action('ns-rem', cx, ctrlY, remText, () => {
        m.showRemaining = !remOn;
        draw();
      }, { color: remOn ? PALETTE.positive : PALETTE.muted, label: 'линии остатка лимита' }));
    }

    const presetBtns = [
      action('ns-preset-top', 0, 0, '[топ]', () => {
        const top = statsUsers.filter((u) => u.maxPct >= 0.5).slice(0, 6);
        const pick = top.length ? top : statsUsers.slice(0, 6);
        m.owners = Object.fromEntries(pick.map((u) => [u.id, true]));
        draw();
      }, { label: 'показать топ пользователей' }),
      action('ns-preset-all', 0, 0, '[все]', () => {
        m.owners = Object.fromEntries(statsUsers.map((u) => [u.id, true]));
        draw();
      }, { label: 'показать всех пользователей' }),
      action('ns-preset-none', 0, 0, tightCtrl ? '[сброс]' : '[сбросить]', () => {
        m.owners = {};
        draw();
      }, { label: 'скрыть линии пользователей' }),
    ];
    rightActions(items, w - 2, ctrlY, presetBtns);

    // Scrollable per-user legend rows
    const listY = divCtrl + 1;
    const listH = Math.max(2, h - 1 - listY);
    const listInnerW = Math.max(10, w - 4);
    const legRows = [];
    if (!statsUsers.length) {
      legRows.push(caption('ns-empty', 1, 0, listInnerW, 'нет данных о расходе пользователей за цикл', PALETTE.muted));
    } else {
      statsUsers.forEach((u, idx) => {
        const on = Boolean(m.owners?.[u.id]);
        const pctParts = [];
        for (const eng of allEngines) {
          const val = u.weekly[eng];
          if (val != null && val > 0) {
            const tag = allEngines.length > 1 ? poolDisplayLabel(eng, true) + ' ' : '';
            pctParts.push(tag + formatWeeklyPct(val));
          }
        }
        const pctStr = pctParts.length ? pctParts.join(' · ') : '—';
        const pctW = textWidth(pctStr);
        const maxBtnW = Math.max(8, listInnerW - 2 - pctW - 2);
        const nameFit = fitText(u.label, Math.max(4, maxBtnW - 4), true);
        const btnText = (on ? '[● ' : '[○ ') + nameFit + ']';
        legRows.push(
          { id: 'ns-dot-' + u.id, type: 'text', x: 1, y: idx, width: 1, text: '●', color: on ? u.color : PALETTE.dim },
          action('ns-user-' + u.id, 3, idx, btnText, () => {
            const next = { ...(m.owners || {}) };
            if (next[u.id]) delete next[u.id];
            else next[u.id] = true;
            m.owners = next;
            draw();
          }, {
            color: on ? PALETTE.positive : PALETTE.muted,
            label: u.label + (on ? ' · скрыть на графике' : ' · показать на графике'),
          }),
          caption('ns-pct-' + u.id, Math.max(4, 1 + listInnerW - pctW), idx, pctW, pctStr, on ? PALETTE.foreground : PALETTE.muted),
        );
      });
    }
    items.push({
      id: 'scroll-stats-legend',
      type: 'scroll',
      x: 1,
      y: listY,
      width: w - 2,
      height: listH,
      contentRows: Math.max(1, statsUsers.length),
      label: 'легенда пользователей',
      items: legRows,
    });

    return {
      id: 'modal-overlay',
      type: 'overlay',
      scrimTopRows: 0,
      x,
      y,
      width: w,
      height: h,
      label: 'статистика ' + nodeTitle,
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items,
    };
  }

  return null;
}

const filters = { all: 'все', allowed: 'с доступом', admin: 'админы', exec: 'exec', limited: 'с лимитами' };
const sorts = { active: 'активность', tokens: 'токены', rights: 'права' };
const nodeFilters = { all: 'все', granted: 'с доступом' };
const nodeSorts = { access: 'доступ', usage: 'расход', name: 'имя' };

function formatWeeklyPct(val) {
  const n = Number(val);
  if (val == null || !Number.isFinite(n) || n <= 0) return '—';
  if (n < 1) return '<1%';
  return '~' + Math.round(n) + '%';
}

function openUser(user) {
  state.modal = { kind: 'user-detail', user, tab: 'profile', note: user.note || '' };
  draw();
}

function openUserNote(user) {
  state.modal = { kind: 'user-note', user, note: user.note || '' };
  draw();
}

function openCoreDefaults() {
  const d = state.coreDefaults || {};
  const lim = d.limits || {};
  state.modal = {
    kind: 'core-defaults',
    exec: Boolean(d.exec),
    quotaMb: String(d.quotaMb ?? 2048),
    limitsEnabled: Boolean(lim.enabled),
    restrictModels:
      lim.restrictModels !== undefined
        ? Boolean(lim.restrictModels)
        : Boolean(lim.enabled && !lim.allowExpensive),
    codexMax: String(lim.codexMax ?? 1900),
    agyMax: String(lim.agyMax ?? 1900),
    claudeMax: String(lim.claudeMax ?? 1900),
    busy: false,
    error: '',
  };
  draw();
}

function addContact() {
  state.modal = {
    kind: 'add-user',
    id: '',
    note: '',
    admin: false,
    exec: Boolean(state.coreDefaults?.exec),
  };
  draw();
  setTimeout(() => frame.focus('au-id'), 0);
}

function action(id, x, y, text, onActivate, extra = {}) {
  return { id, type: 'button', x, y, text, onActivate, color: PALETTE.muted, ...extra };
}

function caption(id, x, y, width, text, color = PALETTE.muted) {
  return { id, type: 'text', x, y, width, text: fitText(String(text), width, true), color };
}

// The border owns the separators, so the clickable area ends at the bracket.
function rightActions(items, right, y, actions) {
  let x = right;
  for (const a of [...actions].reverse()) {
    if (x < right) {
      x -= 3;
      items.push({ ...caption(a.id + '-sep', x, y, 3, ' · '), bg: PALETTE.background });
    }
    x -= textWidth(a.text);
    items.push({ ...a, x, y, bg: PALETTE.background });
  }
  return x;
}

const rights = {
  allow: { key: 'allowed', title: 'доступ', label: 'доступ к Amadeus' },
  adm: { key: 'admin', title: 'админ', label: 'права администратора' },
  exec: { key: 'exec', title: 'exec', label: 'запуск команд' },
};

function rightButton(u, name, x, y, full = false) {
  const { key, label } = rights[name];
  const me = state.me?.owner === u.id;
  const value = Boolean(u[key]);
  const disabled = name === 'allow' ? me : !u.allowed || (name === 'adm' && me);
  const on = u.allowed && value;
  const toggle = () => {
    const payload = { id: u.id, [key]: !value };
    if (name === 'allow' && value) Object.assign(payload, { admin: false, exec: false });
    return upsertUser(payload, `${u.username || u.id} · ${label} · ${value ? 'выкл' : 'вкл'}`);
  };
  const text = full ? (on ? '[вкл]' : '[выкл]') : (on ? '[●]' : '[○]');
  return action((full ? 'ud-' : 'u-') + name + '-' + u.id, x, y, text, toggle, {
    disabled, color: on ? PALETTE.positive : PALETTE.muted,
    label: `${u.username || u.id} · ${label} · ${on ? 'вкл' : 'выкл'}`,
  });
}

function userNote(u) {
  const note = (u.note || '').trim();
  // Default agent comments repeat the ID in the adjacent column.
  return ['exec: ' + u.id, 'admin: ' + u.id, u.id, u.username?.toLowerCase()].includes(note.toLowerCase()) ? '' : note;
}

function tableColumns(cols) {
  const gap = 2;
  const fields = [
    ['user', 'контакт', 18, 0],
    ['id', 'ID', 10, 2],
    ...Object.entries(rights).map(([id, r]) => [id, r.title, textWidth(r.title), id === 'allow' ? 1 : 4, 'center']),
    ['limit', 'лимит', 6, 8, 'right'],
    ['chat', 'чаты', 4, 5, 'right'],
    ['msg', 'сообщ.', 6, 5, 'right'],
    ['tok', 'токены', 6, 3, 'right'],
    ['act', 'активность', 14, 4, 'right'],
  ];
  let shown;
  let room;
  for (let priority = 8; priority >= 0; priority--) {
    shown = fields.filter(f => f[3] <= priority);
    room = cols - 4 - (shown.length - 1) * gap - shown.reduce((n, f) => n + f[2], 0);
    if (room >= 0) break;
  }
  shown[0][2] += Math.max(0, room);
  let x = 2;
  return shown.map(([key, title, width, , align]) => {
    const col = { key, title, width, x, align };
    x += width + gap;
    return col;
  });
}

function nodeTableColumns(cols, engines, pctPools = engines) {
  const gap = 2;
  const coreCols = tableColumns(cols);
  const shared = coreCols.filter(c => c.key === 'user' || c.key === 'id').map(c => ({ ...c }));
  const firstRightCore = coreCols.find(c => c.key !== 'user' && c.key !== 'id');
  const tight = cols < 44;
  const engGap = tight ? 1 : 2;
  const engSpecs = engines.map(engine => {
    const title = tight ? (engine === 'codex' ? 'cdx' : engine === 'claude' ? 'cld' : engine) : engine;
    const width = Math.max(3, textWidth(title));
    return { key: 'eng:' + engine, engine, title, width, align: 'center' };
  });
  const totalEngW = engSpecs.reduce((s, c) => s + c.width, 0) + Math.max(0, engSpecs.length - 1) * engGap;
  let rightX = firstRightCore ? firstRightCore.x : (shared.at(-1).x + shared.at(-1).width + gap);
  const overflow = rightX + totalEngW - (cols - 2);
  if (overflow > 0) {
    const shrink = Math.min(overflow, Math.max(0, shared[0].width - 10));
    shared[0].width -= shrink;
    for (let i = 1; i < shared.length; i++) shared[i].x -= shrink;
    rightX -= shrink;
  }
  const result = [...shared];
  let x = rightX;
  for (const spec of engSpecs) {
    result.push({ ...spec, x });
    x += spec.width + engGap;
  }
  const pctSpecs = pctPools.map(pool => {
    const title = poolDisplayLabel(pool, true) + ' %';
    return { key: 'pct:' + pool, usageEngine: pool, title, width: Math.max(5, textWidth(title)), align: 'right' };
  });
  if (pctSpecs.length) {
    const pctStart = x - engGap + gap;
    const totalPctW = pctSpecs.reduce((s, c) => s + c.width, 0) + (pctSpecs.length - 1) * engGap;
    if (pctStart + totalPctW <= cols - 2) {
      x = pctStart;
      for (const spec of pctSpecs) {
        result.push({ ...spec, x });
        x += spec.width + engGap;
      }
    }
  }
  if (!engSpecs.length) {
    const statusW = Math.max(6, cols - 2 - rightX);
    result.push({ key: 'node-status', title: 'статус', width: statusW, x: rightX, align: 'left' });
  } else {
    const statusX = x - engGap + gap;
    const statusW = cols - 2 - statusX;
    if (statusW >= 10) {
      result.push({ key: 'node-status', title: 'статус', width: statusW, x: statusX, align: 'left' });
    }
  }
  return result;
}

function wsTableColumns(cols) {
  const gap = 2;
  const coreCols = tableColumns(cols);
  const shared = coreCols.filter(c => c.key === 'user' || c.key === 'id').map(c => ({ ...c }));
  const firstRightCore = coreCols.find(c => c.key !== 'user' && c.key !== 'id');
  const accessW = 8;
  let rightX = firstRightCore ? firstRightCore.x : (shared.at(-1).x + shared.at(-1).width + gap);
  const overflow = rightX + accessW - (cols - 2);
  if (overflow > 0) {
    const shrink = Math.min(overflow, Math.max(0, shared[0].width - 10));
    shared[0].width -= shrink;
    for (let i = 1; i < shared.length; i++) shared[i].x -= shrink;
    rightX -= shrink;
  }
  const result = [...shared, { key: 'ws-access', title: 'доступ', width: accessW, x: rightX, align: 'center' }];
  const statusX = rightX + accessW + gap;
  const statusW = cols - 2 - statusX;
  if (statusW >= 10) {
    result.push({ key: 'ws-status', title: 'статус', width: statusW, x: statusX, align: 'left' });
  }
  return result;
}

function buildWsUserTable(items, headerY, bottom, panel) {
  const isAdmin = Boolean(state.me?.admin);
  const ws = panel?.workspace || null;
  const panelUsers = Array.isArray(panel?.users) ? panel.users : [];
  const panelUserMap = new Map(panelUsers.map(u => [u.id, u]));
  const cols = wsTableColumns(state.cols);
  const users = isAdmin ? getFilteredSortedUsers() : getFilteredSortedWsUsers(panel);
  const rows = [];
  const align = (c, text) => {
    const spare = Math.max(0, c.width - textWidth(text));
    return c.align === 'right' ? spare : c.align === 'center' ? Math.floor(spare / 2) : 0;
  };
  for (const c of cols) {
    const dx = align(c, c.title);
    items.push(caption('th-' + c.key, c.x + dx, headerY, c.width - dx, c.title));
  }
  const stride = 2;
  const sepW = Math.max(1, state.cols - 4);
  const waitingMsg = !ws ? (panel?.error || (state.tab ? 'загрузка…' : 'нет сред в управлении')) : '';
  const waitingColor = panel?.error ? PALETTE.amber : PALETTE.muted;

  users.forEach((u, index) => {
    const y = index * stride;
    const wsUser = panelUserMap.get(u.id);
    const isWsOwner = Boolean(ws && u.id === ws.owner);
    const isAllowed = isAdmin ? Boolean(u.allowed) : true;
    const granted = Boolean(isWsOwner || wsUser?.granted || wsUser?.enabled || wsUser?.access);
    for (const c of cols) {
      const x = c.x - 1;
      if (c.key === 'user') {
        const name = u.username || u.id;
        if (isAdmin) {
          const tag = state.me?.owner === u.id ? ' · я' : '';
          const note = userNote(u);
          const noteSlot = note ? 4 : 0;
          const btnText = '[' + fitText(name + tag, Math.max(4, c.width - 2 - noteSlot), true) + ']';
          rows.push(action('u-open-' + u.id, x, y, btnText,
            () => openUser(u), { label: 'открыть профиль ' + name, color: u.allowed ? PALETTE.positive : PALETTE.muted }));
          if (note) {
            rows.push(action('u-note-' + u.id, x + textWidth(btnText) + 1, y, '[?]',
              () => openUserNote(u), { label: 'заметка ' + name, color: PALETTE.muted }));
          }
        } else {
          const tag = isWsOwner ? '★ ' : '';
          rows.push(caption('contact-' + u.id, x, y, c.width, tag + name, PALETTE.foreground));
        }
      } else if (c.key === 'id') {
        const value = u.username ? u.id : '—';
        rows.push(caption('u-id-' + u.id, x, y, c.width, value, value === '—' ? PALETTE.dim : PALETTE.muted));
      } else if (c.key === 'ws-access') {
        const btnText = granted ? '[доступ]' : '[нет]';
        rows.push(action('ws-grant-' + u.id, x + align(c, btnText), y, btnText,
          () => changeWorkspaceAccess(panel, { action: 'grant', target: u.id, enabled: !granted }), {
            label: (u.username || u.id) + ' · ' + (granted ? 'доступ' : 'нет'),
            disabled: !ws || !isAllowed || isWsOwner || panel?.busy,
            color: granted ? PALETTE.positive : PALETTE.muted,
          }));
      } else if (c.key === 'ws-status') {
        if (waitingMsg) {
          if (index === 0) rows.push(caption('ws-tbl-status', x, y, c.width, waitingMsg, waitingColor));
        } else if (isWsOwner) {
          rows.push(caption('u-wst-' + u.id, x, y, c.width, '★ владелец', PALETTE.muted));
        } else if (!isAllowed) {
          rows.push(caption('u-wst-' + u.id, x, y, c.width, 'нет доступа', PALETTE.dim));
        }
      }
    }
    if (index < users.length - 1) {
      rows.push({
        id: 'u-sep-' + u.id,
        type: 'text',
        x: 1,
        y: y + 1,
        width: sepW,
        text: '┄'.repeat(sepW),
        color: PALETTE.line,
        alpha: 0.75,
      });
    }
  });
  if (!users.length) {
    const emptyMsg = waitingMsg || (state.loading ? 'загрузка…' : 'ничего не найдено');
    rows.push(caption('u-empty', 1, 0, sepW, emptyMsg, waitingMsg ? waitingColor : PALETTE.muted));
  }
  const scrollH = Math.max(1, bottom - (headerY + 2));
  items.push({
    id: 'scroll-users',
    type: 'scroll',
    x: 1,
    y: headerY + 2,
    width: state.cols - 1,
    height: scrollH,
    contentRows: Math.max(1, users.length ? users.length * stride - 1 : 1),
    label: 'доступ к среде',
    items: rows,
  });
  return users.length;
}

function buildUserTable(items, headerY, bottom, { isCore = true, panel = null } = {}) {
  if (!isCore && isWorkspaceTabId(state.tab)) return buildWsUserTable(items, headerY, bottom, panel);
  const isAdmin = Boolean(state.me?.admin);
  const node = !isCore ? panel?.node : null;
  const panelUsers = Array.isArray(panel?.users) ? panel.users : [];
  const panelUserMap = new Map(panelUsers.map(u => [u.id, u]));
  const weeklyByUser = !isCore ? (panel?.limitHistory?.weeklyByUser || {}) : null;
  const engines = node
    ? ['codex', 'agy', 'claude'].filter(e => node.engines.includes(e) || panelUsers.some(u => u.engines.includes(e)))
    : [];
  const pctPools = node ? nodeLimitPools({ ...node, engines }, panel?.limitHistory) : [];
  const cols = isCore ? tableColumns(state.cols) : nodeTableColumns(state.cols, engines, pctPools);
  const users = isAdmin ? getFilteredSortedUsers() : getFilteredSortedNodeUsers(panel);
  const rows = [];
  const align = (c, text) => {
    const spare = Math.max(0, c.width - textWidth(text));
    return c.align === 'right' ? spare : c.align === 'center' ? Math.floor(spare / 2) : 0;
  };
  for (const c of cols) {
    const dx = align(c, c.title);
    items.push(caption('th-' + c.key, c.x + dx, headerY, c.width - dx, c.title));
  }
  const stride = 2;
  const sepW = Math.max(1, state.cols - 4);
  const nodeWaitingMsg = !isCore && !node ? (panel?.error || (state.tab ? 'загрузка…' : 'нет нод в управлении')) : '';
  const nodeWaitingColor = panel?.error ? PALETTE.amber : PALETTE.muted;

  users.forEach((u, index) => {
    const y = index * stride;
    const usage = u.usage || {};
    const nodeUser = !isCore ? panelUserMap.get(u.id) : null;
    const isNodeOwner = Boolean(node && u.id === node.owner);
    const isAllowed = isAdmin ? Boolean(u.allowed) : true;
    const fields = {
      id: u.username ? u.id : '—',
      limit: u.limits?.enabled ? (u.limitsUsage?.weekly?.usedPercent ?? 0) + '%' : u.limits?.restrictModels ? 'модели' : '—',
      chat: String(usage.sessionsCount || 0), msg: String(usage.messagesCount || 0),
      tok: formatTokens(usage.totalTokens), act: formatDateTime(usage.lastActiveAt),
    };
    for (const c of cols) {
      const x = c.x - 1;
      if (c.key === 'user') {
        const name = u.username || u.id;
        if (isAdmin) {
          const tag = state.me?.owner === u.id ? ' · я' : '';
          const note = userNote(u);
          const noteSlot = note ? 4 : 0;
          const btnText = '[' + fitText(name + tag, Math.max(4, c.width - 2 - noteSlot), true) + ']';
          rows.push(action('u-open-' + u.id, x, y, btnText,
            () => openUser(u), { label: 'открыть профиль ' + name, color: u.allowed ? PALETTE.positive : PALETTE.muted }));
          if (note) {
            rows.push(action('u-note-' + u.id, x + textWidth(btnText) + 1, y, '[?]',
              () => openUserNote(u), { label: 'заметка ' + name, color: PALETTE.muted }));
          }
        } else {
          const tag = isNodeOwner ? '★ ' : '';
          rows.push(caption('contact-' + u.id, x, y, c.width, tag + name, PALETTE.foreground));
        }
      } else if (c.key === 'id') {
        const value = fields.id;
        rows.push(caption('u-id-' + u.id, x, y, c.width, value, value === '—' ? PALETTE.dim : PALETTE.muted));
      } else if (isCore && rights[c.key]) {
        rows.push(rightButton(u, c.key, x + align(c, '[●]'), y));
      } else if (!isCore && c.engine) {
        const on = Boolean(nodeUser?.engines?.includes(c.engine));
        rows.push(action('grant-' + c.engine + '-' + u.id, x + align(c, '[●]'), y, on ? '[●]' : '[○]',
          () => changeAccess(panel, { action: 'grant', target: u.id, engine: c.engine, enabled: !on }), {
            label: (u.username || u.id) + ' · ' + c.engine + (on ? ' · вкл' : ' · выкл'),
            disabled: !isAllowed || isNodeOwner || panel.busy || (!on && !node.engines.includes(c.engine)),
            color: on ? PALETTE.positive : PALETTE.muted,
          }));
      } else if (!isCore && c.usageEngine) {
        const value = formatWeeklyPct(weeklyByUser?.[u.id]?.[c.usageEngine]);
        const dx = align(c, value);
        rows.push(caption('u-pct-' + c.usageEngine + '-' + u.id, x + dx, y, c.width - dx, value,
          value === '—' ? PALETTE.dim : PALETTE.foreground));
      } else if (!isCore && c.key === 'node-status') {
        if (nodeWaitingMsg) {
          if (index === 0) rows.push(caption('node-tbl-status', x, y, c.width, nodeWaitingMsg, nodeWaitingColor));
        } else if (isNodeOwner) {
          rows.push(caption('u-nst-' + u.id, x, y, c.width, '★ владелец', PALETTE.muted));
        } else if (!isAllowed) {
          rows.push(caption('u-nst-' + u.id, x, y, c.width, 'нет доступа', PALETTE.dim));
        }
      } else if (isCore) {
        const value = fields[c.key];
        const dx = align(c, value);
        const tone = !value || value === '0' || value === '—' ? PALETTE.dim
          : ['id', 'act'].includes(c.key) ? PALETTE.muted : PALETTE.foreground;
        rows.push(caption('u-' + c.key + '-' + u.id, x + dx, y, c.width - dx, value, tone));
      }
    }
    if (index < users.length - 1) {
      rows.push({
        id: 'u-sep-' + u.id,
        type: 'text',
        x: 1,
        y: y + 1,
        width: sepW,
        text: '┄'.repeat(sepW),
        color: PALETTE.line,
        alpha: 0.75,
      });
    }
  });
  if (!users.length) {
    const emptyMsg = nodeWaitingMsg || (state.loading ? 'загрузка…' : 'ничего не найдено');
    rows.push(caption('u-empty', 1, 0, sepW, emptyMsg, nodeWaitingMsg ? nodeWaitingColor : PALETTE.muted));
  }
  const scrollH = Math.max(1, bottom - (headerY + 2));
  items.push({
    id: 'scroll-users',
    type: 'scroll',
    x: 1,
    y: headerY + 2,
    width: state.cols - 1,
    height: scrollH,
    contentRows: Math.max(1, users.length ? users.length * stride - 1 : 1),
    label: isCore ? 'пользователи' : 'доступ к движкам',
    items: rows,
  });
  return users.length;
}

function updateList(change) {
  Object.assign(state, change);
  draw();
  frame.scrollTo('scroll-users', 0);
}

function listMenu(id, key, labels, text) {
  return { id, type: 'menu', compact: true, text: '[' + text + ']', label: id === 'btn-sort' ? 'сортировка' : 'фильтр',
    color: PALETTE.muted, options: Object.entries(labels).map(([value, label]) => ({
      text: (state[key] === value ? '● ' : '  ') + label,
      onActivate: () => updateList({ [key]: value }),
    })) };
}

const HUB_DOMAIN_RE_UI = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const HUB_LOCAL_SUFFIX_RE_UI = /\.(?:local|lan|home\.arpa|internal|localhost)$/;
const HUB_AUTO_OPTIONS = [
  { value: 'stable', label: 'stable' },
  { value: 'beta', label: 'beta' },
  { value: 'off', label: 'выкл' },
];

function normalizeUiAutoUpdate(data) {
  if (data?.autoUpdate === 'stable' || data?.autoUpdate === 'beta' || data?.autoUpdate === 'off') {
    return data.autoUpdate;
  }
  if (data?.enabled === false) return 'off';
  return data?.channel === 'beta' ? 'beta' : 'stable';
}

function normalizeUiUpdateMode(raw) {
  return raw === 'fast' || raw === 'hard' ? raw : 'normal';
}

function applyCoreSettingsToModal(m, s) {
  const prevSafeRestart = m.settings?.safeRestart || null;
  m.settings = { ...s, safeRestart: s?.safeRestart || s?.restart || prevSafeRestart };
  if (!s?.supported) return;
  m.domains = Array.isArray(s.domains) ? [...s.domains] : (s.domain ? [s.domain] : []);
  m.lanEnabled = Boolean(s.lanEnabled);
  m.lanAddress = s.lanAddress || '';
  m.lanNodes = Boolean(s.lanEnabled && s.lanNodes);
  m.poll = Boolean(s.poll);
}

function applyHubStatusToModal(m, data, { preserveHubFields = false } = {}) {
  m.cfg = data;
  if (data?.safeRestart && m.settings) {
    m.settings = { ...m.settings, safeRestart: data.safeRestart };
  }
  const autoUpdate = normalizeUiAutoUpdate(data);
  const updateMode = normalizeUiUpdateMode(data?.updateMode);
  if (!preserveHubFields) {
    m.hub = {
      url: data.url || '',
      autoUpdate,
      updateMode,
    };
    m.restartMode = updateMode;
  }
  if (!data.ready) {
    m.hubSummary = 'ключ хаба не настроен';
  } else if (autoUpdate === 'off') {
    m.hubSummary = 'автообновление выключено';
  } else {
    m.hubSummary = data.error || (data.sequence ? `${autoUpdate} · релиз от ` + formatDateTime(data.sequence) : `${autoUpdate} · нет релизов`);
  }
}

function tryAddPendingHubDomain(m, target = 'domain') {
  const setMsg = (msg, isErr) => {
    if (target === 'status') {
      m.statusText = msg;
      m.statusTone = isErr ? 'amber' : 'muted';
    } else {
      m.domainStatus = msg;
      m.domainStatusError = isErr;
    }
  };
  const raw = String(m.newDomain || '').trim().toLowerCase();
  if (!raw) return true;
  if (raw.length > 253 || !HUB_DOMAIN_RE_UI.test(raw) || HUB_LOCAL_SUFFIX_RE_UI.test(raw)) {
    setMsg('неверный домен · укажи только хост, например core.example.org', true);
    return false;
  }
  if (m.domains.includes(raw)) {
    m.newDomain = '';
    setMsg('домен уже в списке', false);
    return true;
  }
  if (m.domains.length >= 20) {
    setMsg('слишком много доменов · максимум 20', true);
    return false;
  }
  m.domains.push(raw);
  m.newDomain = '';
  if (target !== 'status') {
    m.domainStatus = '';
    m.domainStatusError = false;
  }
  return true;
}

function getHubLanSuggestions(m) {
  const port = Number(m.settings?.listenPort) || 24881;
  const ips = Array.isArray(m.settings?.detectedLanIps) ? m.settings.detectedLanIps : [];
  const suggestions = [];
  const seen = new Set();
  const add = (label, value) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    suggestions.push({ label, value });
  };
  if (typeof location !== 'undefined' && location.protocol === 'http:') {
    const h = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const isLoopback = h === 'localhost' || h === '::1' || h.startsWith('127.');
    if (h && !isLoopback && location.origin) {
      add(location.origin, location.origin);
    }
  }
  for (const ip of ips) {
    add(ip, `http://${ip}:${port}`);
  }
  return suggestions;
}

const RESTART_MODE_ORDER = ['normal', 'fast', 'hard'];

function nextRestartMode(cur) {
  const idx = RESTART_MODE_ORDER.indexOf(cur);
  return RESTART_MODE_ORDER[(idx + 1) % RESTART_MODE_ORDER.length];
}

function getModalSafeRestart(m) {
  return m.cfg?.safeRestart || m.settings?.safeRestart || null;
}

function formatSafeRestartLine(rs) {
  if (!rs || !rs.state || rs.state === 'idle') return '';
  const active = Number(rs.totalActive) || 0;
  const queued = Number(rs.pendingQueuedCount ?? rs.queuedCount) || 0;
  const counts = [];
  if (active > 0) counts.push(`активных: ${active}`);
  if (queued > 0) counts.push(`очередь: ${queued}`);
  const tail = counts.length ? ` · ${counts.join(' · ')}` : '';
  if (rs.state === 'waiting') return `ожидание тишины · normal${tail}`;
  if (rs.state === 'draining') return `дрейн · fast${tail}`;
  if (rs.state === 'drained') return 'на паузе для замены контейнера';
  if (rs.state === 'restarting') return 'перезапуск core…';
  return `${rs.state}${tail}`;
}

function getHubCoreUpdateInfo(m) {
  const cu = m.cfg?.coreUpdate;
  if (!cu?.supported) return null;
  const rs = getModalSafeRestart(m);
  const autoUpdate = normalizeUiAutoUpdate(m.cfg);
  if (m.coreUpdateNote) {
    return { text: m.coreUpdateNote, canUpdate: false, restart: rs };
  }
  if (rs && rs.state && rs.state !== 'idle') {
    const target = cu.pendingNext ? ` → v${cu.pendingNext}` : '';
    return {
      text: `core v${cu.currentVersion}${target} · ${formatSafeRestartLine(rs)}`,
      canUpdate: false,
      restart: rs,
    };
  }
  if (autoUpdate === 'off') {
    return { text: 'автообновление выключено', canUpdate: false, restart: rs };
  }
  if (cu.availableVersion && !m.updateApplied) {
    return { text: `доступно обновление core v${cu.availableVersion} (${autoUpdate})`, canUpdate: true, restart: rs };
  }
  if (cu.lastError) {
    return { text: `ошибка · ${cu.lastError}`, canUpdate: false, restart: rs };
  }
  const note = !cu.latestVersion ? `нет данных хаба (${autoUpdate})` : `актуально · ${autoUpdate}`;
  return { text: note, canUpdate: false, restart: rs };
}

async function openHub() {
  const m = {
    kind: 'hub-settings',
    loading: true,
    tab: 'hub',
    settings: null,
    cfg: null,
    domains: [],
    newDomain: '',
    domainStatus: '',
    domainStatusError: false,
    lanEnabled: false,
    lanAddress: '',
    lanNodes: false,
    botToken: '',
    poll: false,
    hub: { url: '', autoUpdate: 'stable', updateMode: 'normal' },
    hubSummary: '',
    coreUpdateNote: '',
    updateApplied: false,
    restartMode: 'normal',
    statusText: '',
    statusTone: 'muted',
    busy: '',
    restarting: false,
    logsText: null,
  };
  state.modal = m;
  draw();
  try {
    const settings = await api('/admin/api/core/settings');
    const cfg = settings.hub || await api('/admin/api/hub');
    if (state.modal !== m) return;
    applyCoreSettingsToModal(m, settings);
    applyHubStatusToModal(m, { ...cfg, safeRestart: settings.safeRestart });
    m.tab = settings?.supported ? 'access' : 'hub';
    m.loading = false;
    draw();
  } catch (err) {
    if (state.modal === m) {
      state.modal = null;
      draw();
    }
    showNotice(err?.message || 'не удалось загрузить настройки');
  }
}

function hubSettingsModal(m) {
  const close = () => {
    state.modal = null;
    draw();
  };

  if (m.loading) {
    const w = Math.max(28, Math.min(state.cols - 2, 44));
    const h = 5;
    const msg = 'загрузка настроек…';
    return {
      id: 'modal-overlay',
      type: 'overlay',
      scrimTopRows: 0,
      x: Math.floor((state.cols - w) / 2),
      y: Math.floor((state.rows - h) / 2),
      width: w,
      height: h,
      label: 'настройки',
      onDismiss: close,
      items: [
        { id: 'hs-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'настройки', color: PALETTE.muted },
        modalCloseBtn('hs-close', w),
        caption('hs-loading', Math.max(2, Math.floor((w - textWidth(msg)) / 2)), 2, w - 4, msg, PALETTE.muted),
      ],
    };
  }

  const coreSupported = Boolean(m.settings?.supported);
  const w = Math.max(30, Math.min(state.cols - 2, 72));
  const h = Math.max(16, Math.min(state.rows - 2, coreSupported ? 28 : 23));
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.floor((state.rows - h) / 2);
  const inner = Math.max(18, w - 6);
  const divTop = 4;
  const divBottom = h - 3;
  const scrollY = 5;
  const scrollH = Math.max(4, divBottom - scrollY);
  const busy = Boolean(m.busy);

  const tabSpecs = coreSupported
    ? [
        { key: 'access', full: 'адреса и доступ', short: 'доступ' },
        { key: 'hub', full: 'хаб и обновления', short: 'хаб' },
        { key: 'service', full: 'обслуживание', short: 'сервис' },
      ]
    : [
        { key: 'hub', full: 'хаб и обновления', short: 'хаб' },
        { key: 'service', full: 'обслуживание', short: 'сервис' },
      ];
  const validKeys = tabSpecs.map((t) => t.key);
  const tab = validKeys.includes(m.tab) ? m.tab : validKeys[0];
  m.tab = tab;

  const setStatus = (text, tone = 'muted') => {
    m.statusText = text;
    m.statusTone = tone;
  };

  const addDomain = () => {
    if (busy) return;
    tryAddPendingHubDomain(m, 'domain');
    draw();
  };

  const checkDomains = async () => {
    if (busy) return;
    if (!tryAddPendingHubDomain(m, 'domain')) {
      draw();
      return;
    }
    if (!m.domains.length) {
      m.domainStatus = 'нет доменов для проверки';
      m.domainStatusError = true;
      draw();
      return;
    }
    m.busy = 'check-domain';
    m.domainStatus = m.domains.length > 1 ? 'проверка доменов…' : 'проверка домена…';
    m.domainStatusError = false;
    draw();
    try {
      const res = await api('/admin/api/core/check-domain', {
        method: 'POST',
        body: JSON.stringify({ domains: m.domains }),
      });
      if (state.modal !== m) return;
      const list = Array.isArray(res.results) && res.results.length
        ? res.results
        : [{ domain: res.domain, reachable: res.reachable, status: res.status, error: res.error }];
      m.domainStatus = list
        .map((r) =>
          r.reachable
            ? `${r.domain} · доступен · https://${r.domain}/app/`
            : `${r.domain} · недоступен · направь https://${r.domain} на порт core и сохрани заголовок host${r.error ? ' · ' + r.error : ''}`
        )
        .join('\n');
      m.domainStatusError = list.some((r) => !r.reachable);
    } catch (err) {
      if (state.modal !== m) return;
      m.domainStatus = err?.message || 'ошибка проверки доменов';
      m.domainStatusError = true;
    } finally {
      if (state.modal === m) {
        m.busy = '';
        draw();
      }
    }
  };

  const checkCoreUpdate = async () => {
    if (busy) return;
    m.busy = 'check-update';
    m.coreUpdateNote = 'проверка обновлений core…';
    draw();
    try {
      const data = await api('/admin/api/core/update', {
        method: 'POST',
        body: JSON.stringify({ action: 'check' }),
      });
      if (state.modal !== m) return;
      m.coreUpdateNote = '';
      applyHubStatusToModal(m, data, { preserveHubFields: true });
      setStatus(m.hubSummary, 'muted');
    } catch (err) {
      if (state.modal !== m) return;
      m.coreUpdateNote = '';
      setStatus(err?.message || 'ошибка проверки обновлений', 'amber');
    } finally {
      if (state.modal === m) {
        m.busy = '';
        draw();
      }
    }
  };

  const applyCoreUpdate = async (explicitMode = null) => {
    if (busy) return;
    const mode = explicitMode || m.restartMode || 'normal';
    m.busy = 'apply-update';
    m.coreUpdateNote = `загрузка и запуск обновления core (${mode})…`;
    draw();
    try {
      const res = await api('/admin/api/core/update', {
        method: 'POST',
        body: JSON.stringify({ action: 'apply', mode }),
      });
      if (state.modal !== m) return;
      m.updateApplied = true;
      m.coreUpdateNote = '';
      if (res.hub) {
        applyHubStatusToModal(
          m,
          { ...res.hub, safeRestart: res.restart || m.settings?.safeRestart || null },
          { preserveHubFields: true }
        );
      }
      setStatus(`обновление core до v${res.targetVersion} (${mode}) запланировано`, 'positive');
    } catch (err) {
      if (state.modal !== m) return;
      m.coreUpdateNote = '';
      setStatus(err?.message || 'ошибка обновления core', 'amber');
    } finally {
      if (state.modal === m) {
        m.busy = '';
        draw();
      }
    }
  };

  const cancelCoreRestart = async (source = 'restart') => {
    if (busy) return;
    m.busy = 'cancel-restart';
    setStatus('отмена перезапуска…', 'muted');
    draw();
    try {
      const endpoint = source === 'update' ? '/admin/api/core/update' : '/admin/api/core/restart';
      const res = await api(endpoint, {
        method: 'POST',
        body: JSON.stringify({ action: 'cancel' }),
      });
      if (state.modal !== m) return;
      m.updateApplied = false;
      m.restarting = false;
      m.coreUpdateNote = '';
      if (res.hub) {
        applyHubStatusToModal(
          m,
          { ...res.hub, safeRestart: res.restart || { state: 'idle' } },
          { preserveHubFields: true }
        );
      } else if (m.settings) {
        m.settings = { ...m.settings, safeRestart: res.restart || { state: 'idle' } };
        if (m.cfg) m.cfg = { ...m.cfg, safeRestart: res.restart || { state: 'idle' } };
      }
      setStatus('перезапуск отменён', 'positive');
    } catch (err) {
      if (state.modal !== m) return;
      setStatus(err?.message || 'не удалось отменить перезапуск', 'amber');
    } finally {
      if (state.modal === m) {
        m.busy = '';
        draw();
      }
    }
  };

  const downloadBackup = async () => {
    if (busy) return;
    m.busy = 'backup';
    setStatus('подготовка бэкапа бд…', 'muted');
    draw();
    try {
      const res = await fetch(ADMIN_BASE + '/api/backup/db', { credentials: 'include' });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const cd = res.headers.get('content-disposition') || '';
      const match = /filename="([^"]+)"/.exec(cd);
      const filename = match ? match[1] : 'amadeus-backup.db';
      const goApp = window.go?.main?.App;
      const native = goApp && typeof goApp.BeginSaveBlob === 'function' ? {
        beginSaveBlob: (name) => goApp.BeginSaveBlob(name),
        writeSaveBlobChunk: (id, b64) => goApp.WriteSaveBlobChunk(id, b64),
        finishSaveBlob: (id) => goApp.FinishSaveBlob(id),
        abortSaveBlob: (id) => goApp.AbortSaveBlob?.(id),
      } : null;
      const saved = await saveBlobNative(blob, filename, {
        native,
        android: window.AmadeusAndroid || null,
        showNotice,
      });
      if (saved?.handled) {
        if (state.modal === m) {
          if (saved.cancelled) setStatus('сохранение отменено', 'muted');
          else setStatus(`бд сохранена · ${saved.name || filename}`, 'positive');
        }
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      if (state.modal === m) setStatus(`бд сохранена · ${filename}`, 'positive');
    } catch (err) {
      if (state.modal === m) setStatus(err?.message || 'ошибка бэкапа бд', 'amber');
    } finally {
      if (state.modal === m) {
        m.busy = '';
        draw();
      }
    }
  };

  const loadCoreLogs = async () => {
    if (busy) return;
    m.busy = 'logs';
    setStatus('загрузка журнала…', 'muted');
    draw();
    try {
      const res = await api('/admin/api/core/logs');
      if (state.modal !== m) return;
      m.logsText = res.text || 'журнал пуст';
      setStatus('журнал обновлён', 'muted');
      m.busy = '';
      draw();
      setTimeout(() => {
        const ov = frame?.getNode?.('modal-overlay')?.view;
        const sc = ov?.getNode?.('hs-scroll-service');
        if (sc?.el) sc.el.scrollTop = sc.el.scrollHeight;
      }, 0);
      return;
    } catch (err) {
      if (state.modal === m) setStatus(err?.message || 'ошибка загрузки журнала', 'amber');
    } finally {
      if (state.modal === m && m.busy === 'logs') {
        m.busy = '';
        draw();
      }
    }
  };

  const restartCore = async (explicitMode = null) => {
    if (busy) return;
    const mode = explicitMode || m.restartMode || 'normal';
    m.busy = 'restart';
    setStatus(`перезапуск core (${mode})…`, 'muted');
    draw();
    try {
      const res = await api('/admin/api/core/restart', {
        method: 'POST',
        body: JSON.stringify({ mode }),
      });
      if (state.modal !== m) return;
      const rs = res.restart || null;
      m.restarting = rs?.state === 'restarting';
      if (res.hub) {
        applyHubStatusToModal(
          m,
          { ...res.hub, safeRestart: rs || m.settings?.safeRestart || null },
          { preserveHubFields: true }
        );
      } else if (rs && m.settings) {
        m.settings = { ...m.settings, safeRestart: rs };
        if (m.cfg) m.cfg = { ...m.cfg, safeRestart: rs };
      }
      setStatus(
        rs?.state === 'restarting'
          ? 'core перезапускается…'
          : `перезапуск core (${mode}) запланирован`,
        'positive'
      );
    } catch (err) {
      if (state.modal === m) setStatus(err?.message || 'ошибка перезапуска core', 'amber');
    } finally {
      if (state.modal === m) {
        m.busy = '';
        draw();
      }
    }
  };

  const save = async () => {
    if (busy) return;
    if (coreSupported) {
      if (!tryAddPendingHubDomain(m, 'status')) {
        m.tab = 'access';
        draw();
        return;
      }
      if (m.domains.length === 0 && !m.lanEnabled) {
        setStatus('нужен хотя бы один домен или включённый локальный доступ', 'amber');
        m.tab = 'access';
        draw();
        return;
      }
    }
    const hubUrl = String(m.hub.url || '').trim();
    if (!hubUrl) {
      setStatus('укажи адрес хаба', 'amber');
      m.tab = 'hub';
      draw();
      return;
    }
    const hubBody = {
      url: hubUrl,
      autoUpdate: m.hub.autoUpdate === 'beta' ? 'beta' : (m.hub.autoUpdate === 'off' ? 'off' : 'stable'),
      updateMode: normalizeUiUpdateMode(m.hub.updateMode),
    };

    m.busy = 'save';
    setStatus('сохранение…', 'muted');
    draw();
    try {
      const savedHub = await api('/admin/api/hub', { method: 'POST', body: JSON.stringify(hubBody) });
      let restarted = false;
      if (coreSupported) {
        const coreRes = await api('/admin/api/core/settings', {
          method: 'POST',
          body: JSON.stringify({
            domains: m.domains,
            lanEnabled: Boolean(m.lanEnabled),
            lanAddress: String(m.lanAddress || '').trim(),
            lanNodes: Boolean(m.lanEnabled && m.lanNodes),
            poll: Boolean(m.poll),
            botToken: String(m.botToken || '').trim(),
          }),
        });
        restarted = Boolean(coreRes.restarting);
        m.botToken = '';
        applyCoreSettingsToModal(m, coreRes);
      }
      applyHubStatusToModal(m, { ...savedHub, safeRestart: m.settings?.safeRestart || savedHub.safeRestart || null });
      if (state.modal !== m) return;
      m.busy = '';
      if (restarted) {
        m.restarting = true;
        setStatus('настройки сохранены · core перезапускается…', 'positive');
        draw();
      } else {
        state.modal = null;
        showNotice('настройки сохранены');
      }
    } catch (err) {
      if (state.modal !== m) return;
      m.busy = '';
      setStatus(err?.message || 'ошибка сохранения', 'amber');
      draw();
    }
  };

  const items = [
    {
      id: 'hs-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: 'настройки',
      color: PALETTE.muted,
      dividers: [divTop, divBottom],
    },
    modalCloseBtn('hs-close', w),
  ];

  // Tabs header row (y = 2)
  const selectTab = (key) => {
    m.tab = key;
    draw();
  };
  const fullTabsW = tabSpecs.reduce((sum, t, i) => sum + textWidth('[' + t.full + ']') + (i > 0 ? 2 : 0), 0);
  const shortTabsW = tabSpecs.reduce((sum, t, i) => sum + textWidth('[' + t.short + ']') + (i > 0 ? 2 : 0), 0);
  if (fullTabsW <= inner || shortTabsW <= inner) {
    const useFull = fullTabsW <= inner;
    let tx = 3;
    for (const t of tabSpecs) {
      const text = '[' + (useFull ? t.full : t.short) + ']';
      items.push(action('hs-tab-' + t.key, tx, 2, text, () => selectTab(t.key), {
        color: t.key === tab ? PALETTE.positive : PALETTE.muted,
        label: t.full,
      }));
      tx += textWidth(text) + 2;
    }
  } else {
    const activeSpec = tabSpecs.find((t) => t.key === tab) || tabSpecs[0];
    items.push({
      id: 'hs-tabs-menu',
      type: 'menu',
      compact: true,
      x: 3,
      y: 2,
      label: 'раздел настроек',
      text: '[' + fitText(activeSpec.full, Math.max(8, inner - 2), true) + ']',
      color: PALETTE.positive,
      options: tabSpecs.map((t) => ({
        text: (t.key === tab ? '● ' : '  ') + t.full,
        onActivate: () => selectTab(t.key),
      })),
    });
  }

  // Scrollable tab content (lx = 2 inside scroll x=1, width=w-1)
  const rows = [];
  const lx = 2;
  let r = 0;

  const pushText = (id, text, color = PALETTE.muted, width = inner) => {
    const lines = wrapWords(String(text || ''), Math.max(4, width));
    lines.forEach((line, idx) => {
      rows.push({
        id: lines.length === 1 ? id : `${id}-${idx}`,
        type: 'text',
        x: lx,
        y: r++,
        width: Math.max(4, width),
        text: line,
        color,
      });
    });
  };

  const pushDivider = (id) => {
    rows.push({
      id,
      type: 'text',
      x: lx,
      y: r++,
      width: inner,
      text: '─'.repeat(inner),
      color: PALETTE.line,
      alpha: 0.75,
    });
  };

  const pushToggle = (id, label, enabled, onToggle, isDisabled = false, labelColor = PALETTE.foreground) => {
    const btnText = enabled ? '[вкл]' : '[выкл]';
    const btnW = textWidth(btnText);
    const btnX = lx + inner - btnW;
    const lblMax = Math.max(6, inner - 8);
    const lines = wrapWords(label, lblMax);
    const baseY = r;
    lines.forEach((line, idx) => {
      rows.push({
        id: `${id}-lbl-${idx}`,
        type: 'text',
        x: lx,
        y: baseY + idx,
        width: lblMax,
        text: line,
        color: isDisabled ? PALETTE.dim : labelColor,
      });
    });
    rows.push(action(id, btnX, baseY, btnText, onToggle, {
      label: `${label} · ${enabled ? 'вкл' : 'выкл'}`,
      disabled: busy || isDisabled,
      color: enabled && !isDisabled ? PALETTE.positive : PALETTE.muted,
    }));
    r += Math.max(1, lines.length);
  };

  const pushButtonWrap = (buttons, gap = 2) => {
    let cx = lx;
    let placed = false;
    for (const btn of buttons) {
      const bw = textWidth(btn.text);
      if (placed && cx + bw > lx + inner) {
        r++;
        cx = lx;
      }
      rows.push(action(btn.id, cx, r, btn.text, btn.onActivate, {
        label: btn.label,
        disabled: btn.disabled,
        color: btn.color ?? PALETTE.muted,
      }));
      cx += bw + gap;
      placed = true;
    }
    if (placed) r++;
  };

  if (tab === 'access' && coreSupported) {
    // Section 1: HTTPS domains
    pushText('hs-dom-hdr', 'домены core · https', PALETTE.muted);
    r++;
    if (!m.domains.length) {
      pushText(
        'hs-dom-empty',
        m.lanEnabled
          ? 'домены не заданы · режим только lan'
          : 'домены не заданы · включи локальный доступ или добавь домен',
        PALETTE.dim
      );
    } else {
      m.domains.forEach((d, idx) => {
        const labelStr = idx === 0 ? `${d} · основной` : d;
        const priText = '[основной]';
        const remText = '[убрать]';
        const btnsW = (idx > 0 ? textWidth(priText) + 1 : 0) + textWidth(remText);
        if (textWidth(labelStr) + 2 + btnsW <= inner) {
          const remX = lx + inner - textWidth(remText);
          const priX = remX - 1 - textWidth(priText);
          const lblW = Math.max(4, (idx > 0 ? priX : remX) - lx - 1);
          rows.push(caption(`hs-dom-name-${idx}`, lx, r, lblW, labelStr, PALETTE.foreground));
          if (idx > 0) {
            rows.push(action(`hs-dom-pri-${idx}`, priX, r, priText, () => {
              const [moved] = m.domains.splice(idx, 1);
              m.domains.unshift(moved);
              draw();
            }, { disabled: busy, label: `сделать ${d} основным` }));
          }
          rows.push(action(`hs-dom-rem-${idx}`, remX, r, remText, () => {
            m.domains.splice(idx, 1);
            draw();
          }, { disabled: busy, label: `убрать домен ${d}` }));
          r++;
        } else {
          rows.push(caption(`hs-dom-name-${idx}`, lx, r++, inner, labelStr, PALETTE.foreground));
          const domBtns = [];
          if (idx > 0) {
            domBtns.push({
              id: `hs-dom-pri-${idx}`,
              text: priText,
              disabled: busy,
              label: `сделать ${d} основным`,
              onActivate: () => {
                const [moved] = m.domains.splice(idx, 1);
                m.domains.unshift(moved);
                draw();
              },
            });
          }
          domBtns.push({
            id: `hs-dom-rem-${idx}`,
            text: remText,
            disabled: busy,
            label: `убрать домен ${d}`,
            onActivate: () => {
              m.domains.splice(idx, 1);
              draw();
            },
          });
          pushButtonWrap(domBtns, 1);
        }
      });
    }
    r++;
    rows.push({
      id: 'hs-new-domain',
      type: 'input',
      x: lx,
      y: r++,
      width: inner,
      value: m.newDomain || '',
      placeholder: 'core.example.org',
      label: 'новый домен core',
      disabled: busy,
      onInput: (v) => { m.newDomain = v; },
      onSubmit: addDomain,
    });
    r++;
    pushButtonWrap([
      {
        id: 'hs-add-domain',
        text: '[добавить]',
        disabled: busy,
        label: 'добавить домен',
        onActivate: addDomain,
      },
      {
        id: 'hs-check-domain',
        text: m.busy === 'check-domain'
          ? '[проверка…]'
          : inner < 34 ? '[проверить]' : '[проверить домены]',
        disabled: busy,
        label: 'проверить доступность доменов',
        onActivate: checkDomains,
      },
    ]);
    if (m.domainStatus) {
      r++;
      pushText('hs-dom-st', m.domainStatus, m.domainStatusError ? PALETTE.amber : PALETTE.muted);
    }

    // Section 2: LAN access
    r++;
    pushDivider('hs-div-lan');
    r++;
    pushToggle('hs-lan-en', 'локальный доступ · http / lan', m.lanEnabled, () => {
      m.lanEnabled = !m.lanEnabled;
      draw();
    });
    const isHttpPage = typeof location !== 'undefined' && location.protocol === 'http:';
    if (isHttpPage && !m.lanEnabled && m.domains.length > 0) {
      r++;
      pushText(
        'hs-lan-warn',
        'после сохранения открой админку по https · убедись что прокси передаёт x-forwarded-proto: https',
        PALETTE.amber
      );
    }
    r++;
    const port = Number(m.settings?.listenPort) || 24881;
    const detectedIps = Array.isArray(m.settings?.detectedLanIps) ? m.settings.detectedLanIps : [];
    const lanPlaceholder = detectedIps[0] ? `http://${detectedIps[0]}:${port}` : `http://192.168.1.50:${port}`;
    pushText('hs-lan-addr-lbl', 'локальный адрес', m.lanEnabled ? PALETTE.muted : PALETTE.dim);
    rows.push({
      id: 'hs-lan-addr',
      type: 'input',
      x: lx,
      y: r++,
      width: inner,
      value: m.lanAddress || '',
      placeholder: lanPlaceholder,
      label: 'локальный адрес',
      disabled: busy,
      onInput: (v) => { m.lanAddress = v; },
      onSubmit: save,
    });
    const lanSuggestions = getHubLanSuggestions(m);
    if (lanSuggestions.length) {
      r++;
      pushText('hs-lan-ips-lbl', 'найденные ip', PALETTE.muted);
      pushButtonWrap(
        lanSuggestions.map((item, idx) => ({
          id: `hs-lan-ip-${idx}`,
          text: `[${fitText(item.label, Math.max(8, inner - 2), true)}]`,
          disabled: busy,
          label: `подставить ${item.value}`,
          onActivate: () => {
            m.lanAddress = item.value;
            m.lanEnabled = true;
            draw();
          },
        })),
        1
      );
    }
    r++;
    pushToggle(
      'hs-lan-nodes',
      inner < 36 ? 'ноды по http в локалке' : 'подключение нод по http в локалке',
      Boolean(m.lanEnabled && m.lanNodes),
      () => {
        m.lanNodes = !m.lanNodes;
        draw();
      },
      !m.lanEnabled
    );

    // Section 3: Telegram bot
    r++;
    pushDivider('hs-div-bot');
    r++;
    const botStatus = m.settings?.botConfigured
      ? `бот настроен · ${m.settings.botMasked || 'ok'}`
      : 'бот не настроен';
    pushText('hs-bot-lbl', `токен бота · ${botStatus}`, PALETTE.muted);
    rows.push({
      id: 'hs-bot-token',
      type: 'input',
      inputType: 'password',
      x: lx,
      y: r++,
      width: inner,
      value: m.botToken || '',
      placeholder: 'оставить пустым чтобы не менять',
      label: 'токен бота',
      disabled: busy,
      onInput: (v) => { m.botToken = v; },
      onSubmit: save,
    });
    r++;
    pushToggle('hs-core-poll', 'telegram poller', m.poll, () => {
      m.poll = !m.poll;
      draw();
    });
  } else if (tab === 'hub') {
    pushText('hs-hub-url-lbl', 'адрес хаба', PALETTE.muted);
    rows.push({
      id: 'hs-hub-url',
      type: 'input',
      x: lx,
      y: r++,
      width: inner,
      value: m.hub.url || '',
      placeholder: 'https://hub.example.org',
      label: 'адрес хаба',
      disabled: busy,
      onInput: (v) => { m.hub.url = v; },
      onSubmit: save,
    });
    r++;
    pushText('hs-hub-auto-lbl', 'автообновление', PALETTE.muted);
    pushButtonWrap(
      HUB_AUTO_OPTIONS.map((opt) => ({
        id: 'hs-hub-auto-' + opt.value,
        text: `[${opt.label}]`,
        color: m.hub.autoUpdate === opt.value ? PALETTE.positive : PALETTE.muted,
        disabled: busy,
        label: `автообновление · ${opt.label}`,
        onActivate: () => {
          m.hub.autoUpdate = opt.value;
          draw();
        },
      })),
      1
    );
    r++;
    pushText('hs-hub-mode-lbl', 'режим обновления', PALETTE.muted);
    pushButtonWrap(
      RESTART_MODE_ORDER.map((modeOpt) => ({
        id: 'hs-hub-mode-' + modeOpt,
        text: `[${modeOpt}]`,
        color: m.hub.updateMode === modeOpt ? PALETTE.positive : PALETTE.muted,
        disabled: busy,
        label: `режим обновления · ${modeOpt}`,
        onActivate: () => {
          m.hub.updateMode = modeOpt;
          m.restartMode = modeOpt;
          draw();
        },
      })),
      1
    );

    const coreUpd = getHubCoreUpdateInfo(m);
    if (coreUpd) {
      r++;
      pushDivider('hs-div-upd');
      r++;
      const cu = m.cfg.coreUpdate;
      const verParts = [`core v${cu.currentVersion}`, `веб /${cu.webVersion}`];
      if (cu.nodeVersion) verParts.push(`ноды v${cu.nodeVersion}`);
      pushText('hs-upd-vers', verParts.join(' · '), PALETTE.foreground);
      if (cu.image?.build && cu.image?.commit) {
        pushText('hs-image', `образ №${cu.image.build} · ${cu.image.commit.slice(0, 10)}`, PALETTE.muted);
      }
      pushText('hs-upd-st', coreUpd.text, PALETTE.muted);
      r++;
      const rs = coreUpd.restart;
      const rsState = rs?.state || 'idle';
      const updBtns = [];
      if (normalizeUiAutoUpdate(m.cfg) !== 'off') {
        updBtns.push({
          id: 'hs-upd-check',
          text: m.busy === 'check-update' ? '[проверка…]' : '[проверить]',
          disabled: busy,
          label: 'проверить обновления',
          onActivate: checkCoreUpdate,
        });
      }
      if (rsState === 'waiting' || rsState === 'draining' || rsState === 'drained') {
        const isCoreUpdateRestart = String(rs?.reason || '').startsWith('core-') || Boolean(cu.pendingNext);
        if (rsState === 'waiting') {
          updBtns.push({
            id: 'hs-upd-fast',
            text: '[fast]',
            color: PALETTE.positive,
            disabled: busy,
            label: 'ускорить перезапуск (drain + очередь)',
            onActivate: () => (isCoreUpdateRestart ? applyCoreUpdate('fast') : restartCore('fast')),
          });
        }
        if (rsState === 'waiting' || rsState === 'draining') {
          updBtns.push({
            id: 'hs-upd-hard',
            text: '[hard]',
            disabled: busy,
            label: 'принудительный перезапуск сейчас',
            onActivate: () => (isCoreUpdateRestart ? applyCoreUpdate('hard') : restartCore('hard')),
          });
        }
        updBtns.push({
          id: 'hs-upd-cancel',
          text: m.busy === 'cancel-restart' ? '[отмена…]' : '[отменить]',
          disabled: busy,
          label: 'отменить запланированное обновление',
          onActivate: () => cancelCoreRestart(isCoreUpdateRestart ? 'update' : 'restart'),
        });
      } else if (coreUpd.canUpdate) {
        const curMode = normalizeUiUpdateMode(m.hub.updateMode);
        updBtns.push({
          id: 'hs-upd-apply',
          text: m.busy === 'apply-update' ? '[обновление…]' : '[обновить core]',
          color: PALETTE.positive,
          disabled: busy,
          label: `загрузить и установить обновление core (${curMode})`,
          onActivate: () => applyCoreUpdate(curMode),
        });
      }
      if (updBtns.length) pushButtonWrap(updBtns);
    }
  } else {
    // tab === 'service'
    pushText('hs-srv-db-hdr', 'база данных', PALETTE.muted);
    r++;
    pushButtonWrap([
      {
        id: 'hs-backup-db',
        text: m.busy === 'backup' ? '[подготовка…]' : '[скачать бд]',
        disabled: busy,
        label: 'скачать резервную копию базы данных',
        onActivate: downloadBackup,
      },
    ]);

    if (coreSupported) {
      r++;
      pushDivider('hs-div-srv');
      r++;
      pushText('hs-srv-core-hdr', 'управление core', PALETTE.muted);
      const rs = getModalSafeRestart(m);
      const rsState = rs?.state || 'idle';
      if (rsState !== 'idle') {
        pushText('hs-srv-rs-st', formatSafeRestartLine(rs), PALETTE.foreground);
      }
      r++;
      const srvBtns = [
        {
          id: 'hs-core-logs',
          text: m.busy === 'logs'
            ? '[загрузка…]'
            : m.logsText !== null ? '[обновить журнал]' : '[журнал]',
          disabled: busy,
          label: 'показать журнал core',
          onActivate: loadCoreLogs,
        },
      ];
      if (rsState === 'waiting' || rsState === 'draining' || rsState === 'drained') {
        if (rsState === 'waiting') {
          srvBtns.push({
            id: 'hs-core-fast',
            text: '[fast]',
            color: PALETTE.positive,
            disabled: busy,
            label: 'ускорить перезапуск (drain + очередь)',
            onActivate: () => restartCore('fast'),
          });
        }
        if (rsState === 'waiting' || rsState === 'draining') {
          srvBtns.push({
            id: 'hs-core-hard',
            text: '[hard]',
            disabled: busy,
            label: 'принудительный перезапуск сейчас',
            onActivate: () => restartCore('hard'),
          });
        }
        srvBtns.push({
          id: 'hs-core-cancel',
          text: m.busy === 'cancel-restart' ? '[отмена…]' : '[отменить]',
          disabled: busy,
          label: 'отменить запланированный перезапуск',
          onActivate: () => cancelCoreRestart('restart'),
        });
      } else {
        const curMode = m.restartMode || 'normal';
        srvBtns.push({
          id: 'hs-core-mode',
          text: `[режим: ${curMode}]`,
          disabled: busy || m.restarting,
          label: `режим перезапуска: ${curMode}`,
          onActivate: () => {
            m.restartMode = nextRestartMode(curMode);
            draw();
          },
        });
        srvBtns.push({
          id: 'hs-core-restart',
          text: m.busy === 'restart' || m.restarting ? '[перезапуск…]' : '[перезапустить]',
          disabled: busy || m.restarting,
          label: `перезапустить core (${curMode})`,
          onActivate: () => restartCore(curMode),
        });
      }
      pushButtonWrap(srvBtns);

      if (m.logsText !== null) {
        r++;
        pushDivider('hs-div-logs');
        const copyText = '[копировать]';
        const hideText = '[скрыть]';
        const copyW = textWidth(copyText);
        const hideW = textWidth(hideText);
        const hdrLabel = 'журнал core';
        if (textWidth(hdrLabel) + 2 + copyW + 1 + hideW <= inner) {
          const hideX = lx + inner - hideW;
          const copyX = hideX - 1 - copyW;
          rows.push(
            caption('hs-logs-hdr', lx, r, copyX - lx - 1, hdrLabel, PALETTE.muted),
            action('hs-logs-copy', copyX, r, copyText, async () => {
              const ok = await copyTextToClipboard(m.logsText || '');
              setStatus(ok ? 'журнал скопирован' : 'не удалось скопировать журнал', ok ? 'positive' : 'amber');
              draw();
            }, { label: 'скопировать журнал' }),
            action('hs-logs-hide', hideX, r, hideText, () => {
              m.logsText = null;
              draw();
            }, { label: 'скрыть журнал' })
          );
          r++;
        } else {
          pushText('hs-logs-hdr', hdrLabel, PALETTE.muted);
          pushButtonWrap([
            {
              id: 'hs-logs-copy',
              text: copyText,
              label: 'скопировать журнал',
              onActivate: async () => {
                const ok = await copyTextToClipboard(m.logsText || '');
                setStatus(ok ? 'журнал скопирован' : 'не удалось скопировать журнал', ok ? 'positive' : 'amber');
                draw();
              },
            },
            {
              id: 'hs-logs-hide',
              text: hideText,
              label: 'скрыть журнал',
              onActivate: () => {
                m.logsText = null;
                draw();
              },
            },
          ], 1);
        }
        r++;
        const rawLines = String(m.logsText || '').split(/\r?\n/);
        rawLines.forEach((line, lineIdx) => {
          const wrapped = line ? wrapWords(line, inner) : [''];
          wrapped.forEach((wl, wi) => {
            rows.push({
              id: `hs-log-${lineIdx}-${wi}`,
              type: 'text',
              x: lx,
              y: r++,
              width: inner,
              text: wl,
              color: PALETTE.dim,
            });
          });
        });
      }
    }
  }

  items.push({
    id: `hs-scroll-${tab}`,
    type: 'scroll',
    fixedWidth: true,
    x: 1,
    y: scrollY,
    width: w - 1,
    height: scrollH,
    contentRows: Math.max(scrollH, r + 1),
    label: 'настройки',
    items: rows,
  });

  const statusLine = m.statusText || m.hubSummary || '';
  const statusColor = m.statusText
    ? (m.statusTone === 'amber' ? PALETTE.amber : m.statusTone === 'positive' ? PALETTE.positive : PALETTE.muted)
    : PALETTE.muted;
  if (statusLine) {
    items.push(caption('hs-status', 3, h - 2, w - 6, statusLine, statusColor));
  }

  items.push(...modalFooterPair(
    w,
    h,
    { id: 'hs-cancel', text: '[отмена]', onActivate: close },
    {
      id: 'hs-save',
      text: m.busy === 'save' ? '[сохранение…]' : '[сохранить]',
      color: PALETTE.positive,
      disabled: busy,
      onActivate: save,
    },
    'hs-act-dot'
  ));

  return {
    id: 'modal-overlay',
    type: 'overlay',
    scrimTopRows: 0,
    x,
    y,
    width: w,
    height: h,
    label: 'настройки',
    onDismiss: close,
    items,
  };
}

function buildHeaderBar(items) {
  const { cols } = state;
  const narrow = cols < 68;
  const appText = narrow ? '[Amadeus]' : '[webapp: Amadeus]';
  const tgText = narrow ? '[tg]' : '[tg: @KurisuMakise17Bot]';
  const showBot = typeof document === 'undefined' || !document.querySelector?.('meta[name="core-only"]');
  const tgW = showBot ? textWidth(tgText) : 0;
  const appW = textWidth(appText);
  const tgX = Math.max(1, cols - 1 - tgW);
  const appX = Math.max(1, tgX - 1 - appW);
  const brand = 'Kurisu';
  const brandW = Math.min(textWidth(brand), Math.max(4, appX - 2));
  items.push(
    caption('tb-brand', 1, 0, brandW, brand, PALETTE.foreground),
  );
  if (state.authed && state.me?.admin) {
    const reqCount = Array.isArray(state.accessRequests) ? state.accessRequests.length : 0;
    const reqX = 1 + brandW + 2;
    const reqAvail = appX - reqX - 1;
    const variants = reqCount > 0
      ? [`[запросы: ${reqCount}]`, `[запр: ${reqCount}]`, `[+${reqCount}]`]
      : ['[запросы]', '[запр]'];
    const reqText = variants.find(v => textWidth(v) <= reqAvail) || '';
    if (reqText) {
      items.push(
        action('tb-requests', reqX, 0, reqText, openAccessRequestsModal, {
          color: reqCount > 0 ? PALETTE.positive : PALETTE.muted,
          label: reqCount > 0 ? `запросы доступа (${reqCount})` : 'запросы доступа',
        }),
      );
    }
  }
  items.push(
    {
      id: 'tb-app',
      type: 'link',
      x: appX,
      y: 0,
      text: appText,
      href: '/app/',
      color: PALETTE.muted,
      label: 'открыть Amadeus',
    },
    {
      id: 'tb-tg',
      type: 'link',
      x: tgX,
      y: 0,
      text: tgText,
      href: 'https://t.me/KurisuMakise17Bot',
      color: PALETTE.muted,
      label: 'открыть @KurisuMakise17Bot в Telegram',
      onActivate: (e) => {
        e?.preventDefault?.();
        window.open('https://t.me/KurisuMakise17Bot', '_blank', 'noopener');
      },
    },
  );
  if (!showBot) items.pop();
}

function buildFooterBar(items, showAuth = true) {
  const { cols, rows } = state;
  const footY = rows - 1;
  const fsStr = String(state.fontSize);
  const fsW = textWidth(fsStr);
  const isMinFs = state.fontSize <= FONT_SIZES[0];
  const isMaxFs = state.fontSize >= FONT_SIZES[FONT_SIZES.length - 1];
  const fsTotalW = 3 + 1 + fsW + 1 + 3;

  let rightStart = cols - 1;
  if (showAuth && state.authed) {
    const outText = '[выйти]';
    const outW = textWidth(outText);
    const outX = cols - 1 - outW;
    items.push(action('ft-out', outX, footY, outText, logout, { label: 'выйти' }));
    rightStart = outX;
    if (state.me?.admin && rightStart > fsTotalW + 14) {
      const cfgText = '[настройки]';
      rightStart -= textWidth(cfgText) + 1;
      items.push(action('ft-hub', rightStart, footY, cfgText, openHub, { label: 'настройки' }));
    }

    const me = state.me?.username || state.me?.owner || '';
    const maxMeW = rightStart - 1 - fsTotalW - 3 - 2;
    if (me && maxMeW >= 3) {
      const meFit = fitText(me, maxMeW, true);
      const meW = textWidth(meFit);
      const meX = rightStart - 2 - meW;
      items.push(caption('ft-me', meX, footY, meW, meFit, PALETTE.muted));
      rightStart = meX;
    }


    const sepX = rightStart - 3;
    if (sepX - fsTotalW >= 1) {
      items.push(caption('ft-fs-sep', sepX, footY, 3, ' · ', PALETTE.muted));
      rightStart = sepX;
    } else {
      rightStart -= 1;
    }
  }

  const fsX = Math.max(1, rightStart - fsTotalW);
  items.push(
    action('ft-fs-minus', fsX, footY, '[-]', () => stepFontSize(-1), { disabled: isMinFs, label: 'уменьшить кегль' }),
    {
      id: 'ft-fs-val',
      type: 'text',
      x: fsX + 4,
      y: footY,
      width: fsW,
      text: fsStr,
      color: state.fontSize !== DEFAULT_ADMIN_FONT_SIZE ? PALETTE.light : PALETTE.foreground,
    },
    action('ft-fs-plus', fsX + 5 + fsW, footY, '[+]', () => stepFontSize(1), { disabled: isMaxFs, label: 'увеличить кегль' }),
  );
  rightStart = fsX;

  const noticeAvail = rightStart - 3;
  if (state.notice && noticeAvail >= 6) {
    const msg = fitText('✦ ' + state.notice, noticeAvail, true);
    const msgW = textWidth(msg);
    items.push(caption('ft-notice', 1, footY, msgW, msg, PALETTE.amber));
  }
}

function buildSummaryIsland(items, x, y, w, h, refresh, divRel = 2) {
  const sm = state.summary;
  const activeCount = Math.max(0, Number(sm.activeDialogs || 0));
  items.push({
    id: 'box-summary',
    type: 'box',
    x,
    y,
    width: w,
    height: h,
    title: 'сводка',
    color: PALETTE.muted,
    dividers: [divRel],
  });
  rightActions(items, x + w - 2, y, [refresh]);
  const inner = Math.max(10, w - 4);
  const colGap = w >= 36 ? 3 : 2;
  const col1W = Math.floor((inner - colGap) / 2);
  const col2W = inner - colGap - col1W;
  const col1X = x + 2;
  const col2X = col1X + col1W + colGap;

  const pairRow = (id, cx, cy, cw, lbl, rawVal, valColor = PALETTE.foreground) => {
    const val = String(rawVal ?? 0);
    const valW = Math.min(textWidth(val), Math.max(1, cw - 3));
    const lblW = Math.max(1, cw - valW - 1);
    items.push(
      caption(id + '-l', cx, cy, lblW, lbl, PALETTE.muted),
      caption(id + '-v', cx + cw - valW, cy, valW, val, valColor),
    );
  };

  pairRow(
    'sm-active',
    col1X,
    y + 1,
    inner,
    'активные диалоги',
    activeCount,
    activeCount > 0 ? PALETTE.positive : PALETTE.foreground,
  );
  if (divRel >= 4 && state.tab) {
    const onNode = Math.max(0, Number(sm.activeByNode?.[state.tab] || 0));
    pairRow('sm-active-node', col1X, y + 2, inner, '  на этой ноде', onNode, onNode > 0 ? PALETTE.positive : PALETTE.muted);
    if (divRel >= 5) {
      const aCodex = Math.max(0, Number(sm.activeByEngine?.codex || 0));
      const aAgy = Math.max(0, Number(sm.activeByEngine?.agy || 0));
      const aClaude = Math.max(0, Number(sm.activeByEngine?.claude || 0));
      pairRow('sm-active-cdx', col1X, y + 3, col1W, '  codex', aCodex, aCodex > 0 ? PALETTE.green : PALETTE.muted);
      pairRow('sm-active-agy', col2X, y + 3, col2W, 'agy', aAgy, aAgy > 0 ? (PALETTE.light || PALETTE.amber) : PALETTE.muted);
      if (aClaude > 0 && divRel >= 6) {
        pairRow('sm-active-cld', col1X, y + 4, col1W, '  claude', aClaude, '#fb923c');
      }
    }
  }

  const baseY = y + divRel + 1;
  pairRow('sm-allow', col1X, baseY, col1W, 'с доступом', sm.totalAllowed);
  pairRow('sm-adm', col1X, baseY + 1, col1W, 'админы', sm.totalAdmins);
  pairRow('sm-exec', col1X, baseY + 2, col1W, 'exec', sm.totalExec);
  pairRow('sm-lim', col2X, baseY, col2W, 'лимиты', sm.totalLimited);
  pairRow('sm-sess', col2X, baseY + 1, col2W, 'диалоги', sm.totalSessions);
  pairRow('sm-tok', col2X, baseY + 2, col2W, 'токены', formatTokens(sm.totalTokens));
}

function buildLimitChartPlot(items, opts) {
  buildSharedLimitChartPlot(items, {
    palette: PALETTE,
    cellMetrics,
    scrollKeyPrefix: state.tab || '',
    ...opts,
  });
}

function buildNodeLimitChart(items, x, y, w, plotRows, node, history, legendRight) {
  const engines = nodeChartEngines(node);
  buildLimitChartPlot(items, {
    prefix: 'cfg',
    scrollId: 'scroll-node-chart',
    x,
    y,
    w,
    plotRows,
    engines,
    allEngines: engines,
    history,
    legendRight,
    showRemaining: true,
    userSeries: [],
    onScrollKey: (key) => {
      desiredChartScrollKey = key;
    },
  });
}

function formatLimitBtn(limit, { spacedLimits, shortInf }) {
  if (!limit) return shortInf ? '[∞]' : '[без лимита]';
  const base = spacedLimits ? limit.personal + ' + ' + limit.shared : limit.personal + '+' + limit.shared;
  if (limit.total == null) return '[' + base + ']';
  return '[' + base + (spacedLimits ? ' ≤ ' : '≤') + limit.total + ']';
}

function measureNodeRightValues(node, { spacedLimits, engGap, shortEng, shortInf }) {
  const engines = Array.isArray(node?.engines) ? node.engines : [];
  if (!engines.length || !node?.limits) {
    return { agW: textWidth('нет активных движков'), defW: 0 };
  }
  let agW = 0;
  let defW = 0;
  for (let i = 0; i < engines.length; i++) {
    const engine = engines[i];
    const engLabel = shortEng ? (engine === 'codex' ? 'cdx' : engine === 'claude' ? 'cld' : engine) : engine;
    const limit = node.limits[engine];
    const limBtn = formatLimitBtn(limit, { spacedLimits, shortInf });
    const defBtn = '[● ' + engLabel + ']';
    if (i > 0) {
      agW += engGap;
      defW += engGap;
    }
    agW += textWidth(engLabel) + 1 + textWidth(limBtn);
    defW += textWidth(defBtn);
  }
  return { agW, defW };
}

function describeNodeUpdate(node) {
  const us = node?.updateStatus || null;
  const phase = us?.phase || (node?.online ? 'idle' : 'offline');
  const supported = Boolean(us && phase !== 'unsupported');
  const curVer = Number.isSafeInteger(us?.version) ? us.version : null;
  const hubVer = Number.isSafeInteger(us?.hubVersion) && us.hubVersion > 0 ? us.hubVersion : null;
  const jobTarget = Number.isSafeInteger(us?.target) && us.target > 0 ? us.target : null;
  const activePhase = ACTIVE_NODE_UPDATE_PHASES.has(phase);
  const targetVer = (activePhase || phase === 'failed' || phase === 'rolled-back')
    ? (jobTarget ?? hubVer)
    : (hubVer ?? jobTarget);
  const hasNewer = Boolean(curVer != null && targetVer != null && targetVer > curVer);
  const upToDate = Boolean(curVer != null && hubVer != null && curVer >= hubVer && !activePhase);

  let versionText = '';
  if (curVer != null && targetVer != null && targetVer > curVer) {
    versionText = `v${curVer} -> v${targetVer}`;
  } else if (phase === 'updated' && Number.isSafeInteger(us?.fromVersion) && curVer != null && curVer > us.fromVersion) {
    versionText = `v${us.fromVersion} -> v${curVer}`;
  } else if (curVer != null) {
    versionText = `v${curVer}`;
  }

  const phaseLabels = {
    checking: 'проверка…',
    waiting: 'ожидание',
    draining: 'дрейн',
    switching: 'переключение…',
    updated: 'обновлена',
    current: 'актуальна',
    'rolled-back': 'откат',
    failed: 'ошибка',
    offline: 'не в сети',
    unsupported: 'нужен новый образ',
  };
  let phaseText = phaseLabels[phase] || '';
  if (phase === 'idle') {
    if (hasNewer) phaseText = 'доступно';
    else if (upToDate) phaseText = 'актуальна';
  }

  const activeCnt = Number(us?.active) || 0;
  const queuedCnt = Number(us?.queued) || 0;
  let countsText = '';
  let countsShort = '';
  if (phase === 'waiting' || phase === 'draining') {
    const parts = [];
    const shortParts = [];
    if (activeCnt > 0 || queuedCnt === 0) {
      parts.push(`акт ${activeCnt}`);
      shortParts.push(`а:${activeCnt}`);
    }
    if (queuedCnt > 0) {
      parts.push(`очер ${queuedCnt}`);
      shortParts.push(`о:${queuedCnt}`);
    }
    countsText = parts.join(' · ');
    countsShort = shortParts.join(' ');
  }

  const controls = [];
  if (supported) {
    if (phase === 'waiting') {
      controls.push(
        { id: 'node-upd-drain', text: '[дрейн]', color: PALETTE.muted, label: 'ускорить обновление: дрейн', change: { action: 'update-now', mode: 'fast' } },
        { id: 'node-upd-cancel', text: '[отмена]', color: PALETTE.muted, label: 'отменить обновление ноды', change: { action: 'update-cancel' } },
      );
    } else if (phase === 'draining') {
      controls.push(
        { id: 'node-upd-abort', text: '[прервать]', color: PALETTE.muted, label: 'прервать ходы и обновить сейчас', change: { action: 'update-now', mode: 'hard' } },
        { id: 'node-upd-cancel', text: '[отмена]', color: PALETTE.muted, label: 'отменить обновление ноды', change: { action: 'update-cancel' } },
      );
    } else if (phase === 'checking') {
      controls.push(
        { id: 'node-upd-cancel', text: '[отмена]', color: PALETTE.muted, label: 'отменить обновление ноды', change: { action: 'update-cancel' } },
      );
    } else if (phase !== 'switching' && node?.online && (hasNewer || phase === 'failed' || phase === 'rolled-back')) {
      controls.push(
        { id: 'node-upd-now', text: '[обновить]', color: PALETTE.positive, label: 'обновить ноду сейчас', change: { action: 'update-now' } },
      );
    }
  }

  const statusParts = [versionText, phaseText, countsText].filter(Boolean);
  const shortParts = [versionText, phaseText, countsShort].filter(Boolean);
  const statusColor = (phase === 'failed' || phase === 'rolled-back')
    ? PALETTE.amber
    : (phase === 'updated' || phase === 'current' || (phase === 'idle' && upToDate))
      ? PALETTE.positive
      : activePhase
        ? PALETTE.foreground
        : PALETTE.muted;

  return {
    us,
    phase,
    supported,
    activePhase,
    hasNewer,
    upToDate,
    versionText,
    phaseText,
    countsText,
    countsShort,
    statusText: statusParts.join(' · '),
    statusShort: shortParts.join(' · '),
    statusColor,
    controls,
  };
}

function planNodeUpdateLayout(w, node) {
  if (!node) return { rows: 0, info: null, singleLine: true, useShortLbl: false };
  const inner = Math.max(8, w - 4);
  const info = describeNodeUpdate(node);
  if (!info.supported) {
    return { rows: 1, info, singleLine: true, useShortLbl: w < 44 };
  }
  const autoOn = node.autoUpdate !== false;
  const btnW = textWidth(autoOn ? '[вкл]' : '[выкл]');
  const fullPrefixW = textWidth('автообновление') + 1 + btnW;
  const shortPrefixW = textWidth('обновл.') + 1 + btnW;
  const controlsW = info.controls.length
    ? info.controls.reduce((sum, c, idx) => sum + textWidth(c.text) + (idx ? 1 : 0), 0)
    : 0;
  const statusW = info.statusText ? textWidth(' · ' + info.statusText) : 0;
  const ctrlGap = controlsW > 0 ? 2 : 0;

  if (fullPrefixW + statusW + ctrlGap + controlsW <= inner) {
    return { rows: 1, info, singleLine: true, useShortLbl: false };
  }
  if (shortPrefixW + statusW + ctrlGap + controlsW <= inner) {
    return { rows: 1, info, singleLine: true, useShortLbl: true };
  }
  const useShortLbl = w < 46 || (fullPrefixW + Math.min(statusW, 24) > inner);
  const needSecondRow = info.controls.length > 0 || (statusW > 0 && shortPrefixW + 6 > inner);
  return { rows: needSecondRow ? 2 : 1, info, singleLine: false, useShortLbl };
}

function renderNodeUpdateRow(items, m, node, layout, ix, inner, rightEdge, hintY) {
  const updLayout = layout.updLayout;
  if (!updLayout || updLayout.rows <= 0 || !updLayout.info) return;
  const info = updLayout.info;
  const updY = hintY - updLayout.rows;
  if (!info.supported) {
    const lbl = updLayout.useShortLbl ? 'обновл.' : 'обновление';
    const note = info.phaseText || '—';
    items.push(caption('cfg-node-upd-unsup', ix, updY, inner, fitText(`${lbl} · ${note}`, inner, true), PALETTE.muted));
    return;
  }
  const autoOn = node.autoUpdate !== false;
  const updLbl = updLayout.useShortLbl ? 'обновл.' : 'автообновление';
  const updLblW = textWidth(updLbl);
  const btnText = autoOn ? '[вкл]' : '[выкл]';
  const btnW = textWidth(btnText);
  items.push(
    caption('cfg-node-upd-lbl', ix, updY, updLblW, updLbl, PALETTE.muted),
    action('node-auto-update', ix + updLblW + 1, updY, btnText,
      () => changeAccess(m, { action: 'auto-update', enabled: !autoOn }), {
        color: autoOn ? PALETTE.positive : PALETTE.muted,
        disabled: m.busy,
        label: `автообновление ноды · ${autoOn ? 'вкл' : 'выкл'}`,
      })
  );

  let cursorX = ix + updLblW + 1 + btnW;
  const controlsW = info.controls.length
    ? info.controls.reduce((sum, c, idx) => sum + textWidth(c.text) + (idx ? 1 : 0), 0)
    : 0;

  if (updLayout.singleLine) {
    const statusMaxW = rightEdge - cursorX - (controlsW ? controlsW + 2 : 0);
    if (info.statusText && statusMaxW >= 4) {
      const shown = fitText(` · ${info.statusText}`, statusMaxW, true);
      const shownW = textWidth(shown);
      items.push(caption('cfg-node-upd-st', cursorX, updY, shownW, shown, info.statusColor));
      cursorX += shownW;
    }
    if (info.controls.length) {
      let cx = Math.min(rightEdge - controlsW, cursorX + 2);
      if (cx < cursorX + 1) cx = cursorX + 1;
      for (const ctrl of info.controls) {
        const cw = textWidth(ctrl.text);
        if (cx + cw > rightEdge) break;
        items.push(action(ctrl.id, cx, updY, ctrl.text,
          () => changeAccess(m, ctrl.change), {
            color: ctrl.color,
            disabled: m.busy,
            label: ctrl.label,
          }));
        cx += cw + 1;
      }
    }
    return;
  }

  const row1Avail = rightEdge - cursorX;
  let countsShownOnRow1 = false;
  if (info.statusText && row1Avail >= 6) {
    const fullStr = ` · ${info.statusText}`;
    const shortStr = ` · ${info.statusShort}`;
    const picked = textWidth(fullStr) <= row1Avail
      ? fullStr
      : (textWidth(shortStr) <= row1Avail ? shortStr : fitText(shortStr, row1Avail, true));
    countsShownOnRow1 = Boolean(info.countsText && (picked === fullStr || picked === shortStr));
    items.push(caption('cfg-node-upd-st', cursorX, updY, row1Avail, picked, info.statusColor));
  }
  if (updLayout.rows >= 2) {
    const updY2 = updY + 1;
    if (info.controls.length) {
      let cx = ix;
      for (const ctrl of info.controls) {
        const cw = textWidth(ctrl.text);
        if (cx + cw > rightEdge) break;
        items.push(action(ctrl.id, cx, updY2, ctrl.text,
          () => changeAccess(m, ctrl.change), {
            color: ctrl.color,
            disabled: m.busy,
            label: ctrl.label,
          }));
        cx += cw + 1;
      }
      if (!countsShownOnRow1 && info.countsText && cx + 4 < rightEdge) {
        const restW = rightEdge - cx;
        const extra = textWidth(`· ${info.countsText}`) <= restW
          ? `· ${info.countsText}`
          : fitText(`· ${info.countsShort}`, restW, true);
        items.push(caption('cfg-node-upd-cnt', cx, updY2, restW, extra, PALETTE.muted));
      }
    } else if (info.statusText) {
      items.push(caption('cfg-node-upd-st2', ix, updY2, inner,
        fitText(info.statusText, inner, true), info.statusColor));
    }
  }
}

function planNodeSettingsLayout(w, node) {
  const inner = Math.max(8, w - 4);
  const mine = Boolean(node?.mine);
  const fullDelW = textWidth('управление') + 1 + textWidth('[владелец и админы]');
  const shortDelW = textWidth('управление') + 1 + textWidth('[+ админы]');
  const ownerMinW = mine ? 0 : Math.min(26, Math.max(16, textWidth('владелец: ' + (node?.owner || '—'))));

  const tiers = [
    { shortDel: false, defLabel: 'по умолчанию', spacedLimits: true, engGap: 2, shortEng: false, shortInf: false },
    { shortDel: false, defLabel: 'по умолчанию', spacedLimits: false, engGap: 2, shortEng: false, shortInf: true },
    { shortDel: false, defLabel: 'по умолч.', spacedLimits: false, engGap: 2, shortEng: false, shortInf: true },
    { shortDel: true, defLabel: 'по умолчанию', spacedLimits: false, engGap: 2, shortEng: false, shortInf: true },
    { shortDel: true, defLabel: 'по умолч.', spacedLimits: false, engGap: 1, shortEng: false, shortInf: true },
    { shortDel: true, defLabel: 'умолч.', spacedLimits: false, engGap: 1, shortEng: true, shortInf: true },
  ];

  const updLayout = planNodeUpdateLayout(w, node);
  const updRows = updLayout.rows;
  for (const t of tiers) {
    const leftMinW = mine ? (t.shortDel ? shortDelW : fullDelW) : ownerMinW;
    const rightValOffset = textWidth(t.defLabel) + 1;
    const { agW, defW } = measureNodeRightValues(node, t);
    const rightNeedW = rightValOffset + Math.max(agW, defW);
    if (leftMinW + 2 + rightNeedW <= inner) {
      const minCol2Rel = leftMinW + 2;
      const maxCol2Rel = Math.max(minCol2Rel, inner - rightNeedW);
      const col2Rel = Math.max(minCol2Rel, Math.min(maxCol2Rel, Math.floor(inner / 2)));
      return {
        twoCols: true,
        rows: 2 + updRows,
        updLayout,
        ...t,
        leftMinW,
        leftAvail: col2Rel - 2,
        col2Rel,
        rightValOffset,
      };
    }
  }

  const tight = w < 46;
  return {
    twoCols: false,
    rows: (mine ? 4 : 3) + updRows,
    updLayout,
    shortDel: inner < fullDelW,
    defLabel: tight ? 'умолч.' : (inner < 36 ? 'по умолч.' : 'по умолчанию'),
    spacedLimits: !tight,
    engGap: tight ? 1 : 2,
    shortEng: tight,
    shortInf: tight,
    leftMinW: inner,
    leftAvail: inner,
    col2Rel: 0,
    rightValOffset: 0,
  };
}

function getWsHint(m, ws) {
  if (!m || !ws) return null;
  if (m.nameError) return { text: m.nameError, color: PALETTE.amber };
  if (m.nameSaved) return { text: ws.name ? 'имя сохранено' : 'имя сброшено', color: PALETTE.positive };
  if (ws.updateStatus?.error) return { text: `обновление: ${ws.updateStatus.error}`, color: PALETTE.amber };
  if (!ws.online) return { text: 'среда не в сети', color: PALETTE.muted };
  return null;
}

function planWsSettingsLayout(w, ws) {
  const inner = Math.max(8, w - 4);
  const mine = Boolean(ws?.mine);
  const fullDelW = textWidth('управление') + 1 + textWidth('[владелец и админы]');
  const shortDelW = textWidth('управление') + 1 + textWidth('[+ админы]');
  const ownerMinW = mine ? 0 : Math.min(26, Math.max(16, textWidth('владелец: ' + (ws?.owner || '—'))));
  const updLayout = planNodeUpdateLayout(w, ws);
  const updRows = updLayout.rows;

  const tiers = [
    { shortDel: false, defLabel: 'по умолчанию' },
    { shortDel: false, defLabel: 'по умолч.' },
    { shortDel: true, defLabel: 'по умолчанию' },
    { shortDel: true, defLabel: 'по умолч.' },
    { shortDel: true, defLabel: 'умолч.' },
  ];
  const defBtnW = textWidth('[выкл]');
  for (const t of tiers) {
    const leftMinW = mine ? (t.shortDel ? shortDelW : fullDelW) : ownerMinW;
    const rightNeedW = textWidth(t.defLabel) + 1 + defBtnW;
    if (leftMinW + 2 + rightNeedW <= inner) {
      const minCol2Rel = leftMinW + 2;
      const maxCol2Rel = Math.max(minCol2Rel, inner - rightNeedW);
      const col2Rel = Math.max(minCol2Rel, Math.min(maxCol2Rel, Math.floor(inner / 2)));
      return {
        twoCols: true,
        rows: (mine ? 2 : 1) + updRows,
        updLayout,
        ...t,
        leftAvail: col2Rel - 2,
        col2Rel,
      };
    }
  }
  const tight = w < 46;
  return {
    twoCols: false,
    rows: (mine ? 3 : 2) + updRows,
    updLayout,
    shortDel: inner < fullDelW,
    defLabel: tight ? 'умолч.' : (inner < 36 ? 'по умолч.' : 'по умолчанию'),
    leftAvail: inner,
    col2Rel: 0,
  };
}

function renderWsUpdateRow(items, m, ws, layout, ix, inner, rightEdge, hintY) {
  const updLayout = layout.updLayout;
  if (!updLayout || updLayout.rows <= 0 || !updLayout.info) return;
  const info = updLayout.info;
  const updY = hintY - updLayout.rows;
  if (!info.supported) {
    const lbl = updLayout.useShortLbl ? 'обновл.' : 'обновление';
    const note = info.phaseText || '—';
    items.push(caption('cfg-ws-upd-unsup', ix, updY, inner, fitText(`${lbl} · ${note}`, inner, true), PALETTE.muted));
    return;
  }
  const autoOn = ws.autoUpdate !== false;
  const updLbl = updLayout.useShortLbl ? 'обновл.' : 'автообновление';
  const updLblW = textWidth(updLbl);
  const btnText = autoOn ? '[вкл]' : '[выкл]';
  const btnW = textWidth(btnText);
  items.push(
    caption('cfg-ws-upd-lbl', ix, updY, updLblW, updLbl, PALETTE.muted),
    action('ws-auto-update', ix + updLblW + 1, updY, btnText,
      () => changeWorkspaceAccess(m, { action: 'auto-update', enabled: !autoOn }), {
        color: autoOn ? PALETTE.positive : PALETTE.muted,
        disabled: m.busy,
        label: `автообновление среды · ${autoOn ? 'вкл' : 'выкл'}`,
      })
  );

  let cursorX = ix + updLblW + 1 + btnW;
  const controlsW = info.controls.length
    ? info.controls.reduce((sum, c, idx) => sum + textWidth(c.text) + (idx ? 1 : 0), 0)
    : 0;

  if (updLayout.singleLine) {
    const statusMaxW = rightEdge - cursorX - (controlsW ? controlsW + 2 : 0);
    if (info.statusText && statusMaxW >= 4) {
      const shown = fitText(` · ${info.statusText}`, statusMaxW, true);
      const shownW = textWidth(shown);
      items.push(caption('cfg-ws-upd-st', cursorX, updY, shownW, shown, info.statusColor));
      cursorX += shownW;
    }
    if (info.controls.length) {
      let cx = Math.min(rightEdge - controlsW, cursorX + 2);
      if (cx < cursorX + 1) cx = cursorX + 1;
      for (const ctrl of info.controls) {
        const cw = textWidth(ctrl.text);
        if (cx + cw > rightEdge) break;
        const wsCtrlId = ctrl.id.replace(/^node-/, 'ws-');
        items.push(action(wsCtrlId, cx, updY, ctrl.text,
          () => changeWorkspaceAccess(m, ctrl.change), {
            color: ctrl.color,
            disabled: m.busy,
            label: ctrl.label.replace(/ноды|ноду/g, 'среды'),
          }));
        cx += cw + 1;
      }
    }
    return;
  }

  const row1Avail = rightEdge - cursorX;
  let countsShownOnRow1 = false;
  if (info.statusText && row1Avail >= 6) {
    const fullStr = ` · ${info.statusText}`;
    const shortStr = ` · ${info.statusShort}`;
    const picked = textWidth(fullStr) <= row1Avail
      ? fullStr
      : (textWidth(shortStr) <= row1Avail ? shortStr : fitText(shortStr, row1Avail, true));
    countsShownOnRow1 = Boolean(info.countsText && (picked === fullStr || picked === shortStr));
    items.push(caption('cfg-ws-upd-st', cursorX, updY, row1Avail, picked, info.statusColor));
  }
  if (updLayout.rows >= 2) {
    const updY2 = updY + 1;
    if (info.controls.length) {
      let cx = ix;
      for (const ctrl of info.controls) {
        const cw = textWidth(ctrl.text);
        if (cx + cw > rightEdge) break;
        const wsCtrlId = ctrl.id.replace(/^node-/, 'ws-');
        items.push(action(wsCtrlId, cx, updY2, ctrl.text,
          () => changeWorkspaceAccess(m, ctrl.change), {
            color: ctrl.color,
            disabled: m.busy,
            label: ctrl.label.replace(/ноды|ноду/g, 'среды'),
          }));
        cx += cw + 1;
      }
      if (!countsShownOnRow1 && info.countsText && cx + 4 < rightEdge) {
        const restW = rightEdge - cx;
        const extra = textWidth(`· ${info.countsText}`) <= restW
          ? `· ${info.countsText}`
          : fitText(`· ${info.countsShort}`, restW, true);
        items.push(caption('cfg-ws-upd-cnt', cx, updY2, restW, extra, PALETTE.muted));
      }
    } else if (info.statusText) {
      items.push(caption('cfg-ws-upd-st2', ix, updY2, inner,
        fitText(info.statusText, inner, true), info.statusColor));
    }
  }
}

function buildWsSettingsIsland(items, x, y, w, h, refresh) {
  const inner = Math.max(8, w - 4);
  const ix = x + 2;
  const m = state.panel;
  const cachedWs = getManagedWorkspaces().find(item => item.id === state.tab);
  const ws = m?.workspace || cachedWs;
  const wsName = ws ? (ws.name ? ws.name + ' · ' + ws.id : ws.id) : (state.tab || 'среда');
  const wsStatus = ws ? (ws.online ? ' · в сети' : ' · не в сети') : '';
  const titleMaxW = Math.max(8, Math.min(38, w - (state.me.admin ? 6 : 16)));
  items.push({
    id: 'box-config',
    type: 'box',
    x,
    y,
    width: w,
    height: h,
    title: fitText('настройка · ' + wsName + wsStatus, titleMaxW, true),
    color: PALETTE.muted,
  });
  if (!state.me.admin) {
    rightActions(items, x + w - 2, y, [refresh]);
  }
  const settingsY = y + 1;
  if (!m?.workspace) {
    items.push(caption('cfg-status', ix, settingsY, inner,
      m?.error || (state.tab ? 'загрузка…' : 'нет сред в управлении'),
      m?.error ? PALETTE.amber : PALETTE.muted));
    return;
  }

  const layout = planWsSettingsLayout(w, ws);
  const rightEdge = x + w - 2;
  const leftLimit = layout.leftAvail;
  const delY = settingsY + 1;
  const defY = layout.twoCols ? settingsY : settingsY + (ws.mine ? 2 : 1);
  const hintY = settingsY + layout.rows;

  if (ws.mine) {
    const displayName = ws.name || ws.id;
    const editText = '[изменить]';
    const editW = textWidth(editText);
    const delLbl = 'управление';
    const delLblW = textWidth(delLbl);
    const alignedValOffset = delLblW + 1;
    const rawNameW = textWidth(displayName);
    const useAlignedName = alignedValOffset + rawNameW + 1 + editW <= leftLimit;
    const nameOffset = useAlignedName ? alignedValOffset : 4;
    const maxNameW = Math.max(2, leftLimit - nameOffset - 1 - editW);
    const shownName = fitText(displayName, maxNameW, true);
    const shownNameW = textWidth(shownName);
    const editX = ix + nameOffset + shownNameW + 1;
    items.push(
      caption('cfg-name-lbl', ix, settingsY, 3, 'имя'),
      caption('cfg-name-val', ix + nameOffset, settingsY, shownNameW, shownName, PALETTE.foreground),
      action('ws-name-edit', editX, settingsY, editText, () => {
        state.modal = {
          kind: 'ws-rename',
          panel: m,
          value: ws.name || '',
          error: '',
        };
        draw();
        if (typeof setTimeout === 'function') setTimeout(() => frame.focus?.('ws-rename-input'), 0);
      }, { disabled: m.busy, label: 'изменить имя среды' }),
    );
    const delValFull = ws.delegated ? '[владелец и админы]' : '[только владелец]';
    const delValShort = ws.delegated ? '[+ админы]' : '[владелец]';
    const delText = layout.shortDel ? delValShort : delValFull;
    const delBtnOpts = {
      color: ws.delegated ? PALETTE.positive : PALETTE.muted,
      disabled: m.busy,
      label: ws.delegated ? 'управление: владелец и админы' : 'управление: только владелец',
    };
    const delBtnX = ix + delLblW + 1;
    if (delBtnX + textWidth(delText) <= ix + leftLimit) {
      items.push(
        caption('cfg-del-lbl', ix, delY, delLblW, delLbl, PALETTE.muted),
        action('ws-delegate', delBtnX, delY, delText,
          () => changeWorkspaceAccess(m, { action: 'delegate', enabled: !ws.delegated }), delBtnOpts),
      );
    } else if (ix + textWidth(delValShort) <= ix + leftLimit) {
      items.push(action('ws-delegate', ix, delY, delValShort,
        () => changeWorkspaceAccess(m, { action: 'delegate', enabled: !ws.delegated }), delBtnOpts));
    }
  } else {
    items.push(caption('cfg-owner', ix, settingsY, leftLimit, fitText('владелец: ' + (ws.owner || '—'), leftLimit, true), PALETTE.muted));
  }

  const rightX = layout.twoCols ? ix + layout.col2Rel : ix;
  const defOn = Boolean(ws.defaultGrant ?? ws.defaultAccess ?? ws.defaultEnabled);
  const defLabel = layout.defLabel;
  const defLabelW = textWidth(defLabel);
  const defBtnText = defOn ? '[вкл]' : '[выкл]';
  items.push(
    caption('cfg-ws-def-lbl', rightX, defY, defLabelW, defLabel, PALETTE.muted),
    action('ws-default-grant', rightX + defLabelW + 1, defY, defBtnText,
      () => changeWorkspaceAccess(m, { action: 'default-grant', enabled: !defOn }), {
        color: defOn ? PALETTE.positive : PALETTE.muted,
        disabled: m.busy,
        label: 'доступ по умолчанию · ' + (defOn ? 'вкл' : 'выкл'),
      }),
  );

  renderWsUpdateRow(items, m, ws, layout, ix, inner, rightEdge, hintY);

  const hint = getWsHint(m, ws);
  if (hint) {
    items.push(caption('cfg-hint', ix, hintY, inner, fitText(hint.text, inner, true), hint.color));
  }
}

function buildSettingsIsland(items, x, y, w, h, refresh, plotRows = 5) {
  if (state.tab && isWorkspaceTabId(state.tab)) return buildWsSettingsIsland(items, x, y, w, h, refresh);
  const inner = Math.max(8, w - 4);
  const ix = x + 2;

  if (!state.tab && state.me.admin) {
    items.push({
      id: 'box-config',
      type: 'box',
      x,
      y,
      width: w,
      height: h,
      title: 'настройка · CORE',
      color: PALETTE.muted,
      dividers: [2],
    });
    const addText = w < 44 ? '[+ контакт]' : '[+ добавить контакт]';
    items.push(action('cfg-add-user', ix, y + 1, addText, addContact, { color: PALETTE.positive, label: 'добавить контакт' }));
    const tokText = w < 54 ? '[мой токен]' : '[выдать токен админа]';
    const tokW = textWidth(tokText);
    if (ix + textWidth(addText) + 2 + tokW <= x + w - 2) {
      items.push(action('cfg-issue-tok', x + w - 2 - tokW, y + 1, tokText,
        () => issueTokenForAdmin(state.me.owner), { label: 'выдать токен администратора' }));
    }
    const onlineNodes = state.managed.filter(n => n.online).length;
    const totalNodes = state.managed.length;
    const baseNode = state.managed.find(n => n.id === 'nd1');
    const runs = [
      { text: 'ноды: ', color: PALETTE.muted },
      { text: `${onlineNodes} из ${totalNodes} в сети`, color: PALETTE.foreground },
    ];
    if (baseNode) {
      runs.push(
        { text: ' · база: ', color: PALETTE.muted },
        { text: baseNode.name ? `${baseNode.name} · ${baseNode.id}` : baseNode.id, color: PALETTE.foreground },
      );
    }
    items.push({ id: 'cfg-core-nodes', type: 'rich', x: ix, y: y + 3, width: inner, runs });
    const d = state.coreDefaults || {};
    const dLim = d.limits || {};
    const quotaMb = Number(d.quotaMb ?? 2048);
    const quotaText = quotaMb >= 1024 && quotaMb % 1024 === 0 ? `${quotaMb / 1024} ГБ` : `${quotaMb} МБ`;
    const defParts = [
      d.exec ? 'exec вкл' : 'exec выкл',
      quotaText,
      dLim.enabled ? 'лимиты вкл' : 'без лимитов',
    ];
    if (dLim.restrictModels) defParts.push('без дорогих');
    items.push({
      id: 'cfg-core-defaults-summary',
      type: 'rich',
      x: ix,
      y: y + 4,
      width: inner,
      runs: [
        { text: 'по умолч.: ', color: PALETTE.muted },
        { text: fitText(defParts.join(' · '), Math.max(4, inner - 11), true), color: PALETTE.foreground },
      ],
    });
    const defBtnText = w < 36 ? '[по умолчанию]' : '[настройки по умолчанию]';
    items.push(action('cfg-core-defaults', ix, y + 5, defBtnText, openCoreDefaults, {
      label: 'настройки пользователя по умолчанию',
    }));
    return;
  }

  const m = state.panel;
  const cachedNode = state.managed.find(n => n.id === state.tab);
  const node = m?.node || cachedNode;
  const nodeName = node ? (node.name ? node.name + ' · ' + node.id : node.id) : (state.tab || 'нода');
  const nodeStatus = node ? (node.online ? ' · в сети' : ' · не в сети') : '';
  const divRel = plotRows + 2;
  const settingsY = y + divRel + 1;
  const titleMaxW = Math.max(8, Math.min(34, w - (state.me.admin ? 6 : 18)));
  items.push({
    id: 'box-config',
    type: 'box',
    x,
    y,
    width: w,
    height: h,
    title: fitText('настройка · ' + nodeName + nodeStatus, titleMaxW, true),
    color: PALETTE.muted,
    dividers: [divRel],
  });
  const statsBtnText = w < 54 ? '[стат.]' : '[статистика]';
  const statsBtn = action('btn-node-stats', 0, 0, statsBtnText, () => openNodeStatsModal(node, m), {
    disabled: !node,
    label: 'подробная статистика по пользователям',
  });
  const topActions = state.me.admin ? [statsBtn] : [statsBtn, refresh];
  const legendRight = rightActions(items, x + w - 2, y, topActions) - 2;

  buildNodeLimitChart(items, x, y, w, plotRows, node, m?.limitHistory, legendRight);

  if (!m?.node) {
    items.push(caption('cfg-status', ix, settingsY, inner,
      m?.error || (state.tab ? 'загрузка…' : 'нет нод в управлении'),
      m?.error ? PALETTE.amber : PALETTE.muted));
    return;
  }

  const layout = planNodeSettingsLayout(w, node);
  const rightEdge = x + w - 2;
  const leftLimit = layout.leftAvail;
  const delY = settingsY + 1;
  const limY = layout.twoCols ? settingsY : settingsY + (node.mine ? 2 : 1);
  const defY = layout.twoCols ? settingsY + 1 : limY + 1;
  const hintY = settingsY + layout.rows;

  if (node.mine) {
    const displayName = node.name || node.id;
    const editText = '[изменить]';
    const editW = textWidth(editText);
    const delLbl = 'управление';
    const delLblW = textWidth(delLbl);
    const alignedValOffset = delLblW + 1;
    const rawNameW = textWidth(displayName);
    const useAlignedName = alignedValOffset + rawNameW + 1 + editW <= leftLimit;
    const nameOffset = useAlignedName ? alignedValOffset : 4;
    const maxNameW = Math.max(2, leftLimit - nameOffset - 1 - editW);
    const shownName = fitText(displayName, maxNameW, true);
    const shownNameW = textWidth(shownName);
    const editX = ix + nameOffset + shownNameW + 1;
    items.push(
      caption('cfg-name-lbl', ix, settingsY, 3, 'имя'),
      caption('cfg-name-val', ix + nameOffset, settingsY, shownNameW, shownName, PALETTE.foreground),
      action('node-name-edit', editX, settingsY, editText, () => {
        state.modal = {
          kind: 'node-rename',
          panel: m,
          value: node.name || '',
          error: '',
        };
        draw();
        if (typeof setTimeout === 'function') setTimeout(() => frame.focus?.('node-rename-input'), 0);
      }, { disabled: m.busy, label: 'изменить имя ноды' }),
    );
    const delValFull = node.delegated ? '[владелец и админы]' : '[только владелец]';
    const delValShort = node.delegated ? '[+ админы]' : '[владелец]';
    const delText = layout.shortDel ? delValShort : delValFull;
    const delBtnOpts = {
      color: node.delegated ? PALETTE.positive : PALETTE.muted,
      disabled: m.busy,
      label: node.delegated ? 'управление: владелец и админы' : 'управление: только владелец',
    };
    const delBtnX = ix + delLblW + 1;
    if (delBtnX + textWidth(delText) <= ix + leftLimit) {
      items.push(
        caption('cfg-del-lbl', ix, delY, delLblW, delLbl, PALETTE.muted),
        action('access-delegate', delBtnX, delY, delText,
          () => changeAccess(m, { action: 'delegate', enabled: !node.delegated }), delBtnOpts),
      );
    } else if (ix + textWidth(delValShort) <= ix + leftLimit) {
      items.push(action('access-delegate', ix, delY, delValShort,
        () => changeAccess(m, { action: 'delegate', enabled: !node.delegated }), delBtnOpts));
    }
  } else {
    items.push(caption('cfg-owner', ix, settingsY, leftLimit, fitText('владелец: ' + node.owner, leftLimit, true), PALETTE.muted));
  }

  const rightX = layout.twoCols ? ix + layout.col2Rel : ix;
  if (node.limits && node.engines?.length) {
    const showLimLbl = layout.twoCols || w >= 42;
    let ex = rightX;
    if (showLimLbl) {
      items.push(caption('cfg-lim-lbl', rightX, limY, 6, 'агенты', PALETTE.muted));
      ex = rightX + (layout.twoCols ? layout.rightValOffset : 8);
    }
    for (const engine of node.engines) {
      const limit = node.limits[engine];
      const engLabel = layout.shortEng ? (engine === 'codex' ? 'cdx' : engine === 'claude' ? 'cld' : engine) : engine;
      const btnText = formatLimitBtn(limit, layout);
      const engW = textWidth(engLabel);
      const btnW = textWidth(btnText);
      if (ex + engW + 1 + btnW > rightEdge) break;
      items.push(caption('cfg-eng-' + engine, ex, limY, engW, engLabel, PALETTE.foreground));
      ex += engW + 1;
      const btnLabel = limit
        ? (limit.total != null
          ? `${engine}: ${limit.personal} каждому + ${limit.shared} общий пул, всего до ${limit.total}`
          : `${engine}: ${limit.personal} каждому + ${limit.shared} общий пул`)
        : `${engine}: без лимита`;
      items.push(action('limit-' + engine, ex, limY, btnText, () => {
        state.modal = {
          kind: 'limit',
          panel: m,
          engine,
          personal: String(limit?.personal ?? 1),
          shared: String(limit?.shared ?? 3),
          total: limit?.total != null ? String(limit.total) : '',
          error: '',
        };
        draw();
      }, { color: PALETTE.positive, disabled: m.busy, label: btnLabel }));
      ex += btnW + layout.engGap;
    }
    if (node.fixedAgy && node.engines.includes('agy') && ex < rightEdge - 8) {
      items.push(caption('cfg-legacy-lim', ex, limY, rightEdge - ex, 'agy ≤ ' + node.fixedAgy, PALETTE.amber));
    }
  } else if (layout.twoCols) {
    items.push(caption('cfg-lim-lbl', rightX, limY, 6, 'агенты', PALETTE.muted));
    const noEngX = rightX + layout.rightValOffset;
    if (noEngX < rightEdge - 3) {
      items.push(caption('cfg-no-eng', noEngX, limY, rightEdge - noEngX,
        fitText('нет активных движков', rightEdge - noEngX, true), PALETTE.muted));
    }
  } else {
    items.push(caption('cfg-no-eng', ix, limY, inner, 'нет активных движков', PALETTE.muted));
  }

  if (node.engines?.length) {
    const defLabel = layout.defLabel;
    const defLabelW = textWidth(defLabel);
    items.push(caption('cfg-def-lbl', rightX, defY, defLabelW, defLabel, PALETTE.muted));
    let dx = rightX + (layout.twoCols ? layout.rightValOffset : defLabelW + (w < 46 ? 1 : 2));
    const defs = Array.isArray(node.defaultEngines) ? node.defaultEngines : [];
    for (const engine of node.engines) {
      const on = defs.includes(engine);
      const engLabel = layout.shortEng ? (engine === 'codex' ? 'cdx' : engine === 'claude' ? 'cld' : engine) : engine;
      const btnText = (on ? '[● ' : '[○ ') + engLabel + ']';
      const btnW = textWidth(btnText);
      if (dx + btnW > rightEdge) break;
      items.push(action('default-grant-' + engine, dx, defY, btnText,
        () => changeAccess(m, { action: 'default-grant', engine, enabled: !on }), {
          color: on ? PALETTE.positive : PALETTE.muted,
          disabled: m.busy,
          label: 'по умолчанию · ' + engine + (on ? ' · вкл' : ' · выкл'),
        }));
      dx += btnW + layout.engGap;
    }
  }

  renderNodeUpdateRow(items, m, node, layout, ix, inner, rightEdge, hintY);

  const hint = getNodeHint(m, node);
  if (hint) {
    items.push(caption('cfg-hint', ix, hintY, inner, fitText(hint.text, inner, true), hint.color));
  }
}

function getNodeHint(m, node) {
  if (!m || !node) return null;
  if (m.nameError) return { text: m.nameError, color: PALETTE.amber };
  if (m.nameSaved) return { text: node.name ? 'имя сохранено' : 'имя сброшено', color: PALETTE.positive };
  if (node.updateStatus?.error) return { text: `обновление: ${node.updateStatus.error}`, color: PALETTE.amber };
  if (node.upgrade) return { text: 'для гостей обнови docker', color: PALETTE.amber };
  if (node.ownerOnly) return { text: 'гостям нужен bubblewrap', color: PALETTE.amber };
  if (!node.online) return { text: 'нода не в сети', color: PALETTE.muted };
  return null;
}

function buildChromeTabs(items, tabTopY, boxTopY) {
  const { cols } = state;
  const tabs = [
    ...state.managed.map(n => ({ id: n.id, title: n.name || n.id })),
    ...getManagedWorkspaces().map(w => ({ id: w.id, title: w.name || w.id })),
  ];
  if (state.me.admin) tabs.unshift({ id: null, title: 'CORE' }, { id: ROUTING_TAB_ID, title: 'роутинг' });

  const tabSpecs = [];
  let cur = 0;
  for (const tab of tabs) {
    const width = textWidth(tab.title) + 4;
    tabSpecs.push({ ...tab, relX: cur, width, active: tab.id === state.tab });
    cur += width;
  }
  lastTabMeta = tabSpecs;

  const showReg = Boolean(state.me.admin);
  const regRelX = cur + (tabSpecs.length ? 1 : 0);
  const availNoScroll = Math.max(8, cols - 4);
  const regPairs = [
    ['[зарегистрировать ноду]', '[+ среда]'],
    ['[+ нода]', '[+ среда]'],
    ['[+ нода]', '[+ ср]'],
    ['[+]', '[+с]'],
  ];
  const pickedRegPair = showReg
    ? (regPairs.find(([nV, wV]) => regRelX + textWidth(nV) + 1 + textWidth(wV) <= availNoScroll) || (regRelX + textWidth('[+]') <= availNoScroll ? ['[+]', ''] : regPairs[regPairs.length - 1]))
    : ['', ''];
  const regVariants = [pickedRegPair[0]];
  const wsRegText = pickedRegPair[1];
  const regText = showReg
    ? (regVariants.find(v => regRelX + textWidth(v) <= availNoScroll) || regVariants[regVariants.length - 1])
    : '';
  const regW = showReg ? textWidth(regText) : 0;
  const wsRegW = showReg ? textWidth(wsRegText) : 0;
  const wsRegRelX = regRelX + regW + 1;
  const totalStripW = showReg ? (wsRegW ? wsRegRelX + wsRegW : regRelX + regW) : cur;
  const needsScroll = totalStripW > availNoScroll;

  if (!needsScroll) {
    const baseX = 2;
    const activeTabs = [];
    for (const t of tabSpecs) {
      const tx = baseX + t.relX;
      const key = t.id || 'core';
      const borderColor = PALETTE.muted;
      items.push(
        { id: 'tab-top-' + key, type: 'text', x: tx, y: tabTopY, width: t.width, text: '╭' + '─'.repeat(t.width - 2) + '╮', color: borderColor },
        { id: 'tab-l-' + key, type: 'text', x: tx, y: tabTopY + 1, width: 1, text: '│', color: borderColor },
        {
          id: 'tab-' + key,
          type: 'button',
          x: tx + 1,
          y: tabTopY + 1,
          width: t.width - 2,
          fullHitWidth: true,
          text: ' ' + t.title + ' ',
          color: t.active ? PALETTE.positive : PALETTE.muted,
          label: 'вкладка ' + t.title,
          onActivate: () => selectTab(t.id),
        },
        { id: 'tab-r-' + key, type: 'text', x: tx + t.width - 1, y: tabTopY + 1, width: 1, text: '│', color: borderColor },
      );
      if (t.active) {
        activeTabs.push({ key, tx, width: t.width });
      } else {
        items.push(
          { id: 'tab-jl-' + key, type: 'text', x: tx, y: boxTopY, width: 1, text: '┴', color: PALETTE.muted },
          { id: 'tab-jr-' + key, type: 'text', x: tx + t.width - 1, y: boxTopY, width: 1, text: '┴', color: PALETTE.muted },
        );
      }
    }
    for (const a of activeTabs) {
      items.push({
        id: 'tab-join-' + a.key,
        type: 'text',
        x: a.tx,
        y: boxTopY,
        width: a.width,
        text: '╯' + ' '.repeat(a.width - 2) + '╰',
        color: PALETTE.muted,
        bg: PALETTE.background,
      });
    }
    if (showReg) {
      if (wsRegText) items.push(action('btn-reg-ws', baseX + wsRegRelX, tabTopY + 1, wsRegText, openWsEnrollmentModal, { disabled: state.loading, label: 'зарегистрировать среду' }));
      items.push(action('btn-reg-node', baseX + regRelX, tabTopY + 1, regText, () => {
        state.modal = { kind: 'node-owners' };
        draw();
      }, { disabled: state.loading, label: 'зарегистрировать ноду' }));
    }
    return;
  }

  items.push(
    action('tabs-left', 1, tabTopY + 1, '[←]', () => scrollTabsBy(-12), { label: 'прокрутить вкладки влево' }),
    action('tabs-right', cols - 4, tabTopY + 1, '[→]', () => scrollTabsBy(12), { label: 'прокрутить вкладки вправо' }),
  );
  const tabScrollItems = [];
  for (const t of tabSpecs) {
    const key = t.id || 'core';
    const borderColor = PALETTE.muted;
    tabScrollItems.push(
      { id: 'tab-top-' + key, type: 'text', x: t.relX, y: 0, width: t.width, text: '╭' + '─'.repeat(t.width - 2) + '╮', color: borderColor },
      { id: 'tab-l-' + key, type: 'text', x: t.relX, y: 1, width: 1, text: '│', color: borderColor },
      {
        id: 'tab-' + key,
        type: 'button',
        x: t.relX + 1,
        y: 1,
        width: t.width - 2,
        fullHitWidth: true,
        text: ' ' + t.title + ' ',
        color: t.active ? PALETTE.positive : PALETTE.muted,
        label: 'вкладка ' + t.title,
        onActivate: () => selectTab(t.id),
      },
      { id: 'tab-r-' + key, type: 'text', x: t.relX + t.width - 1, y: 1, width: 1, text: '│', color: borderColor },
    );
  }
  if (showReg) {
    if (wsRegText) tabScrollItems.push(action('btn-reg-ws', wsRegRelX, 1, wsRegText, openWsEnrollmentModal, { disabled: state.loading, label: 'зарегистрировать среду' }));
    tabScrollItems.push(action('btn-reg-node', regRelX, 1, regText, () => {
      state.modal = { kind: 'node-owners' };
      draw();
    }, { disabled: state.loading, label: 'зарегистрировать ноду' }));
  }
  items.push({
    id: 'scroll-tabs',
    type: 'scroll',
    axis: 'x',
    x: 5,
    y: tabTopY,
    width: Math.max(8, cols - 10),
    height: 3,
    contentCols: totalStripW,
    label: 'вкладки нод',
    items: tabScrollItems,
  });
}

function buildMainItems() {
  const { cols, rows } = state;
  const items = [];
  desiredChartScrollKey = '';
  desiredStatsChartScrollKey = '';
  buildHeaderBar(items);

  if (state.me.admin && state.tab === ROUTING_TAB_ID) {
    const tabTopY = 1;
    const boxTopY = tabTopY + 2;
    const boxBottomY = Math.max(boxTopY + 6, rows - 2);
    buildRoutingTabItems({
      items,
      state,
      PALETTE,
      boxTopY,
      boxBottomY,
      cols,
      draw,
      onSave: saveRouting,
      onRefresh: () => loadRouting({ force: true }),
      action,
      caption,
      rightActions,
    });
    buildChromeTabs(items, tabTopY, boxTopY);
    buildFooterBar(items, true);
    const overlay = buildModalOverlay();
    if (overlay) items.push(overlay);
    return items;
  }

  const isCore = !state.tab && state.me.admin;
  const isWsTab = !isCore && isWorkspaceTabId(state.tab);
  const showNodeChart = !isCore && !isWsTab && Boolean(state.tab);
  const stacked = state.me.admin && cols < 74;
  const sumW = cols >= 96 ? 36 : 34;
  const gapX = cols >= 96 ? 2 : 1;
  const cfgX = sumW + gapX;
  const cfgW = state.me.admin && !stacked ? cols - cfgX : cols;
  const plotRows = rows >= (stacked ? 38 : 32) ? 5 : 3;
  const nodeDivRel = plotRows + 2;
  const coreIslandH = 7;
  const activeNode = showNodeChart
    ? (state.panel?.node || state.managed.find(n => n.id === state.tab) || null)
    : null;
  const activeNodeHint = showNodeChart ? getNodeHint(state.panel, state.panel?.node) : null;
  const nodeLayout = showNodeChart ? planNodeSettingsLayout(cfgW, activeNode) : null;
  const nodeIslandH = nodeDivRel + (nodeLayout ? nodeLayout.rows : 2) + (activeNodeHint ? 3 : 2);
  const activeWs = isWsTab
    ? (state.panel?.workspace || getManagedWorkspaces().find(w => w.id === state.tab) || null)
    : null;
  const activeWsHint = isWsTab ? getWsHint(state.panel, state.panel?.workspace) : null;
  const wsLayout = isWsTab ? planWsSettingsLayout(cfgW, activeWs) : null;
  const wsIslandH = Math.max(coreIslandH, (wsLayout ? wsLayout.rows : 2) + (activeWsHint ? 3 : 2));
  const islandH = showNodeChart ? nodeIslandH : isWsTab ? wsIslandH : coreIslandH;
  const bottomBlockH = stacked ? coreIslandH + islandH : Math.max(coreIslandH, islandH);
  const narrowToolbar = cols < 64;
  const div1 = narrowToolbar ? 3 : 2;
  const minMainH = div1 + 5;
  const gapY = rows >= 30 && rows - 2 - bottomBlockH - (1 + 2 + minMainH) >= 1 ? 1 : 0;
  const tabTopY = 1;
  const boxTopY = tabTopY + 2;
  const bottomIslandsY = Math.max(boxTopY + minMainH + gapY, rows - 1 - bottomBlockH);
  const boxBottomY = Math.max(boxTopY + 3, bottomIslandsY - 1 - gapY);
  const headerY = boxTopY + div1 + 1;
  const dividers = [div1, div1 + 2];
  const refresh = action('btn-ref', 0, 0, cols < 40 ? '[↻]' : '[обновить]', () => loadUsers(true), {
    label: 'обновить',
    disabled: state.loading,
  });

  items.push({
    id: 'box-main',
    type: 'box',
    x: 0,
    y: boxTopY,
    width: cols,
    height: Math.max(4, boxBottomY - boxTopY + 1),
    color: PALETTE.muted,
    dividers,
  });

  buildChromeTabs(items, tabTopY, boxTopY);

  const isAdmin = Boolean(state.me.admin);
  const fKey = isAdmin ? 'filterBy' : 'nodeFilterBy';
  const fLabels = isAdmin ? filters : nodeFilters;
  const sKey = isAdmin ? 'sortBy' : 'nodeSortBy';
  const sLabels = isAdmin ? sorts : nodeSorts;
  const curFilter = state[fKey];
  const curSort = state[sKey];
  const filterText = cols < 36 && (curFilter === 'allowed' || curFilter === 'granted') ? 'доступ' : fLabels[curFilter];
  const menuStart = rightActions(items, cols - 2, boxTopY + (narrowToolbar ? 2 : 1), [
    listMenu('btn-filter', fKey, fLabels, filterText),
    listMenu('btn-sort', sKey, sLabels, (cols < 72 ? '' : 'сортировка: ') + sLabels[curSort]),
  ]);
  const searchMaxW = (narrowToolbar ? cols - 2 : menuStart - 2) - 8;
  const searchWidth = Math.max(8, Math.min(32, searchMaxW));
  items.push(caption('search-label', 2, boxTopY + 1, 5, 'поиск'));
  items.push({
    id: 'user-search',
    type: 'input',
    x: 8,
    y: boxTopY + 1,
    width: searchWidth,
    value: state.search,
    label: isAdmin ? 'поиск по имени, ID и заметке' : 'поиск по имени и ID',
    placeholder: fitText(isAdmin ? 'имя, ID или заметка' : 'имя или ID', searchWidth),
    onInput: search => updateList({ search }),
  });
  buildUserTable(items, headerY, boxBottomY, { isCore, panel: state.panel });

  if (state.me.admin) {
    if (!stacked) {
      buildSummaryIsland(items, 0, bottomIslandsY, sumW, coreIslandH, refresh, 2);
      buildSettingsIsland(items, cfgX, bottomIslandsY, cfgW, islandH, refresh, plotRows);
    } else {
      buildSummaryIsland(items, 0, bottomIslandsY, cols, coreIslandH, refresh, 2);
      buildSettingsIsland(items, 0, bottomIslandsY + coreIslandH, cols, islandH, refresh, plotRows);
    }
  } else {
    buildSettingsIsland(items, 0, bottomIslandsY, cols, islandH, refresh, plotRows);
  }

  buildFooterBar(items, true);
  const overlay = buildModalOverlay();
  if (overlay) items.push(overlay);
  return items;
}

function styleActions(items) {
  for (const item of items) {
    if (item.type === 'button' || item.type === 'menu' || item.type === 'link') {
      item.color ??= PALETTE.muted;
      item.hoverColor = item.color === PALETTE.positive ? PALETTE.muted : PALETTE.positive;
    }
    if (item.items) styleActions(item.items);
  }
}

function draw() {
  if (outerScrim) outerScrim.style.display = state.modal ? 'block' : 'none';
  const items = state.authChecking
    ? buildCheckingItems()
    : state.authed
      ? buildMainItems()
      : buildLoginItems();
  styleActions(items);
  frame.render(items);
  syncNodeUpdatePoll();
  if (desiredChartScrollKey && desiredChartScrollKey !== lastChartScrollKey) {
    lastChartScrollKey = desiredChartScrollKey;
    frame.scrollToEndX?.('scroll-node-chart');
  }
  if (desiredStatsChartScrollKey && desiredStatsChartScrollKey !== lastStatsChartScrollKey) {
    lastStatsChartScrollKey = desiredStatsChartScrollKey;
    frame.scrollToEndX?.('scroll-stats-chart');
  }
}

window.addEventListener('pagehide', stopNodeUpdatePoll);
window.addEventListener('beforeunload', stopNodeUpdatePoll);
if (typeof document !== 'undefined') {
  document.addEventListener?.('visibilitychange', () => {
    if (!document.hidden && shouldPollNodeUpdate()) void pollNodeUpdateOnce();
  });
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.modal) {
    e.preventDefault();
    state.modal = null;
    draw();
  }
});

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const next = computeGridSize();
    if (next.cols !== state.cols || next.rows !== state.rows) {
      state.cols = next.cols;
      state.rows = next.rows;
      frame.resizeGrid(state.cols, state.rows);
      draw();
    }
  }, 40);
});

async function init() {
  await frame.fontReady;
  draw();
  await loadUsers();
  state.authChecking = false;
  draw();
  if (!state.authed) setTimeout(() => frame.focus('lg-target'), 0);
  if (typeof setInterval === 'function') {
    setInterval(() => {
      if (state.authed && state.me?.admin && (typeof document === 'undefined' || !document.hidden)) {
        refreshAccessRequests({ notifyNew: true, silent: true });
      }
    }, 15_000);
  }
}

init();
