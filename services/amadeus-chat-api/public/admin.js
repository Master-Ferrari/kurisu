import { FrameMono, textWidth, fitText, wrapWords } from '/app/framemono/index.js';
import {
  CELL_H,
  CELL_W,
  DEFAULT_FONT_SIZE,
  FONT_FAMILY_PREF_KEY,
  FONT_SIZE,
  FONT_SIZES,
  FONT_SIZE_PREF_KEY,
  MONO_FONTS,
  THEMES,
  THEME_PREF_KEY,
} from '/app/modules/constants.js';

function loadAdminPref(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

const activeFontSize = (() => {
  const n = Number(loadAdminPref(FONT_SIZE_PREF_KEY, String(DEFAULT_FONT_SIZE)));
  return FONT_SIZES.includes(n) ? n : DEFAULT_FONT_SIZE;
})();

const activeFontObj = (() => {
  const saved = loadAdminPref(FONT_FAMILY_PREF_KEY, MONO_FONTS[0].id);
  return MONO_FONTS.find((f) => f.id === saved) || MONO_FONTS[0];
})();

const activeFontFamily =
  !activeFontObj || activeFontObj.id === 'pt-mono'
    ? '"PT Mono", monospace'
    : `"${activeFontObj.family}", "PT Mono", monospace`;

const cellMetrics =
  activeFontSize === FONT_SIZE
    ? { cellWidth: CELL_W, cellHeight: CELL_H, fontSize: FONT_SIZE }
    : {
        cellWidth: Math.max(6, Math.round((CELL_W * activeFontSize) / FONT_SIZE)),
        cellHeight: Math.max(10, Math.round((CELL_H * activeFontSize) / FONT_SIZE)),
        fontSize: activeFontSize,
      };

const themeId = loadAdminPref(THEME_PREF_KEY, 'amadeus');
const colors = (THEMES.find(t => t.id === themeId) || THEMES[0]).palette;
const PALETTE = { ...colors, positive: colors.green };
document.documentElement.style.setProperty('--app-bg', PALETTE.background);
document.documentElement.style.setProperty('--app-fg', PALETTE.foreground);

const state = {
  cols: 120,
  rows: 42,
  loading: true,
  authChecking: true,
  authed: false,
  me: null,
  users: [],
  managed: [],
  tab: null,
  panel: null,
  summary: { totalAllowed: 0, totalAdmins: 0, totalExec: 0, totalTokens: 0, totalMessages: 0, totalSessions: 0 },
  sortBy: 'active', // 'active' | 'tokens' | 'rights'
  filterBy: 'all',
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
};

function computeGridSize() {
  return {
    cols: Math.max(30, Math.min(154, Math.floor(window.innerWidth / cellMetrics.cellWidth))),
    rows: Math.max(22, Math.min(52, Math.floor(window.innerHeight / cellMetrics.cellHeight))),
  };
}

const initialSize = computeGridSize();
state.cols = initialSize.cols;
state.rows = initialSize.rows;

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
}).mount(document.querySelector('#surface'));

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

