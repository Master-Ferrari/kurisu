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

const PALETTE = {
  background: '#130e20',
  foreground: '#eee2ee',
  line: '#452e5c',
  light: '#ffb4d1',
  negative: '#ff6b98',
  muted: '#9b83ad',
  dim: '#6e5882',
  green: '#8ee0a8',
  positive: '#8ee0a8',
  amber: '#ffd18c',
};

const state = {
  cols: 120,
  rows: 42,
  loading: true,
  authChecking: true,
  authed: false,
  me: null,
  users: [],
  summary: { totalAllowed: 0, totalAdmins: 0, totalExec: 0, totalTokens: 0, totalMessages: 0, totalSessions: 0 },
  sortBy: 'active', // 'active' | 'tokens' | 'rights'
  filterBy: 'all',  // 'all' | 'allowed' | 'admin' | 'exec'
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
    cols: Math.max(76, Math.floor(window.innerWidth / cellMetrics.cellWidth)),
    rows: Math.max(24, Math.floor(window.innerHeight / cellMetrics.cellHeight)),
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
    background: PALETTE.background,
    foreground: PALETTE.foreground,
    muted: PALETTE.muted,
    dim: PALETTE.dim,
    line: PALETTE.line,
    light: PALETTE.light,
    negative: PALETTE.negative,
    green: PALETTE.green,
    amber: PALETTE.amber,
    surface: PALETTE.background,
    overlayBg: PALETTE.background,
    hoverBg: PALETTE.background,
  },
  label: 'Kurisu Admin',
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
    const data = await api('/admin/api/users');
    state.authed = true;
    state.me = data.me || null;
    state.users = data.users || [];
    state.summary = data.summary || state.summary;
    state.loginError = '';
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      state.authed = false;
      if (err.status === 403) state.loginError = 'у этой учётной записи нет прав администратора';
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
    const res = await api('/admin/auth/verify-code', {
      method: 'POST',
      body: JSON.stringify({ target, code }),
    });
    state.loginCode = '';
    state.loginStep = 'target';
    state.loginBusy = false;
    state.authed = true;
    state.authChecking = false;
    if (res?.owner) state.me = { owner: res.owner, username: state.loginDisplay || '' };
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
    const res = await api('/admin/auth/login-token', { method: 'POST', body: JSON.stringify({ token }) });
    state.loginToken = '';
    state.authed = true;
    state.authChecking = false;
    if (res?.owner) state.me = { owner: res.owner, username: '' };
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
  state.me = null;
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
  let list = [...state.users];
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
  const w = Math.min(cols - 4, 42);
  const h = 5;
  const x = Math.floor((cols - w) / 2);
  const y = Math.max(2, Math.floor((rows - h) / 2));
  const msg = 'проверка сессии…';
  return [
    { id: 'tb-bg', type: 'text', x: 0, y: 0, width: cols, text: ' '.repeat(cols), bg: PALETTE.background },
    { id: 'tb-title', type: 'text', x: 2, y: 0, width: 34, text: 'Kurisu Admin · панель управления', color: PALETTE.muted, bg: PALETTE.background },
    { id: 'chk-box', type: 'box', x, y, width: w, height: h, title: 'Kurisu Admin', color: PALETTE.line, titleColor: PALETTE.muted },
    { id: 'chk-txt', type: 'text', x: x + Math.max(2, Math.floor((w - textWidth(msg)) / 2)), y: y + 2, width: w - 4, text: msg, color: PALETTE.muted },
  ];
}

