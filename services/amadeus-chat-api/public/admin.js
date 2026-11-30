import { FrameMono, textWidth, fitText, wrapWords } from '/app/framemono/index.js';

const CELL_W = 8;
const CELL_H = 14;
const FONT_SIZE = 12;

const PALETTE = {
  background: '#130e20',
  foreground: '#eee2ee',
  line: '#452e5c',
  positive: '#ffb4d1',
  negative: '#ff6b98',
  muted: '#9b83ad',
  dim: '#6e5882',
  green: '#8ee0a8',
  amber: '#ffd18c',
  titleBg: '#100b1b',
  activeBg: '#24183b',
  codeBg: '#1b132e',
};

const state = {
  cols: 120,
  rows: 42,
  loading: true,
  authed: false,
  me: null,
  users: [],
  summary: { totalAllowed: 0, totalAdmins: 0, totalExec: 0, totalTokens: 0, totalMessages: 0, totalSessions: 0 },
  sortBy: 'active', // 'active' | 'tokens' | 'rights'
  filterBy: 'all',  // 'all' | 'allowed' | 'admin' | 'exec'
  loginMode: 'tg',  // 'tg' | 'invite'
  loginTarget: '',
  loginCode: '',
  loginCodeSent: false,
  loginInvite: '',
  loginBusy: false,
  loginError: '',
  notice: '',
  noticeTimer: null,
  modal: null,
};

function computeGridSize() {
  return {
    cols: Math.max(76, Math.floor(window.innerWidth / CELL_W)),
    rows: Math.max(24, Math.floor(window.innerHeight / CELL_H)),
  };
}

const initialSize = computeGridSize();
state.cols = initialSize.cols;
state.rows = initialSize.rows;

const frame = new FrameMono({
  columns: state.cols,
  rows: state.rows,
  cellWidth: CELL_W,
  cellHeight: CELL_H,
  fontSize: FONT_SIZE,
  palette: {
    background: PALETTE.background,
    foreground: PALETTE.foreground,
    line: PALETTE.line,
    positive: PALETTE.positive,
    negative: PALETTE.negative,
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
      if (err.status === 403) state.loginError = 'У этой учётной записи нет прав администратора';
    } else {
      showNotice('Ошибка загрузки: ' + err.message);
    }
  } finally {
    state.loading = false;
    draw();
  }
}

async function requestTgCode() {
  const target = state.loginTarget.trim();
  if (!target) {
    state.loginError = 'Введи Telegram ID или @username';
    draw();
    return;
  }
  state.loginBusy = true;
  state.loginError = '';
  draw();
  try {
    await api('/admin/auth/request-code', { method: 'POST', body: JSON.stringify({ target }) });
    state.loginCodeSent = true;
    showNotice('6-значный код отправлен в Telegram от @KurisuMakise17Bot');
    setTimeout(() => frame.focus('lg-code'), 0);
  } catch (err) {
    state.loginError = err.message;
  } finally {
    state.loginBusy = false;
    draw();
  }
}

async function verifyTgCode() {
  const target = state.loginTarget.trim();
  const code = state.loginCode.trim();
  if (!target || !code) {
    state.loginError = 'Введи ID/ник и код из Telegram';
    draw();
    return;
  }
  state.loginBusy = true;
  state.loginError = '';
  draw();
  try {
    await api('/admin/auth/verify-code', { method: 'POST', body: JSON.stringify({ target, code }) });
    state.loginCode = '';
    state.loginCodeSent = false;
    await loadUsers();
  } catch (err) {
    state.loginError = err.message;
  } finally {
    state.loginBusy = false;
    draw();
  }
}

async function loginByInvite() {
  const invite = state.loginInvite.trim();
  if (!invite) {
    state.loginError = 'Вставь инвайт Amadeus';
    draw();
    return;
  }
  state.loginBusy = true;
  state.loginError = '';
  draw();
  try {
    await api('/admin/auth/login-invite', { method: 'POST', body: JSON.stringify({ invite }) });
    state.loginInvite = '';
    await loadUsers();
  } catch (err) {
    state.loginError = err.message;
  } finally {
    state.loginBusy = false;
    draw();
  }
}