function formatTokens(n) {
  const v = Number(n || 0);
  if (!v) return '0';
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

async function loadUsers() {
  state.loading = true;
  draw();
  try {
    const me = await api('/admin/api/check');
    const limited = !me.admin && me.nodeOwner;
    const [data, managed] = await Promise.all([
      limited ? {} : api('/admin/api/users'), accessApi({ action: 'list' }),
    ]);
    state.managed = managed.nodes || [];
    state.authed = true;
    state.me = { ...me, ...data.me };
    state.users = data.users || [];
    state.summary = data.summary || state.summary;
    const current = state.managed.find(n => n.id === state.tab);
    await selectTab(current?.id ?? (limited ? state.managed[0]?.id : null));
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

async function issueTokenForAdmin(id) {
  try {
    const res = await api('/admin/api/tokens/issue', { method: 'POST', body: JSON.stringify({ id }) });
    if (res.token) {
      navigator.clipboard?.writeText(res.token).catch(() => {});
      state.modal = { kind: 'issued-token', owner: res.owner, token: res.token };
      draw();
      showNotice('новый токен выдан и скопирован в буфер');
    }
  } catch (err) {
    showNotice('ошибка выдачи токена: ' + err.message, 5000);
  }
}

async function logout() {
  await api('/admin/auth/logout', { method: 'POST' }).catch(() => {});
  state.authed = false;
  state.authChecking = false;
  state.users = [];
  state.search = '';
  state.filterBy = 'all';
  state.me = null;
  state.managed = [];
  state.tab = state.panel = null;
  state.modal = null;
  draw();
}

async function upsertUser(payload, okMsg) {
  try {
    const data = await api('/admin/api/users/upsert', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    state.users = data.users || [];
    state.summary = data.summary || state.summary;
    showNotice(okMsg || 'права обновлены и синхронизированы');
  } catch (err) {
    showNotice('ошибка: ' + err.message, 5000);
  }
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
  } catch (err) {
    showNotice('ошибка удаления: ' + err.message, 5000);
  }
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
  return [
    { id: 'tb-bg', type: 'text', x: 0, y: 0, width: cols, text: ' '.repeat(cols), bg: PALETTE.background },
    { id: 'tb-title', type: 'text', x: 2, y: 0, width: 34, text: 'Kurisu · управление', color: PALETTE.muted, bg: PALETTE.background },
    { id: 'chk-box', type: 'box', x, y, width: w, height: h, title: 'Kurisu', color: PALETTE.line, titleColor: PALETTE.muted },
    { id: 'chk-txt', type: 'text', x: x + Math.max(2, Math.floor((w - textWidth(msg)) / 2)), y: y + 2, width: w - 4, text: msg, color: PALETTE.muted },
  ];
}

function buildLoginItems() {
  const cols = state.cols;
  const rows = state.rows;
  const items = [
    { id: 'tb-bg', type: 'text', x: 0, y: 0, width: cols, text: ' '.repeat(cols), bg: PALETTE.background },
    { id: 'tb-title', type: 'text', x: 2, y: 0, width: 32, text: 'Kurisu · вход', color: PALETTE.muted, bg: PALETTE.background },
  ];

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
  return items;
}

// FrameMono centers a grid of at least 76 columns, even on phones.
function visibleColumns() {
  return Math.min(state.cols, Math.floor(window.innerWidth / cellMetrics.cellWidth));
}

function nodeWindowWidth(max) {
  return Math.min(max, Math.max(30, visibleColumns() - 2));
}

function accessApi(body) {
  return api('/admin/api/node-access', { method: 'POST', body: JSON.stringify(body) });
}

async function selectTab(id) {
  state.tab = id;
  state.panel = null;
  state.modal = null;
  draw();
  if (!id) return;
  const panel = state.panel = { id };
  try {
    const data = await accessApi({ action: 'get', id });
    if (state.panel === panel) Object.assign(panel, data);
  } catch (error) {
    if (state.panel === panel) panel.error = error.message;
  }
  draw();
}

function buildTabs(items) {
  const tabs = state.managed.map(n => ({ id: n.id, title: n.name || n.id }));
  if (state.me.admin) tabs.unshift({ id: null, title: 'CORE' });
  const pages = [[]];
  let used = 0;
  for (const tab of tabs) {
    const width = textWidth(tab.title) + 3;
    if (used + width > visibleColumns() - 10) {
      pages.push([]);
      used = 0;
    }
    pages.at(-1).push(tab);
    used += width;
  }
  const current = Math.max(0, pages.findIndex(page => page.some(t => t.id === state.tab)));
  let x = 1;
  if (pages.length > 1) {
    items.push(action('tabs-prev', x, 1, '[←]', () => selectTab(pages[current - 1][0].id), { disabled: !current }));
    items.push(action('tabs-next', visibleColumns() - 4, 1, '[→]', () => selectTab(pages[current + 1][0].id),
      { disabled: current === pages.length - 1 }));
    x += 4;
  }
  for (const { id, title } of pages[current]) {
    items.push(action('tab-' + (id || 'core'), x, 1, '[' + title + ']', () => selectTab(id),
      { color: id === state.tab ? PALETTE.positive : PALETTE.muted }));
    x += textWidth(title) + 3;
  }
}

function limitModal(m) {
  const w = nodeWindowWidth(46);
  const h = 12;
  const close = () => { state.modal = null; draw(); };
  const save = async unlimited => {
    if (m.panel !== state.panel || m.panel.busy) return;
    const personal = unlimited ? null : Number(m.personal);
    const shared = unlimited ? null : Number(m.shared);
    if (!unlimited && (![m.personal, m.shared].every(v => /^\d{1,2}$/.test(v)) || !(personal + shared))) {
      m.error = 'нужно хотя бы одно место';
      draw();
      return;
    }
    if (await changeAccess(m.panel, { action: 'limit', engine: m.engine, personal, shared }) && state.modal === m) close();
  };
  const items = [
    { id: 'limit-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'агенты · ' + m.engine, color: PALETTE.muted },
    modalCloseBtn('limit-close', w),
    caption('limit-hint', 2, 1, w - 4, 'одновременно · от 0 до 99'),
    caption('limit-personal', 2, 3, w - 9, 'каждому пользователю'),
    caption('limit-shared', 2, 5, w - 9, 'общий пул на ноде'),
    caption('limit-error', 2, 7, w - 4, m.error || '', PALETTE.amber),
    action('limit-save', w - 13, 9, '[сохранить]', () => save(false), { disabled: m.panel.busy, color: PALETTE.positive }),
  ];
  if (m.engine === 'codex') items.push(action('limit-off', 2, 9, '[без лимита]', () => save(true), { disabled: m.panel.busy }));
  ['personal', 'shared'].forEach((key, i) => items.push({
    id: 'limit-input-' + key, type: 'input', x: w - 6, y: 3 + i * 2, width: 3, maxLength: 2,
    label: i ? 'общий пул' : 'каждому', value: m[key], onInput: value => { m[key] = value; }, onSubmit: () => save(false),
  }));
  return { id: 'modal-overlay', type: 'overlay', scrimTopRows: 1, width: w, height: h,
    x: Math.floor((state.cols - w) / 2), y: Math.floor((state.rows - h) / 2),
    label: 'параллельные агенты', items, onDismiss: close };
}

async function changeAccess(m, change) {
  if (m.busy || state.panel !== m) return;
  m.busy = true;
  draw();
  try {
    const result = await accessApi({ id: m.node.id, ...change });
    if (change.action === 'rename' && state.authed) {
      const cached = state.managed.find(n => n.id === result.node.id);
      if (cached) cached.name = result.node.name;
      if (result.node.id === 'nd1') state.me.baseName = result.node.name;
      m.draftName = undefined;
      m.nameError = '';
      m.nameSaved = true;
    }
    if (state.panel === m) Object.assign(m, result);
    return true;
  } catch (err) {
    if (state.panel !== m) return;
    if (err.status === 403) { state.panel = state.modal = null; await loadUsers(); }
    else if (change.action === 'rename') {
      m.nameError = err.message;
      return;
    }
    if (state.modal?.kind === 'limit') state.modal.error = err.message;
    else showNotice(err.message);
  } finally {
    m.busy = false;
    draw();
  }
}

function accessItems(m) {
  const { node, users } = m;
  const w = nodeWindowWidth(76);
  const offset = node.mine ? 2 : 0;
  const header = 4 + offset + (node.limits ? 2 + node.engines.length + Number(!!node.fixedAgy && node.engines.includes('agy')) : 0);
  const h = state.rows - 4;
  const title = node.name ? node.name + ' · ' + node.id : node.id;
  const items = [
    { id: 'access-box', type: 'box', x: 0, y: 0, width: w, height: h, title: title + (node.online ? ' · в сети' : ' · не в сети'), color: PALETTE.muted, dividers: [header + 1] },
    caption('access-name', 2, header, w - 15, 'аккаунт'),
  ];
  if (node.mine) {
    const value = m.draftName ?? node.name ?? '';
    const save = () => changeAccess(m, { action: 'rename', name: m.draftName ?? node.name ?? '' });
    items.push(
      caption('name-label', 2, 1, 3, 'имя'),
      { id: 'node-name', type: 'input', x: 6, y: 1, width: 4, value, maxLength: 3,
        label: 'имя ноды', placeholder: '···', disabled: m.busy, onSubmit: save,
        onInput: v => { m.draftName = v; m.nameSaved = false; m.nameError = ''; draw(); } },
      action('name-save', 11, 1, w < 32 ? '[задать]' : '[сохранить]', save, {
        color: PALETTE.positive, disabled: m.busy || !value || value === node.name,
      }),
      caption('name-hint', 2, 2, w - 4,
        m.nameError || (m.nameSaved ? (node.name ? 'имя сохранено' : 'имя сброшено') : 'три буквы · а–я, ё или a–z'),
        m.nameError ? PALETTE.amber : m.nameSaved ? PALETTE.positive : PALETTE.muted),
    );
    if (node.name) items.push(action('name-reset', w < 32 ? 20 : 23, 1, '[сброс]',
      () => changeAccess(m, { action: 'rename', name: null }), { disabled: m.busy, label: 'вернуть ' + node.id }));
    items.push(action('access-delegate', 2, 1 + offset, (node.delegated ? '[● ' : '[○ ') + 'управление админами]',
      () => changeAccess(m, { action: 'delegate', enabled: !node.delegated }),
      { color: node.delegated ? PALETTE.positive : PALETTE.muted, disabled: m.busy }));
  } else {
    items.push(caption('access-owner', 2, 1, w - 4, 'владелец · ' + node.owner));
  }
  const hint = node.upgrade ? 'для гостей обнови docker' : node.ownerOnly ? 'гостям нужен bubblewrap' :
    !node.online ? 'нода не в сети' :
    node.delegated ? 'доступом управляют владелец и админы' : 'только владелец меняет доступ';
  items.push(caption('access-hint', 2, 2 + offset, w - 4, hint, node.ownerOnly ? PALETTE.amber : PALETTE.muted));
  if (node.limits) {
    items.push(caption('limit-title', 2, 4 + offset, w - 4, 'агенты · каждому + общие', PALETTE.foreground));
    node.engines.forEach((engine, index) => {
      const limit = node.limits[engine];
      const y = 5 + offset + index;
      items.push(caption('engine-' + engine, 2, y, 6, engine));
      items.push(action('limit-' + engine, 9, y, limit ? '[' + limit.personal + ' + ' + limit.shared + ']' : '[без лимита]', () => {
        state.modal = { kind: 'limit', panel: m, engine,
          personal: String(limit?.personal ?? 1), shared: String(limit?.shared ?? 3) };
        draw();
      }, { color: PALETTE.positive, disabled: m.busy }));
    });
    if (node.fixedAgy && node.engines.includes('agy')) {
      items.push(caption('legacy-limit', 2, 5 + offset + node.engines.length, w - 4,
        'до обновления agy ≤ ' + node.fixedAgy, PALETTE.amber));
    }
  }
  const rows = [];
  const engines = ['codex', 'agy'].filter(e => node.engines.includes(e) || users.some(u => u.engines.includes(e)));
  const start = w - 2 - engines.length * 5;
  engines.forEach((engine, i) => items.push(caption('access-' + engine, start + 5 * i, header, 3, engine === 'codex' ? 'cdx' : 'agy')));
  users.forEach((user, y) => {
    const owner = user.id === node.owner;
    const name = user.username ? user.username + ' · ' + user.id : user.id;
    rows.push(caption('contact-' + user.id, 1, y, start - 3, (owner ? '★ ' : '') + name, PALETTE.foreground));
    engines.forEach((engine, i) => {
      const on = user.engines.includes(engine);
      rows.push(action('grant-' + engine + '-' + user.id, start - 1 + 5 * i, y, on ? '[●]' : '[○]',
        () => changeAccess(m, { action: 'grant', target: user.id, engine, enabled: !on }), {
          label: name + ' · ' + engine + (on ? ' · вкл' : ' · выкл'),
          disabled: owner || m.busy || (!on && !node.engines.includes(engine)),
          color: on ? PALETTE.positive : PALETTE.muted,
        }));
    });
  });
  items.push({ id: 'access-rows', type: 'scroll', x: 1, y: header + 2, width: w - 1, height: h - header - 3,
    label: 'доступ к движкам', contentRows: users.length, items: rows });
  const x = Math.floor((state.cols - w) / 2);
  return items.map(item => ({ ...item, x: item.x + x, y: item.y + 3 }));
}

function nodeOwnersModal(m) {
  const users = state.users.filter(u => u.allowed);
  const w = nodeWindowWidth(56);
  const h = Math.min(state.rows - 4, Math.max(7, users.length + 6));
  return {
    id: 'modal-overlay', type: 'overlay', scrimTopRows: 1,
    x: Math.floor((state.cols - w) / 2), y: Math.floor((state.rows - h) / 2),
    width: w, height: h, label: 'выбор владельца ноды',
    onDismiss: () => { state.modal = null; draw(); },
    items: [
      { id: 'no-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'ноды', color: PALETTE.muted },
      modalCloseBtn('no-close', w),
      { id: 'no-hint', type: 'text', x: 3, y: 2, width: w - 6, color: PALETTE.foreground,
        text: users.length ? 'выбери аккаунт' : 'нет аккаунтов с доступом' },
      { id: 'no-users', type: 'scroll', x: 1, y: 4, width: w - 1, height: h - 6,
        label: 'аккаунты с доступом', contentRows: users.length,
        items: users.map((user, y) => ({
          id: 'no-user-' + user.id, type: 'button', x: 2, y, color: PALETTE.positive,
          text: '[' + fitText(user.id + (user.username ? ' · ' + user.username : ''), w - 8, true) + ']',
          onActivate: () => nodeAction(m, 'list', { user }),
        })) },
    ],
  };
}

async function nodeAction(m, action, { id, user = m.user } = {}) {
  if (m.busy || state.modal !== m) return;
  m.busy = true;
  try {
    const result = await api('/admin/api/nodes', {
      method: 'POST', body: JSON.stringify({ owner: user.id, action, id }),
    });
    if (state.modal !== m) return;
    if (user.id === state.me.baseOwner) result.nodes.push({ id: 'nd1', name: state.me.baseName, online: true, base: true });
    state.modal = { kind: 'nodes', user, parent: m.parent || m, ...result };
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
  const count = Math.max(1, Math.min(7, state.rows - 11));
  const offset = m.offset || 0;
  const page = m.nodes.slice(offset, offset + count);
  const lines = m.invitation?.match(new RegExp('.{1,' + inner + '}', 'g')) || [];
  const h = 7 + (lines.length || page.length || 1);
  const items = [
    { id: 'nd-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText('ноды · ' + m.user.id + (m.user.username ? ' · ' + m.user.username : ''), w - 10, true), color: PALETTE.muted },
    modalCloseBtn('nd-close', w),
  ];
  const label = (id, y, text, color = PALETTE.muted, width = inner) =>
    items.push({ id, type: 'text', x: 3, y, text, width, color });
  const button = (id, x, y, text, onActivate) =>
    items.push({ id, type: 'button', x, y, text, onActivate, color: PALETTE.muted });
  const refresh = () => nodeAction(m, 'list');
  if (m.invitation) {
    label('nd-hint', 2, m.nodes[0].id + (inner < 40 ? ' · 15 мин' : ' · одноразовая ссылка на 15 мин'));
    lines.forEach((line, i) => label('nd-link-' + i, 4 + i, line, PALETTE.foreground));
    items.push(...modalFooterPair(w, h,
      { id: 'nd-done', text: '[готово]', onActivate: refresh },
      { id: 'nd-copy', text: '[скопировать]', color: PALETTE.positive, onActivate: async () => {
        try {
          await navigator.clipboard.writeText(m.invitation);
          showNotice('ссылка скопирована');
        } catch { showNotice('не удалось скопировать ссылку'); }
      } }));
  } else {
    button('nd-refresh', 3, 2, '[обновить]', refresh);
    if (offset) button('nd-prev', w - 11, 2, '[←]', () => { m.offset = offset - count; draw(); });
    if (offset + count < m.nodes.length) button('nd-next', w - 6, 2, '[→]', () => { m.offset = offset + count; draw(); });
    if (!page.length) label('nd-empty', 4, 'пока нет нод');
    page.forEach(({ id, name, online, paired, base }, i) => {
      const status = online ? 'в сети' : paired ? 'не в сети' : 'ожидает';
      label('nd-' + id, 4 + i, (name ? name + ' · ' : '') + id + ' · ' + status, online ? PALETTE.positive : PALETTE.muted, inner - 10);
      if (base) return;
      button('nd-drop-' + id, w - 13, 4 + i, m.confirm === id ? '[точно?]' : '[отозвать]', () => {
        if (m.confirm === id) return nodeAction(m, 'revoke', { id });
        m.confirm = id;
        draw();
      });
    });
    items.push(...modalFooterPair(w, h,
      { id: 'nd-back', text: '[назад]', onActivate: () => { state.modal = m.parent; draw(); } },
      { id: 'nd-add', text: '[выдать токен]', color: PALETTE.positive, onActivate: () => nodeAction(m, 'issue') }));
  }
  return { id: 'modal-overlay', type: 'overlay', scrimTopRows: 1,
    x: Math.floor((state.cols - w) / 2), y: Math.floor((state.rows - h) / 2),
    width: w, height: h, label: 'ноды', onDismiss: () => { state.modal = null; draw(); }, items };
}

function buildModalOverlay() {
  const m = state.modal;
  if (!m) return null;

  if (m.kind === 'limit') return limitModal(m);
  if (m.kind === 'node-owners') return nodeOwnersModal(m);
  if (m.kind === 'nodes') return nodeModal(m);
  if (m.kind === 'issued-token' && m.token) {
    const w = Math.min(state.cols - 2, 64);
    const lines = m.token.match(new RegExp('.{1,' + (w - 6) + '}', 'g'));
    const h = 6 + lines.length;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      scrimTopRows: 1,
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
            onActivate: () => {
              navigator.clipboard?.writeText(m.token).catch(() => {});
              showNotice('токен скопирован');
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
      scrimTopRows: 1,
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
          text: m.exec ? '[● команды на ВМ]' : '[○ команды на ВМ]',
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
      scrimTopRows: 1,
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
    const sessions = Array.isArray(usage.sessions) ? usage.sessions : [];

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
      if (!Number.isFinite(cx) || cx < 0 || cx > 1000000 || !Number.isFinite(ag) || ag < 0 || ag > 1000000) {
        showNotice('максимум должен быть числом от 0 до 1000000');
        return;
      }
      delete m.limCodex;
      delete m.limAgy;
      await upsertUser(
        {
          id: u.id,
          limits: {
            ...lim,
            enabled: true,
            codexMax: Math.round(cx),
            agyMax: Math.round(ag),
            allowExpensive: !lim.restrictModels,
          },
        },
        `лимиты обновлены: codex ${Math.round(cx)} · agy ${Math.round(ag)}`
      );
    };

    const tabs = { profile: 'профиль', rights: 'права', limits: 'лимиты', chats: 'диалоги' };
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
      pair('agent', 7, 'агент', String(u.agentId || '—'));
      pair('active', 8, inner < 30 ? 'активен' : 'активность', formatDateTime(usage.lastActiveAt));
      line('nl', 10, 'заметка');
      input('ud-note', 'note', 11, 'заметка', u.note || '', inner, saveNote);
      line('storage', 13, 'диск · ' + fmtBytes(stInfo.usedBytes) + ' из ' + fmtBytes(stInfo.quotaBytes));
      line('quota-name', 15, 'квота в МБ');
      input('ud-quota', 'quotaMb', 15, 'квота в МБ', defaultQuotaMb, 8, saveQuota);
      items.push(action('ud-qsave', 3, 17, '[задать квоту]', saveQuota, { disabled: !u.allowed }));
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
        for (const [engine, field, row, id] of [['codex', 'limCodex', 11, 'cx'], ['agy', 'limAgy', 13, 'ag']]) {
          const used = lu?.weekly?.[engine + 'Used'];
          items.push(caption('ud-lim-' + id + 'l', 3, row, inner - 9,
            engine + (used == null ? '' : ' · ' + used), PALETTE.foreground));
          input('ud-lim-' + id, field, row, 'недельный максимум ' + engine, String(lim[engine + 'Max']), 8, saveLimits);
        }
        if (lu) {
          pair('5h', 15, 'за 5 часов', (lu.fiveHour?.usedPercent ?? 0) + '%');
          pair('week', 16, 'за неделю', (lu.weekly?.usedPercent ?? 0) + '%');
        }
        footer(save('ud-lim-save', saveLimits));
      }
    } else {
      pair('sessions', 6, 'диалоги', String(usage.sessionsCount || 0));
      pair('messages', 7, 'сообщения', String(usage.messagesCount || 0));
      pair('tokens', 8, 'токены', formatTokens(usage.totalTokens));
      pair('input', 9, 'входящие', formatTokens(usage.inputTokens));
      pair('output', 10, 'исходящие', formatTokens(usage.outputTokens));
      line('recent', 12, 'последние диалоги');
      const history = [];
      if (!sessions.length) history.push(caption('ud-empty', 2, 0, inner, 'пока нет диалогов'));
      sessions.forEach((s, i) => {
        const info = [formatDateTime(s.updatedAt), formatTokens(s.totalTokens), s.agentId].filter(Boolean).join(' · ');
        history.push(caption('uds-t-' + i, 2, 3 * i, inner, s.title || s.key, PALETTE.foreground),
          caption('uds-r-' + i, 2, 3 * i + 1, inner, info));
      });
      items.push({ id: 'ud-scroll', type: 'scroll', x: 1, y: 13, width: w - 1, height: h - 14,
        label: 'диалоги пользователя', items: history });
    }
    return { id: 'modal-overlay', type: 'overlay', scrimTopRows: 1, x, y, width: w, height: h,
      label: 'профиль ' + (u.username || u.id), onDismiss: () => { state.modal = null; draw(); }, items };
  }

  return null;
}

const filters = { all: 'все', allowed: 'с доступом', admin: 'админы', exec: 'exec', limited: 'с лимитами' };
const sorts = { active: 'активность', tokens: 'токены', rights: 'права' };

function openUser(user) {
  state.modal = { kind: 'user-detail', user, tab: 'profile', note: user.note || '' };
  draw();
}

function addContact() {
  state.modal = { kind: 'add-user', id: '', note: '', admin: false, exec: false };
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
  exec: { key: 'exec', title: 'exec', label: 'команды на ВМ' },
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
  // Optional columns collapse into the profile. The name never absorbs a wide viewport.
  const gap = cols >= 90 ? 3 : 2;
  const fields = [
    ['user', 'контакт', 12, 0],
    ['id', 'ID', 11, 6],
    ['note', 'заметка', 14, 7],
    ...Object.entries(rights).map(([id, r]) => [id, r.title, textWidth(r.title), id === 'allow' ? 1 : 4, 'center']),
    ['limit', 'лимит', 6, 8, 'right'],
    ['chat', 'чаты', 5, 5, 'right'],
    ['msg', 'сообщ.', 7, 5, 'right'],
    ['tok', 'токены', 8, 2, 'right'],
    ['act', 'активность', 14, 3, 'right'],
  ];
  let shown;
  let room;
  for (let priority = 8; priority >= 0; priority--) {
    shown = fields.filter(f => f[3] <= priority);
    room = cols - 6 - (shown.length - 1) * gap - shown.reduce((n, f) => n + f[2], 0);
    if (room >= 0) break;
  }
  const note = shown.find(f => f[0] === 'note');
  if (note) {
    const grow = Math.max(0, room - 12);
    note[2] += grow;
    room -= grow;
  }
  shown[0][2] += room;
  let x = 3;
  return shown.map(([key, title, width, , align]) => {
    const col = { key, title, width, x, align };
    x += width + gap;
    return col;
  });
}

function buildUserTable(items, headerY, bottom) {
  const cols = tableColumns(state.cols);
  const users = getFilteredSortedUsers();
  const rows = [];
  const align = (c, text) => {
    const spare = Math.max(0, c.width - textWidth(text));
    return c.align === 'right' ? spare : c.align === 'center' ? Math.floor(spare / 2) : 0;
  };
  for (const c of cols) {
    const dx = align(c, c.title);
    items.push(caption('th-' + c.key, c.x + dx, headerY, c.width - dx, c.title));
  }
  const stride = state.rows < 32 ? 1 : 2;
  users.forEach((u, index) => {
    const y = index * stride;
    const usage = u.usage || {};
    const fields = {
      id: u.username ? u.id : '—', note: userNote(u),
      limit: u.limits?.enabled ? (u.limitsUsage?.weekly?.usedPercent ?? 0) + '%' : u.limits?.restrictModels ? 'модели' : '—',
      chat: String(usage.sessionsCount || 0), msg: String(usage.messagesCount || 0),
      tok: formatTokens(usage.totalTokens), act: formatDateTime(usage.lastActiveAt),
    };
    for (const c of cols) {
      const x = c.x - 1;
      if (c.key === 'user') {
        const name = u.username || u.id;
        const tag = state.me?.owner === u.id ? ' · я' : '';
        rows.push(action('u-open-' + u.id, x, y, '[' + fitText(name + tag, c.width - 2, true) + ']',
          () => openUser(u), { label: 'открыть профиль ' + name, color: u.allowed ? PALETTE.positive : PALETTE.muted }));
      } else if (rights[c.key]) {
        rows.push(rightButton(u, c.key, x + align(c, '[●]'), y));
      } else {
        const value = fields[c.key];
        const dx = align(c, value);
        const tone = !value || value === '0' || value === '—' ? PALETTE.dim
          : ['id', 'act'].includes(c.key) ? PALETTE.muted : PALETTE.foreground;
        rows.push(caption('u-' + c.key + '-' + u.id, x + dx, y, c.width - dx, value, tone));
      }
    }
  });
  if (!users.length) rows.push(caption('u-empty', 2, 0, state.cols - 6,
    state.loading ? 'загрузка…' : 'ничего не найдено'));
  items.push({ id: 'scroll-users', type: 'scroll', x: 1, y: headerY + 2, width: state.cols - 1,
    height: bottom - headerY - 2, contentRows: Math.max(1, users.length * stride - stride + 1),
    label: 'пользователи', items: rows });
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

function buildMainItems() {
  const { cols, rows, summary: sm } = state;
  const items = [];
  const narrow = cols < 60;
  const end = rightActions(items, cols - 1, 0, [
    action('tb-app', 0, 0, '[Amadeus]', () => { window.location.href = 'https://amadeus.master-ferrari.com/app/'; }),
    action('tb-out', 0, 0, '[выйти]', logout),
  ]);
  const brand = narrow ? 'Kurisu' : 'Kurisu · администрирование';
  items.push(caption('tb-brand', 1, 0, end - 2, brand, PALETTE.foreground));
  const me = state.me?.username || state.me?.owner || '';
  if (end > textWidth(brand + me) + 5) items.push(caption('tb-me', end - 2 - textWidth(me), 0, textWidth(me), me));

  const refresh = action('btn-ref', 0, 0, narrow ? '[↻]' : '[обновить]', loadUsers, { label: 'обновить', disabled: state.loading });
  buildTabs(items);
  if (state.tab || !state.me.admin) {
    rightActions(items, cols - 2, 2, [refresh]);
    if (state.panel?.node) items.push(...accessItems(state.panel));
    else items.push(caption('tab-status', 1, 4, cols - 2, state.panel?.error || (state.tab ? 'загрузка…' : 'нет нод в управлении')));
    items.push(caption('tab-notice', 1, rows - 1, cols - 2, state.notice || '', PALETTE.amber));
    const overlay = buildModalOverlay();
    if (overlay) items.push(overlay);
    return items;
  }
  const metrics = [
    ['с доступом', sm.totalAllowed], ['админы', sm.totalAdmins], ['exec', sm.totalExec],
    ['лимиты', sm.totalLimited],
    ['диалоги', sm.totalSessions], ['токены', formatTokens(sm.totalTokens)],
  ];
  const count = cols < 40 ? 2 : cols < 60 ? 3 : cols < 86 ? 5 : 6;
  const stats = [...metrics.slice(0, count - 1), metrics.at(-1)];
  items.push({ id: 'box-top', type: 'box', x: 0, y: 2, width: cols, height: 5,
    title: 'сводка', color: PALETTE.muted });
  rightActions(items, cols - 2, 2, [refresh]);
  stats.forEach(([label, value], i) => {
    const x = 3 + Math.floor(i * (cols - 5) / count);
    const width = Math.floor((cols - 5) / count) - 1;
    items.push(caption('stat-name-' + i, x, 3, width, label));
    items.push(caption('stat-value-' + i, x, 4, width, value ?? 0, PALETTE.foreground));
  });

  const top = 7;
  const bottom = rows - 2;
  const headerY = top + (narrow ? 5 : 3);
  items.push({ id: 'box-users', type: 'box', x: 0, y: top, width: cols, height: bottom - top + 1,
    title: narrow ? '' : 'пользователи', color: PALETTE.muted, dividers: [headerY - top + 1] });
  rightActions(items, cols - 2, top, [
    action('btn-add', 0, 0, narrow ? '[+ контакт]' : '[+ добавить контакт]', addContact),
    action('btn-nodes', 0, 0, narrow ? '[ноды]' : '[регистрация нод]', () => { state.modal = { kind: 'node-owners' }; draw(); }, { disabled: state.loading }),
  ]);
  const menuStart = rightActions(items, cols - 2, top + (narrow ? 3 : 1), [
    listMenu('btn-filter', 'filterBy', filters, cols < 36 && state.filterBy === 'allowed' ? 'доступ' : filters[state.filterBy]),
    listMenu('btn-sort', 'sortBy', sorts, (cols < 82 ? '' : 'сортировка · ') + sorts[state.sortBy]),
  ]);
  const searchWidth = Math.min(36, (narrow ? cols - 3 : menuStart - 2) - 10);
  items.push(caption('search-label', 3, top + 1, 6, 'поиск'));
  items.push({ id: 'user-search', type: 'input', x: 10, y: top + 1, width: searchWidth,
    value: state.search, label: 'поиск по имени, ID и заметке', placeholder: fitText('имя, ID или заметка', searchWidth),
    onInput: search => updateList({ search }) });
  const shown = buildUserTable(items, headerY, bottom);
  const status = state.notice ? '✦ ' + state.notice : state.loading ? 'загрузка…'
    : 'показано ' + shown + ' из ' + state.users.length + (narrow ? '' : ' · нажми на имя для профиля');
  items.push(caption('st-foot', 1, rows - 1, cols - 2, status, state.notice ? PALETTE.amber : PALETTE.muted));
  const overlay = buildModalOverlay();
  if (overlay) items.push(overlay);
  return items;
}

function styleActions(items) {
  for (const item of items) {
    if (item.type === 'button' || item.type === 'menu') {
      item.color ??= PALETTE.muted;
      item.hoverColor = item.color === PALETTE.positive ? PALETTE.muted : PALETTE.positive;
    }
    if (item.items) styleActions(item.items);
  }
}

function draw() {
  const items = state.authChecking
    ? buildCheckingItems()
    : state.authed
      ? buildMainItems()
      : buildLoginItems();
  styleActions(items);
  frame.render(items);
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
}

init();