function buildLoginItems() {
  const cols = state.cols;
  const rows = state.rows;
  const items = [
    { id: 'tb-bg', type: 'text', x: 0, y: 0, width: cols, text: ' '.repeat(cols), bg: PALETTE.background },
    { id: 'tb-title', type: 'text', x: 2, y: 0, width: 32, text: 'Kurisu Admin · вход', color: PALETTE.muted, bg: PALETTE.background },
  ];

  const w = Math.min(cols - 4, 62);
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
    const backTxt = '[вход через Telegram]';
    items.push(
      { id: 'lg-lbl', type: 'text', x: x + 3, y: y + 2, width: innerW, text: 'персональный токен администратора:', color: PALETTE.muted },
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
      { id: 'lg-lbl', type: 'text', x: x + 3, y: y + 2, width: innerW, text: 'логин Telegram:', color: PALETTE.muted },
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
        text: state.loginBusy ? '[отправка…]' : '[получить код]',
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
        text: `код отправлен в ЛС (${fitText(state.loginDisplay || state.loginTarget, Math.max(8, innerW - 22), true)}):`,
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
      text: state.loginBusy ? '[отправка…]' : '[попросить доступ у админов]',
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

function nodeOwnersModal(m) {
  const users = state.users.filter(u => u.allowed);
  const w = nodeWindowWidth(64);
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
      { id: 'no-users', type: 'scroll', x: 3, y: 4, width: w - 5, height: h - 6,
        label: 'аккаунты с доступом', contentRows: users.length,
        items: users.map((user, y) => ({
          id: 'no-user-' + user.id, type: 'button', x: 0, y, color: PALETTE.positive,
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
    state.modal = { kind: 'nodes', user, parent: m.parent || m, ...result };
    draw();
  } catch (err) {
    showNotice(err.message, 5000);
  } finally {
    m.busy = false;
  }
}

function nodeModal(m) {
  const w = nodeWindowWidth(72);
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
    page.forEach(({ id, online, paired }, i) => {
      const status = online ? 'в сети' : paired ? 'не в сети' : 'ожидает';
      label('nd-' + id, 4 + i, id + ' · ' + status, online ? PALETTE.positive : PALETTE.muted, inner - 10);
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

  if (m.kind === 'node-owners') return nodeOwnersModal(m);
  if (m.kind === 'nodes') return nodeModal(m);
  if (m.kind === 'issued-token' && m.token) {
    const w = Math.min(state.cols - 4, 64);
    const h = 7;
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
        { id: 'it-box', type: 'box', x: 0, y: 0, width: w, height: h, title: `токен для ${m.owner}`, color: PALETTE.muted },
        modalCloseBtn('it-close', w),
        { id: 'it-hint', type: 'text', x: 3, y: 2, width: w - 6, text: 'сохрани этот токен — повторно он не отобразится:', color: PALETTE.muted },
        { id: 'it-tok', type: 'text', x: 3, y: 4, width: w - 6, text: m.token, color: PALETTE.foreground },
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
    const w = Math.min(state.cols - 4, 64);
    const h = 12;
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
        { id: 'au-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'добавить контакт ТГ', color: PALETTE.muted },
        modalCloseBtn('au-close', w),
        { id: 'au-l1', type: 'text', x: 3, y: 2, width: w - 6, text: 'Telegram ID (или @username, если уже писал боту):', color: PALETTE.muted },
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
        { id: 'au-l2', type: 'text', x: 3, y: 5, width: w - 6, text: 'заметка / имя (необязательно):', color: PALETTE.muted },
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
          text: m.admin ? '[● права админа: вкл]' : '[○ права админа: выкл]',
          onActivate: () => { m.admin = !m.admin; draw(); },
        },
        {
          id: 'au-exec',
          type: 'button',
          x: 28,
          y: 9,
          text: m.exec ? '[● exec на сервере: вкл]' : '[○ exec на сервере: выкл]',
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
    const w = Math.min(state.cols - 4, 60);
    const h = 7;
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
        { id: 'cr-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'удалить из дозволенных', color: PALETTE.muted },
        modalCloseBtn('cr-close', w),
        { id: 'cr-t', type: 'text', x: 3, y: 3, width: w - 6, text: `убрать ${u.username || u.id} (${u.id}) из allowlist?`, color: PALETTE.foreground, marquee: true },
        ...modalFooterPair(
          w,
          h,
          { id: 'cr-no', text: '[отмена]', onActivate: () => { state.modal = null; draw(); } },
          {
            id: 'cr-ok',
            text: '[удалить доступ]',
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
    const w = Math.min(state.cols - 4, 78);
    const h = Math.min(state.rows - 4, lim.enabled ? 30 : 28);
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const usage = u.usage || {};
    const sessions = Array.isArray(usage.sessions) ? usage.sessions : [];

    const sessItems = [];
    if (!sessions.length) {
      sessItems.push({ id: 'ud-empty', type: 'text', x: 1, y: 0, width: w - 8, text: 'диалогов пока нет', color: PALETTE.dim });
    } else {
      sessions.forEach((s, idx) => {
        const dt = formatDateTime(s.updatedAt);
        const tk = formatTokens(s.totalTokens);
        const right = `[${s.agentId}] ${tk} tok · ${dt}`;
        const titleW = Math.max(10, w - 8 - textWidth(right) - 2);
        sessItems.push(
          { id: `uds-t-${idx}`, type: 'text', x: 1, y: idx, width: titleW, text: String(s.title || s.key), color: PALETTE.foreground, marquee: true },
          { id: `uds-r-${idx}`, type: 'text', x: w - 7 - textWidth(right), y: idx, width: textWidth(right), text: right, color: PALETTE.muted }
        );
      });
    }

    const stInfo = u.storage || { usedBytes: 0, quotaBytes: 2 * 1024 * 1024 * 1024 };
    const fmtBytes = (b) => {
      const n = Number(b || 0);
      if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
      if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
      return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    };
    const defaultQuotaMb = String(Math.round((stInfo.quotaBytes || 2 * 1024 * 1024 * 1024) / (1024 * 1024)));
    const saveNote = async () => {
      await upsertUser({ id: u.id, note: m.note ?? u.note ?? '' }, 'заметка сохранена');
    };
    const saveQuota = async () => {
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

    const hasCodex = u.codex !== false;
    const limItems = [
      {
        id: 'ud-codex',
        type: 'button',
        x: 3,
        y: 10,
        text: hasCodex ? '[● codex: вкл]' : '[○ codex: выкл]',
        disabled: !u.allowed,
        onActivate: () =>
          upsertUser(
            { id: u.id, codex: !hasCodex },
            !hasCodex ? `${u.username || u.id}: доступ к codex включён` : `${u.username || u.id}: доступ к codex отключён`
          ),
      },
      {
        id: 'ud-agy',
        type: 'button',
        x: 21,
        y: 10,
        text: u.agy ? '[● antigravity: вкл]' : '[○ antigravity: выкл]',
        disabled: !u.allowed,
        onActivate: () =>
          upsertUser(
            { id: u.id, agy: !u.agy },
            !u.agy ? `${u.username || u.id}: доступ к antigravity включён` : `${u.username || u.id}: доступ к antigravity отключён`
          ),
      },
      {
        id: 'ud-lim-en',
        type: 'button',
        x: 3,
        y: 12,
        text: lim.enabled ? '[● лимит по квотам]' : '[○ лимит по квотам]',
        disabled: !u.allowed,
        onActivate: toggleLimited,
      },
      {
        id: 'ud-lim-mod',
        type: 'button',
        x: 24,
        y: 12,
        text: lim.restrictModels ? '[● ограничить модели]' : '[○ ограничить модели]',
        disabled: !u.allowed,
        onActivate: toggleRestrictModels,
      },
    ];
    let sessHeaderY = 14;
    let dividers = [9, 11, 13];
    if (lim.enabled) {
      limItems.push(
        { id: 'ud-lim-cxl', type: 'text', x: 3, y: 13, width: 11, text: 'codex нед:', color: PALETTE.muted },
        {
          id: 'ud-lim-cx',
          type: 'input',
          x: 14,
          y: 13,
          width: 8,
          value: m.limCodex !== undefined ? m.limCodex : String(lim.codexMax),
          label: 'недельный максимум codex',
          onInput: (v) => { m.limCodex = v; },
          onSubmit: saveLimits,
        },
        { id: 'ud-lim-agl', type: 'text', x: 24, y: 13, width: 9, text: 'agy нед:', color: PALETTE.muted },
        {
          id: 'ud-lim-ag',
          type: 'input',
          x: 33,
          y: 13,
          width: 8,
          value: m.limAgy !== undefined ? m.limAgy : String(lim.agyMax),
          label: 'недельный максимум agy',
          onInput: (v) => { m.limAgy = v; },
          onSubmit: saveLimits,
        },
        { id: 'ud-lim-save', type: 'button', x: 43, y: 13, text: '[сохранить лимит]', onActivate: saveLimits }
      );
      if (lu) {
        const statTxt = `расход: 5ч ${lu.fiveHour?.usedPercent ?? 0}% · нед ${lu.weekly?.usedPercent ?? 0}% · codex ${lu.weekly?.codexUsed ?? 0}/${lu.weekly?.codexMax ?? lim.codexMax} · agy ${lu.weekly?.agyUsed ?? 0}/${lu.weekly?.agyMax ?? lim.agyMax}`;
        limItems.push({ id: 'ud-lim-stat', type: 'text', x: 3, y: 14, width: w - 6, text: statTxt, color: PALETTE.dim, marquee: true });
        dividers = [9, 11, 15];
        sessHeaderY = 16;
      } else {
        dividers = [9, 11, 14];
        sessHeaderY = 15;
      }
    }

    return {
      id: 'modal-overlay',
      type: 'overlay',
      scrimTopRows: 1,
      x,
      y,
      width: w,
      height: h,
      label: 'профиль пользователя',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'ud-box', type: 'box', x: 0, y: 0, width: w, height: h, title: `пользователь ${u.username || u.id}`, color: PALETTE.muted, dividers },
        modalCloseBtn('ud-close', w),
        { id: 'ud-id', type: 'text', x: 3, y: 2, width: w - 6, text: `ID: ${u.id}   ник: ${u.username || '—'}   агент: ${u.agentId}`, color: PALETTE.foreground },
        {
          id: 'ud-stat',
          type: 'text',
          x: 3,
          y: 3,
          width: w - 6,
          text: `токены: ${formatTokens(usage.totalTokens)} · вх ${formatTokens(usage.inputTokens)} / исх ${formatTokens(usage.outputTokens)} · чатов: ${usage.sessionsCount || 0} · сообщ.: ${usage.messagesCount || 0}`,
          color: PALETTE.green,
          marquee: true,
        },
        { id: 'ud-act', type: 'text', x: 3, y: 4, width: w - 6, text: `активность: ${formatDateTime(usage.lastActiveAt)} · диск: ${fmtBytes(stInfo.usedBytes)} / ${fmtBytes(stInfo.quotaBytes)}`, color: PALETTE.amber, marquee: true },
        ...(u.admin
          ? [{ id: 'ud-tokbtn', type: 'button', x: w - 24, y: 4, text: '[выдать новый токен]', onActivate: () => issueTokenForAdmin(u.id) }]
          : []),
        { id: 'ud-nodes', type: 'button', x: 3, y: 5, text: '[ноды]', color: PALETTE.muted, onActivate: () => nodeAction(m, 'list') },
        { id: 'ud-nl', type: 'text', x: 3, y: 6, width: 9, text: 'заметка:', color: PALETTE.muted },
        {
          id: 'ud-note',
          type: 'input',
          x: 12,
          y: 6,
          width: Math.max(14, w - 28),
          value: m.note !== undefined ? m.note : u.note || '',
          label: 'заметка о пользователе',
          onInput: (v) => { m.note = v; },
          onSubmit: saveNote,
        },
        { id: 'ud-nsave', type: 'button', x: w - 14, y: 6, text: '[сохранить]', onActivate: saveNote },
        { id: 'ud-ql', type: 'text', x: 3, y: 8, width: 17, text: 'квота диска МБ:', color: PALETTE.muted },
        {
          id: 'ud-quota',
          type: 'input',
          x: 21,
          y: 8,
          width: 12,
          value: m.quotaMb !== undefined ? m.quotaMb : defaultQuotaMb,
          label: 'квота хранилища в мегабайтах',
          onInput: (v) => { m.quotaMb = v; },
          onSubmit: saveQuota,
        },
        { id: 'ud-qsave', type: 'button', x: 35, y: 8, text: '[задать квоту]', onActivate: saveQuota },
        ...limItems,
        { id: 'ud-sh', type: 'text', x: 3, y: sessHeaderY, width: w - 6, text: 'последние диалоги и юзадж:', color: PALETTE.muted },
        { id: 'ud-scroll', type: 'scroll', x: 2, y: sessHeaderY + 1, width: w - 4, height: Math.max(3, h - sessHeaderY - 3), label: 'диалоги пользователя', items: sessItems },
      ],
    };
  }

  return null;
}

function buildMainItems() {
  const cols = state.cols;
  const rows = state.rows;
  const items = [];

  // Top Title Bar
  items.push(
    { id: 'tb-bg', type: 'text', x: 0, y: 0, width: cols, text: ' '.repeat(cols), bg: PALETTE.background },
    { id: 'tb-brand', type: 'text', x: 2, y: 0, width: 34, text: 'Kurisu Admin · панель управления', color: PALETTE.muted, bg: PALETTE.background }
  );
  const meStr = state.me?.username || state.me?.owner || 'admin';
  const outTxt = '[выйти]';
  const appTxt = '[в Amadeus]';
  let rx = cols - 1;
  rx -= textWidth(outTxt);
  items.push({ id: 'tb-out', type: 'button', x: rx, y: 0, text: outTxt, buttonSurface: 'header', intent: 'danger', bg: PALETTE.background, onActivate: () => logout() });
  rx -= 1 + textWidth(appTxt);
  items.push({ id: 'tb-app', type: 'button', x: rx, y: 0, text: appTxt, buttonSurface: 'header', bg: PALETTE.background, onActivate: () => { window.location.href = 'https://amadeus.master-ferrari.com/app/'; } });
  rx -= 2 + textWidth(meStr);
  items.push({ id: 'tb-me', type: 'text', x: rx, y: 0, width: textWidth(meStr), text: meStr, color: PALETTE.green, bg: PALETTE.background });

  // Summary & Toolbar Box (rows 1..5)
  const sm = state.summary;
  const summaryLine = `дозволенных: ${sm.totalAllowed}  │  админов: ${sm.totalAdmins}  │  exec на сервере: ${sm.totalExec}  │  лимит: ${sm.totalLimited || 0}  │  чатов: ${sm.totalSessions}  │  токенов: ${formatTokens(sm.totalTokens)}`;
  items.push(
    { id: 'box-top', type: 'box', x: 0, y: 1, width: cols, height: 5, title: 'сводка и управление', color: PALETTE.line, dividers: [3] },
    { id: 'sum-txt', type: 'text', x: 2, y: 2, width: cols - 4, text: summaryLine, color: PALETTE.foreground, marquee: true }
  );

  // Toolbar controls on row 4
  const visible = visibleColumns();
  const compact = visible < cols;
  const addBtn = compact ? '[+ контакт]' : cols < 115 ? '[+ контакт ТГ]' : '[+ добавить контакт ТГ]';
  const nodesBtn = '[ноды]';
  const refBtn = visible < 35 ? '[↻]' : '[↻ обновить]';
  const groupWidth = textWidth(addBtn) + textWidth(nodesBtn) + textWidth(refBtn) + 4;
  let tx = compact ? Math.floor((cols - groupWidth) / 2) : 2;
  items.push({
    id: 'btn-add',
    type: 'button',
    x: tx,
    y: 4,
    text: addBtn,
    intent: 'success',
    onActivate: () => {
      state.modal = { kind: 'add-user', id: '', note: '', admin: false, exec: false };
      draw();
      setTimeout(() => frame.focus('au-id'), 0);
    },
  });
  tx += textWidth(addBtn) + 2;

  items.push({
    id: 'btn-nodes', type: 'button', x: tx, y: 4, text: nodesBtn,
    color: PALETTE.positive, disabled: state.loading,
    onActivate: () => { state.modal = { kind: 'node-owners' }; draw(); },
  });
  tx += textWidth(nodesBtn) + 2;

  items.push({
    id: 'btn-ref',
    type: 'button',
    x: tx,
    y: 4,
    text: refBtn,
    label: 'обновить список пользователей',
    onActivate: () => loadUsers().then(() => showNotice('данные обновлены')),
  });
  tx += textWidth(refBtn) + 3;

  const filters = [
    ['all', 'все'],
    ['allowed', 'дозволенные'],
    ['admin', 'админы'],
    ['exec', 'exec'],
  ];
  for (const [fk, fl] of filters) {
    const txt = state.filterBy === fk ? `[● ${fl}]` : `[${fl}]`;
    if (tx + textWidth(txt) < cols - 28) {
      items.push({
        id: `flt-${fk}`,
        type: 'button',
        x: tx,
        y: 4,
        text: txt,
        onActivate: () => { state.filterBy = fk; draw(); },
      });
      tx += textWidth(txt) + 1;
    }
  }

  const sortMap = { active: 'активность', tokens: 'токены', rights: 'права' };
  const sortOrder = ['active', 'tokens', 'rights'];
  const sortTxt = `[сорт: ${sortMap[state.sortBy]}]`;
  items.push({
    id: 'btn-sort',
    type: 'button',
    x: Math.max(tx + 1, cols - textWidth(sortTxt) - 2),
    y: 4,
    text: sortTxt,
    onActivate: () => {
      const nextIdx = (sortOrder.indexOf(state.sortBy) + 1) % sortOrder.length;
      state.sortBy = sortOrder[nextIdx];
      draw();
    },
  });

  // Main Users Table Box (rows 6 .. rows-2)
  const tableTop = 6;
  const tableH = Math.max(8, rows - 1 - tableTop);
  items.push({
    id: 'box-users',
    type: 'box',
    x: 0,
    y: tableTop,
    width: cols,
    height: tableH,
    title: 'пользователи, права и юзадж',
    color: PALETTE.line,
    dividers: [2],
  });

  // Responsive column layout inside scroll area (width = cols - 2)
  const innerW = cols - 2;
  const colDelX = innerW - 5;
  const colActW = 14;
  const colActX = colDelX - colActW - 1;
  const colTokW = 9;
  const colTokX = colActX - colTokW - 1;
  const colMsgW = 10;
  const colMsgX = colTokX - colMsgW - 1;
  const colAgyX = colMsgX - 17;
  const colCodexX = colAgyX - 11;
  const colExecX = colCodexX - 10;
  const colAdmX = colExecX - 11;
  const colAllowX = colAdmX - 9;
  const colUserW = Math.max(14, colAllowX - 2);

  const hdrY = tableTop + 1;
  items.push(
    { id: 'th-user', type: 'text', x: 2, y: hdrY, width: colUserW, text: 'контакт / Telegram ID', color: PALETTE.muted },
    { id: 'th-allow', type: 'text', x: colAllowX + 1, y: hdrY, width: 8, text: 'доступ', color: PALETTE.muted },
    { id: 'th-adm', type: 'text', x: colAdmX + 1, y: hdrY, width: 10, text: 'админ', color: PALETTE.muted },
    { id: 'th-exec', type: 'text', x: colExecX + 1, y: hdrY, width: 9, text: 'exec вм', color: PALETTE.muted },
    { id: 'th-codex', type: 'text', x: colCodexX + 1, y: hdrY, width: 10, text: 'Codex', color: PALETTE.muted },
    { id: 'th-agy', type: 'text', x: colAgyX + 1, y: hdrY, width: 14, text: 'Antigravity', color: PALETTE.muted },
    { id: 'th-msg', type: 'text', x: colMsgX + 1, y: hdrY, width: colMsgW, text: 'чат/сообщ', color: PALETTE.muted },
    { id: 'th-tok', type: 'text', x: colTokX + 1, y: hdrY, width: colTokW, text: 'токены', color: PALETTE.muted },
    { id: 'th-act', type: 'text', x: colActX + 1, y: hdrY, width: colActW, text: 'активность', color: PALETTE.muted }
  );

  const visibleUsers = getFilteredSortedUsers();
  const rowItems = [];
  if (state.loading && !visibleUsers.length) {
    rowItems.push({ id: 'u-load', type: 'text', x: 2, y: 1, width: innerW - 4, text: 'загрузка пользователей и статистики…', color: PALETTE.muted });
  } else if (!visibleUsers.length) {
    rowItems.push({ id: 'u-empty', type: 'text', x: 2, y: 1, width: innerW - 4, text: 'нет пользователей по выбранному фильтру', color: PALETTE.dim });
  } else {
    visibleUsers.forEach((u, idx) => {
      const ry = idx * 2;
      const isMe = state.me?.owner === u.id;
      const namePart = u.username ? `${u.username} (${u.id})` : u.id;
      const limTag = u.limits?.enabled
        ? ` · лим ${u.limitsUsage?.weekly?.usedPercent ?? 0}%`
        : u.limits?.restrictModels
          ? ' · без дорогих'
          : '';
      const baseLabel = u.note && !namePart.includes(u.note) ? `${namePart} · ${u.note}` : namePart;
      const label = `${baseLabel}${limTag}`;

      rowItems.push(
        {
          id: `u-open-${u.id}`,
          type: 'button',
          x: 1,
          y: ry,
          width: colUserW,
          text: fitText((isMe ? '★ ' : '  ') + label, colUserW, true),
          color: u.allowed ? (u.admin ? PALETTE.light : PALETTE.foreground) : PALETTE.dim,
          label: `детали ${namePart}`,
          onActivate: () => {
            state.modal = { kind: 'user-detail', user: u, note: u.note || '' };
            draw();
          },
        },
        {
          id: `u-allow-${u.id}`,
          type: 'button',
          x: colAllowX,
          y: ry,
          text: u.allowed ? '[● да]' : '[○ нет]',
          disabled: isMe,
          label: 'доступ к боту',
          onActivate: () =>
            upsertUser(
              { id: u.id, allowed: !u.allowed, admin: u.allowed ? false : u.admin, exec: u.allowed ? false : u.exec },
              !u.allowed ? `${u.username || u.id}: доступ разрешён` : `${u.username || u.id}: доступ отключён`
            ),
        },
        {
          id: `u-adm-${u.id}`,
          type: 'button',
          x: colAdmX,
          y: ry,
          text: u.admin ? '[● админ]' : '[○ юзер]',
          disabled: isMe || !u.allowed,
          label: 'права администратора',
          onActivate: () =>
            upsertUser(
              { id: u.id, allowed: true, admin: !u.admin, exec: u.exec },
              !u.admin ? `${u.username || u.id}: выданы права админа` : `${u.username || u.id}: сняты права админа`
            ),
        },
        {
          id: `u-exec-${u.id}`,
          type: 'button',
          x: colExecX,
          y: ry,
          text: u.exec ? '[● exec]' : '[○ нет]',
          disabled: !u.allowed,
          label: 'право исполнения на сервере',
          onActivate: () =>
            upsertUser(
              { id: u.id, allowed: true, admin: u.admin, exec: !u.exec },
              !u.exec ? `${u.username || u.id}: выдано право exec на сервере` : `${u.username || u.id}: право exec отключено`
            ),
        },
        {
          id: `u-codex-${u.id}`,
          type: 'button',
          x: colCodexX,
          y: ry,
          text: u.codex !== false ? '[● codex]' : '[○ нет]',
          disabled: !u.allowed,
          label: 'доступ к движку codex',
          onActivate: () => {
            const next = u.codex === false;
            return upsertUser(
              { id: u.id, codex: next },
              next ? `${u.username || u.id}: доступ к codex включён` : `${u.username || u.id}: доступ к codex отключён`
            );
          },
        },
        {
          id: `u-agy-${u.id}`,
          type: 'button',
          x: colAgyX,
          y: ry,
          text: u.agy ? '[● antigravity]' : '[○ нет]',
          disabled: !u.allowed,
          label: 'доступ к движку antigravity',
          onActivate: () =>
            upsertUser(
              { id: u.id, agy: !u.agy },
              !u.agy ? `${u.username || u.id}: доступ к antigravity включён` : `${u.username || u.id}: доступ к antigravity отключён`
            ),
        },
        {
          id: `u-msg-${u.id}`,
          type: 'text',
          x: colMsgX,
          y: ry,
          width: colMsgW,
          text: `${u.usage?.sessionsCount || 0}/${u.usage?.messagesCount || 0}`,
          color: PALETTE.muted,
        },
        {
          id: `u-tok-${u.id}`,
          type: 'text',
          x: colTokX,
          y: ry,
          width: colTokW,
          text: formatTokens(u.usage?.totalTokens || 0),
          color: (u.usage?.totalTokens || 0) > 0 ? PALETTE.green : PALETTE.dim,
        },
        {
          id: `u-act-${u.id}`,
          type: 'text',
          x: colActX,
          y: ry,
          width: colActW,
          text: formatDateTime(u.usage?.lastActiveAt || 0),
          color: u.usage?.lastActiveAt ? PALETTE.foreground : PALETTE.dim,
        },
        {
          id: `u-del-${u.id}`,
          type: 'button',
          x: colDelX,
          y: ry,
          text: '[×]',
          disabled: isMe,
          intent: 'danger',
          label: 'удалить пользователя',
          onActivate: () => {
            state.modal = { kind: 'confirm-remove', user: u };
            draw();
          },
        }
      );
      if (idx < visibleUsers.length - 1) {
        rowItems.push({ id: `u-sep-${u.id}`, type: 'line', x: 1, y: ry + 1, width: innerW - 3, char: '·', color: '#2b1d3d' });
      }
    });
  }

  // Integrate scrollbar into right border of box-users (x=1, width=cols-1 -> rail on col cols-1)
  items.push({
    id: 'scroll-users',
    type: 'scroll',
    x: 1,
    y: tableTop + 3,
    width: cols - 1,
    height: Math.max(3, tableH - 4),
    label: 'список пользователей',
    contentRows: Math.max(2, visibleUsers.length * 2),
    items: rowItems,
  });

  // Footer status line
  const statusY = rows - 1;
  const footLeft = state.notice
    ? `✦ ${state.notice}`
    : 'клик по имени — детали юзаджа · [● админ] и [● exec] переключаются сразу и синхронизируются с openclaw & relay';
  items.push({
    id: 'st-foot',
    type: 'text',
    x: 1,
    y: statusY,
    width: cols - 2,
    text: footLeft,
    color: state.notice ? PALETTE.amber : PALETTE.muted,
    marquee: true,
  });

  const overlay = buildModalOverlay();
  if (overlay) items.push(overlay);
  return items;
}

function draw() {
  const items = state.authChecking
    ? buildCheckingItems()
    : state.authed
      ? buildMainItems()
      : buildLoginItems();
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
  try {
    const chk = await api('/admin/api/check');
    state.authed = true;
    state.authChecking = false;
    state.me = { owner: chk.owner, username: chk.username || '' };
    state.loginError = '';
    draw();
    await loadUsers();
  } catch (err) {
    state.authed = false;
    state.authChecking = false;
    state.loading = false;
    if (err.status === 403) {
      state.loginError = 'У этой учётной записи нет прав администратора';
    }
    draw();
    setTimeout(() => frame.focus('lg-target'), 0);
  }
}

init();