async function logout() {
  await api('/admin/auth/logout', { method: 'POST' }).catch(() => {});
  state.authed = false;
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
    showNotice(okMsg || 'Права обновлены и синхронизированы');
  } catch (err) {
    showNotice('Ошибка: ' + err.message, 5000);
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
    showNotice(`Пользователь ${id} удалён из списка дозволенных`);
  } catch (err) {
    showNotice('Ошибка удаления: ' + err.message, 5000);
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
    text: '[X]',
    color: PALETTE.muted,
    intent: 'danger',
    bg: '#19122b',
    label: 'закрыть',
    onActivate: () => {
      state.modal = null;
      draw();
    },
  };
}

function buildLoginItems() {
  const cols = state.cols;
  const rows = state.rows;
  const items = [
    { id: 'tb-bg', type: 'text', x: 0, y: 0, width: cols, text: ' '.repeat(cols), bg: PALETTE.titleBg },
    { id: 'tb-title', type: 'text', x: 2, y: 0, width: 32, text: 'KURISU ADMIN · вход', color: PALETTE.positive, bg: PALETTE.titleBg },
  ];

  const w = Math.min(cols - 4, 62);
  const h = state.loginMode === 'tg' ? (state.loginCodeSent ? 16 : 13) : 13;
  const x = Math.floor((cols - w) / 2);
  const y = Math.max(2, Math.floor((rows - h) / 2));

  items.push(
    { id: 'lg-box', type: 'box', x, y, width: w, height: h, title: 'авторизация администратора', color: PALETTE.positive, dividers: [3], bg: '#171126' },
    {
      id: 'lg-tab-tg',
      type: 'button',
      x: x + 3,
      y: y + 2,
      text: state.loginMode === 'tg' ? '[● код в Telegram]' : '[код в Telegram]',
      color: state.loginMode === 'tg' ? PALETTE.positive : PALETTE.muted,
      onActivate: () => { state.loginMode = 'tg'; state.loginError = ''; draw(); },
    },
    {
      id: 'lg-tab-inv',
      type: 'button',
      x: x + 23,
      y: y + 2,
      text: state.loginMode === 'invite' ? '[● инвайт Amadeus]' : '[инвайт Amadeus]',
      color: state.loginMode === 'invite' ? PALETTE.positive : PALETTE.muted,
      onActivate: () => { state.loginMode = 'invite'; state.loginError = ''; draw(); },
    }
  );

  if (state.loginMode === 'tg') {
    items.push(
      { id: 'lg-lbl1', type: 'text', x: x + 3, y: y + 5, width: w - 6, text: 'Telegram ID или @username администратора:', color: PALETTE.muted },
      {
        id: 'lg-target',
        type: 'input',
        x: x + 3,
        y: y + 6,
        width: w - 6,
        value: state.loginTarget,
        placeholder: '@amamanka или 364441410',
        label: 'telegram id или username',
        onInput: (v) => { state.loginTarget = v; },
        onSubmit: () => requestTgCode(),
      },
      {
        id: 'lg-send',
        type: 'button',
        x: x + 3,
        y: y + 8,
        text: state.loginBusy ? '[отправка…]' : state.loginCodeSent ? '[отправить код снова]' : '[отправить код в ТГ]',
        disabled: state.loginBusy,
        color: PALETTE.positive,
        onActivate: () => requestTgCode(),
      }
    );
    if (state.loginCodeSent) {
      items.push(
        { id: 'lg-lbl2', type: 'text', x: x + 3, y: y + 10, width: w - 6, text: '6-значный код из бота @KurisuMakise17Bot:', color: PALETTE.green },
        {
          id: 'lg-code',
          type: 'input',
          x: x + 3,
          y: y + 11,
          width: 18,
          value: state.loginCode,
          placeholder: '123456',
          label: 'код входа',
          maxLength: 10,
          onInput: (v) => { state.loginCode = v; },
          onSubmit: () => verifyTgCode(),
        },
        {
          id: 'lg-ok',
          type: 'button',
          x: x + 23,
          y: y + 11,
          text: state.loginBusy ? '[проверка…]' : '[войти]',
          disabled: state.loginBusy,
          color: PALETTE.green,
          onActivate: () => verifyTgCode(),
        }
      );
    }
  } else {
    items.push(
      { id: 'lgi-lbl', type: 'text', x: x + 3, y: y + 5, width: w - 6, text: 'Персональный инвайт администратора:', color: PALETTE.muted },
      {
        id: 'lg-inv',
        type: 'input',
        inputType: 'password',
        x: x + 3,
        y: y + 6,
        width: w - 6,
        value: state.loginInvite,
        placeholder: '364441410.0.xxxx...',
        label: 'инвайт amadeus',
        onInput: (v) => { state.loginInvite = v; },
        onSubmit: () => loginByInvite(),
      },
      {
        id: 'lgi-ok',
        type: 'button',
        x: x + 3,
        y: y + 8,
        text: state.loginBusy ? '[вход…]' : '[войти]',
        disabled: state.loginBusy,
        color: PALETTE.green,
        onActivate: () => loginByInvite(),
      }
    );
  }

  if (state.loginError) {
    items.push({
      id: 'lg-err',
      type: 'text',
      x: x + 3,
      y: y + h - 2,
      width: w - 6,
      text: '✗ ' + state.loginError,
      color: PALETTE.negative,
      marquee: true,
    });
  } else if (state.notice) {
    items.push({
      id: 'lg-not',
      type: 'text',
      x: x + 3,
      y: y + h - 2,
      width: w - 6,
      text: '✦ ' + state.notice,
      color: PALETTE.amber,
      marquee: true,
    });
  }
  return items;
}

function buildModalOverlay() {
  const m = state.modal;
  if (!m) return null;

  if (m.kind === 'add-user') {
    const w = Math.min(state.cols - 4, 64);
    const h = 15;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const submit = async () => {
      const id = (m.id || '').trim();
      const note = (m.note || '').trim();
      if (!id) {
        showNotice('Введи Telegram ID или @username');
        return;
      }
      state.modal = null;
      draw();
      await upsertUser(
        { id, username: id.startsWith('@') ? id : '', note, allowed: true, admin: Boolean(m.admin), exec: Boolean(m.exec) },
        `Контакт ${id} добавлен в список дозволенных`
      );
    };
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'добавить контакт ТГ',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'au-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'добавить контакт ТГ', color: PALETTE.positive },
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
          label: 'telegram id',
          onInput: (v) => { m.id = v; },
          onSubmit: submit,
        },
        { id: 'au-l2', type: 'text', x: 3, y: 5, width: w - 6, text: 'Заметка / имя (необязательно):', color: PALETTE.muted },
        {
          id: 'au-note',
          type: 'input',
          x: 3,
          y: 6,
          width: w - 6,
          value: m.note || '',
          placeholder: 'Например: Дизайнер',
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
          color: m.admin ? PALETTE.positive : PALETTE.muted,
          onActivate: () => { m.admin = !m.admin; draw(); },
        },
        {
          id: 'au-exec',
          type: 'button',
          x: 28,
          y: 9,
          text: m.exec ? '[● exec на сервере: вкл]' : '[○ exec на сервере: выкл]',
          color: m.exec ? PALETTE.green : PALETTE.muted,
          onActivate: () => { m.exec = !m.exec; draw(); },
        },
        { id: 'au-ok', type: 'button', x: 3, y: 12, text: '[добавить]', color: PALETTE.green, onActivate: submit },
        { id: 'au-cancel', type: 'button', x: 16, y: 12, text: '[отмена]', intent: 'danger', onActivate: () => { state.modal = null; draw(); } },
      ],
    };
  }

  if (m.kind === 'confirm-remove' && m.user) {
    const u = m.user;
    const w = Math.min(state.cols - 4, 60);
    const h = 9;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'удалить пользователя',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'cr-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'удалить из дозволенных', color: PALETTE.negative },
        modalCloseBtn('cr-close', w),
        { id: 'cr-t', type: 'text', x: 3, y: 3, width: w - 6, text: `Убрать ${u.username || u.id} (${u.id}) из allowlist?`, color: PALETTE.foreground, marquee: true },
        {
          id: 'cr-ok',
          type: 'button',
          x: 3,
          y: 6,
          text: '[удалить доступ]',
          intent: 'danger',
          onActivate: async () => {
            const id = u.id;
            state.modal = null;
            draw();
            await removeUser(id);
          },
        },
        { id: 'cr-no', type: 'button', x: 22, y: 6, text: '[отмена]', onActivate: () => { state.modal = null; draw(); } },
      ],
    };
  }

  if (m.kind === 'user-detail' && m.user) {
    const u = state.users.find((x) => x.id === m.user.id) || m.user;
    const w = Math.min(state.cols - 4, 78);
    const h = Math.min(state.rows - 4, 24);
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

    const saveNote = async () => {
      await upsertUser({ id: u.id, note: m.note ?? u.note ?? '' }, 'Заметка сохранена');
    };

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'профиль пользователя',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'ud-box', type: 'box', x: 0, y: 0, width: w, height: h, title: `пользователь ${u.username || u.id}`, color: PALETTE.positive, dividers: [8] },
        modalCloseBtn('ud-close', w),
        { id: 'ud-id', type: 'text', x: 3, y: 2, width: w - 6, text: `ID: ${u.id}   Ник: ${u.username || '—'}   Агент: ${u.agentId}`, color: PALETTE.foreground },
        {
          id: 'ud-stat',
          type: 'text',
          x: 3,
          y: 3,
          width: w - 6,
          text: `Токены: ${formatTokens(usage.totalTokens)} (вх ${formatTokens(usage.inputTokens)} / исх ${formatTokens(usage.outputTokens)}) · Чатов: ${usage.sessionsCount || 0} · Сообщ.: ${usage.messagesCount || 0}`,
          color: PALETTE.green,
          marquee: true,
        },
        { id: 'ud-act', type: 'text', x: 3, y: 4, width: w - 6, text: `Последняя активность: ${formatDateTime(usage.lastActiveAt)}`, color: PALETTE.amber },
        { id: 'ud-nl', type: 'text', x: 3, y: 6, width: 9, text: 'Заметка:', color: PALETTE.muted },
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
        { id: 'ud-nsave', type: 'button', x: w - 14, y: 6, text: '[сохранить]', color: PALETTE.positive, onActivate: saveNote },
        { id: 'ud-sh', type: 'text', x: 3, y: 9, width: w - 6, text: 'ПОСЛЕДНИЕ ДИАЛОГИ И ЮЗАДЖ:', color: PALETTE.muted },
        { id: 'ud-scroll', type: 'scroll', x: 2, y: 10, width: w - 4, height: Math.max(3, h - 12), label: 'диалоги пользователя', items: sessItems },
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
    { id: 'tb-bg', type: 'text', x: 0, y: 0, width: cols, text: ' '.repeat(cols), bg: PALETTE.titleBg },
    { id: 'tb-brand', type: 'text', x: 2, y: 0, width: 34, text: 'KURISU ADMIN · панель управления', color: PALETTE.positive, bg: PALETTE.titleBg }
  );
  const meStr = state.me?.username || state.me?.owner || 'admin';
  const outTxt = '[выйти]';
  const appTxt = '[в Amadeus]';
  let rx = cols - 1;
  rx -= textWidth(outTxt);
  items.push({ id: 'tb-out', type: 'button', x: rx, y: 0, text: outTxt, intent: 'danger', bg: PALETTE.titleBg, onActivate: () => logout() });
  rx -= 1 + textWidth(appTxt);
  items.push({ id: 'tb-app', type: 'button', x: rx, y: 0, text: appTxt, color: PALETTE.muted, bg: PALETTE.titleBg, onActivate: () => { window.location.href = 'https://amadeus.master-ferrari.com/app/'; } });
  rx -= 2 + textWidth(meStr);
  items.push({ id: 'tb-me', type: 'text', x: rx, y: 0, width: textWidth(meStr), text: meStr, color: PALETTE.green, bg: PALETTE.titleBg });

  // Summary & Toolbar Box (rows 1..5)
  const sm = state.summary;
  const summaryLine = `Дозволенных: ${sm.totalAllowed}  │  Админов: ${sm.totalAdmins}  │  Exec на сервере: ${sm.totalExec}  │  Чатов: ${sm.totalSessions}  │  Токенов: ${formatTokens(sm.totalTokens)}`;
  items.push(
    { id: 'box-top', type: 'box', x: 0, y: 1, width: cols, height: 5, title: 'сводка и управление', color: PALETTE.line, dividers: [3] },
    { id: 'sum-txt', type: 'text', x: 2, y: 2, width: cols - 4, text: summaryLine, color: PALETTE.foreground, marquee: true }
  );

  // Toolbar controls on row 4
  let tx = 2;
  const addBtn = '[+ добавить контакт ТГ]';
  items.push({
    id: 'btn-add',
    type: 'button',
    x: tx,
    y: 4,
    text: addBtn,
    color: PALETTE.green,
    onActivate: () => {
      state.modal = { kind: 'add-user', id: '', note: '', admin: false, exec: false };
      draw();
      setTimeout(() => frame.focus('au-id'), 0);
    },
  });
  tx += textWidth(addBtn) + 2;

  const refBtn = '[↻ обновить]';
  items.push({
    id: 'btn-ref',
    type: 'button',
    x: tx,
    y: 4,
    text: refBtn,
    color: PALETTE.muted,
    onActivate: () => loadUsers().then(() => showNotice('Данные обновлены')),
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
        color: state.filterBy === fk ? PALETTE.positive : PALETTE.muted,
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
    color: PALETTE.amber,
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
  const colExecX = colMsgX - 10;
  const colAdmX = colExecX - 11;
  const colAllowX = colAdmX - 9;
  const colUserW = Math.max(14, colAllowX - 2);

  const hdrY = tableTop + 1;
  items.push(
    { id: 'th-user', type: 'text', x: 2, y: hdrY, width: colUserW, text: 'КОНТАКТ / TELEGRAM ID', color: PALETTE.muted },
    { id: 'th-allow', type: 'text', x: colAllowX + 1, y: hdrY, width: 8, text: 'ДОСТУП', color: PALETTE.muted },
    { id: 'th-adm', type: 'text', x: colAdmX + 1, y: hdrY, width: 10, text: 'АДМИН', color: PALETTE.muted },
    { id: 'th-exec', type: 'text', x: colExecX + 1, y: hdrY, width: 9, text: 'EXEC ВМ', color: PALETTE.muted },
    { id: 'th-msg', type: 'text', x: colMsgX + 1, y: hdrY, width: colMsgW, text: 'ЧАТ/СООБЩ', color: PALETTE.muted },
    { id: 'th-tok', type: 'text', x: colTokX + 1, y: hdrY, width: colTokW, text: 'ТОКЕНЫ', color: PALETTE.muted },
    { id: 'th-act', type: 'text', x: colActX + 1, y: hdrY, width: colActW, text: 'АКТИВНОСТЬ', color: PALETTE.muted }
  );

  const visibleUsers = getFilteredSortedUsers();
  const rowItems = [];
  if (state.loading && !visibleUsers.length) {
    rowItems.push({ id: 'u-load', type: 'text', x: 2, y: 1, width: innerW - 4, text: 'Загрузка пользователей и статистики…', color: PALETTE.muted });
  } else if (!visibleUsers.length) {
    rowItems.push({ id: 'u-empty', type: 'text', x: 2, y: 1, width: innerW - 4, text: 'Нет пользователей по выбранному фильтру', color: PALETTE.dim });
  } else {
    visibleUsers.forEach((u, idx) => {
      const ry = idx * 2;
      const isMe = state.me?.owner === u.id;
      const namePart = u.username ? `${u.username} (${u.id})` : u.id;
      const label = u.note && !namePart.includes(u.note) ? `${namePart} · ${u.note}` : namePart;

      rowItems.push(
        {
          id: `u-open-${u.id}`,
          type: 'button',
          x: 1,
          y: ry,
          width: colUserW,
          text: fitText((isMe ? '★ ' : '  ') + label, colUserW, true),
          color: u.allowed ? (u.admin ? PALETTE.positive : PALETTE.foreground) : PALETTE.dim,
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
          color: u.allowed ? PALETTE.green : PALETTE.dim,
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
          color: u.admin ? PALETTE.positive : PALETTE.muted,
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
          color: u.exec ? PALETTE.amber : PALETTE.muted,
          label: 'право исполнения на сервере',
          onActivate: () =>
            upsertUser(
              { id: u.id, allowed: true, admin: u.admin, exec: !u.exec },
              !u.exec ? `${u.username || u.id}: выдано право exec на сервере` : `${u.username || u.id}: право exec отключено`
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
          text: '[X]',
          disabled: isMe,
          intent: 'danger',
          color: PALETTE.dim,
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
    : 'Клик по имени — детали юзаджа · [● админ] и [● exec] переключаются сразу и синхронизируются с OpenClaw & Relay';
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
  const items = state.authed ? buildMainItems() : buildLoginItems();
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
}

init();
