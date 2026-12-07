import {
  THEMES,
  THEME_PREF_KEY,
  FONT_SIZE_PREF_KEY,
  FONT_FAMILY_PREF_KEY,
  MONO_FONTS,
  DEFAULT_FONT_SIZE,
} from './constants.js';

const container = document.querySelector('#terminal');
const paneId = new URLSearchParams(window.location.search).get('pane') || '';

let current = null;
let terminal = null;
let fitAddon = null;
let resizeObserver = null;
let mouseMode = 'auto'; // 'auto' | 'on' | 'off'
let lastReportedMouseActive = null;
let mouseDragButton = -1;
let lastMouseCell = '';

function resolveInitialTheme() {
  const saved = (() => { try { return localStorage.getItem(THEME_PREF_KEY); } catch { return null; } })();
  const theme = THEMES.find(t => t.id === saved) || THEMES[0];
  return { palette: { ...theme.palette }, scheme: theme.scheme || 'dark' };
}

function resolveInitialFontSize() {
  const raw = (() => { try { return Number(localStorage.getItem(FONT_SIZE_PREF_KEY)); } catch { return NaN; } })();
  return Number.isFinite(raw) && raw >= 8 && raw <= 40 ? raw : DEFAULT_FONT_SIZE;
}

function resolveInitialFontFamily() {
  const saved = (() => { try { return localStorage.getItem(FONT_FAMILY_PREF_KEY); } catch { return null; } })();
  const font = MONO_FONTS.find(f => f.id === saved) || MONO_FONTS[0];
  if (!font || font.id === 'pt-mono') return '"PT Mono", monospace';
  return `"${font.family}", "PT Mono", monospace`;
}

let activeTheme = resolveInitialTheme();
let activeFontSize = resolveInitialFontSize();
let activeFontFamily = resolveInitialFontFamily();

function buildXtermTheme(p) {
  return {
    background: p.background,
    foreground: p.foreground,
    cursor: p.positive,
    cursorAccent: p.background,
    selectionBackground: p.selectionBg || p.activeBg,
  };
}

function applyAppearance({ palette, scheme, fontSize, fontFamily } = {}) {
  if (palette) activeTheme.palette = { ...activeTheme.palette, ...palette };
  if (scheme) activeTheme.scheme = scheme;
  if (Number.isFinite(fontSize) && fontSize >= 8 && fontSize <= 40) activeFontSize = fontSize;
  if (typeof fontFamily === 'string' && fontFamily.trim()) activeFontFamily = fontFamily;

  const p = activeTheme.palette;
  document.documentElement.style.colorScheme = activeTheme.scheme || 'dark';
  for (const key of ['background', 'foreground', 'line', 'positive', 'muted', 'dim', 'selectionBg', 'activeBg']) {
    if (p[key]) document.documentElement.style.setProperty('--' + key, p[key]);
  }
  if (terminal) {
    terminal.options.theme = buildXtermTheme(p);
    terminal.options.fontSize = activeFontSize;
    terminal.options.fontFamily = activeFontFamily;
    fitAddon?.fit();
  }
}

applyAppearance();

function postToParent(payload) {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ ...payload, paneId }, window.location.origin);
  }
}

async function request(action, body) {
  const response = await fetch('/app/api/console/' + action, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'ошибка подключения'), { status: response.status });
  return result;
}

function isNativeMouseActive() {
  return Boolean(terminal?.modes?.mouseTrackingMode && terminal.modes.mouseTrackingMode !== 'none');
}

function isFallbackMouseActive() {
  if (!terminal || !current || current.status !== 'ready') return false;
  if (isNativeMouseActive()) return false;
  if (mouseMode === 'on') return true;
  if (mouseMode === 'auto' && terminal.buffer?.active?.type === 'alternate') return true;
  return false;
}

function isAnyMouseActive() {
  if (mouseMode === 'off') return false;
  return isNativeMouseActive() || isFallbackMouseActive();
}

function notifyMouseState(force = false) {
  const active = isAnyMouseActive();
  if (!force && active === lastReportedMouseActive) return;
  lastReportedMouseActive = active;
  postToParent({ type: 'amadeus-console-mouse', active });
}

function getTerminalMouseCell(event) {
  if (!terminal?.element) return null;
  const screen = terminal.element.querySelector('.xterm-screen') || terminal.element;
  const rect = screen.getBoundingClientRect();
  if (!rect.width || !rect.height || !terminal.cols || !terminal.rows) return null;
  const col = Math.max(1, Math.min(terminal.cols, Math.floor(((event.clientX - rect.left) / rect.width) * terminal.cols) + 1));
  const row = Math.max(1, Math.min(terminal.rows, Math.floor(((event.clientY - rect.top) / rect.height) * terminal.rows) + 1));
  return { col, row };
}

function mouseModifiers(event) {
  let mod = 0;
  if (event.altKey || event.metaKey) mod += 8;
  if (event.ctrlKey) mod += 16;
  return mod;
}

function emitSgrMouse(code, col, row, release = false) {
  if (!current || current.status !== 'ready') return;
  const seq = `\x1b[<${code};${col};${row}${release ? 'm' : 'M'}`;
  sendBytes(current, new TextEncoder().encode(seq));
}

function sgrButtonFromEvent(button) {
  if (button === 0) return 0;
  if (button === 1) return 1;
  if (button === 2) return 2;
  return -1;
}

function sgrButtonFromMask(buttons) {
  if (buttons & 1) return 0;
  if (buttons & 4) return 1;
  if (buttons & 2) return 2;
  return -1;
}

container.addEventListener('mousedown', (event) => {
  terminal?.focus();
  if (event.shiftKey || mouseMode === 'off') return;
  if (isNativeMouseActive()) {
    if (event.button === 1) event.preventDefault();
    return;
  }
  if (!isFallbackMouseActive()) return;
  const btn = sgrButtonFromEvent(event.button);
  if (btn < 0) return;
  const cell = getTerminalMouseCell(event);
  if (!cell) return;
  event.preventDefault();
  event.stopPropagation();
  mouseDragButton = btn;
  lastMouseCell = `${cell.col}:${cell.row}`;
  emitSgrMouse(btn + mouseModifiers(event), cell.col, cell.row, false);
}, true);

container.addEventListener('mousemove', (event) => {
  if (mouseDragButton >= 0) return;
  if (!current?.local) return;
  if (event.shiftKey || !isFallbackMouseActive() || event.buttons !== 0) return;
  const cell = getTerminalMouseCell(event);
  if (!cell) return;
  const key = `h:${cell.col}:${cell.row}`;
  if (key === lastMouseCell) return;
  lastMouseCell = key;
  emitSgrMouse(35 + mouseModifiers(event), cell.col, cell.row, false);
}, true);

window.addEventListener('mousemove', (event) => {
  if (mouseDragButton < 0) return;
  if (event.shiftKey || !isFallbackMouseActive()) {
    mouseDragButton = -1;
    return;
  }
  const btn = sgrButtonFromMask(event.buttons);
  if (btn < 0) {
    mouseDragButton = -1;
    return;
  }
  const cell = getTerminalMouseCell(event);
  if (!cell) return;
  const key = `d:${cell.col}:${cell.row}`;
  if (key === lastMouseCell) return;
  lastMouseCell = key;
  emitSgrMouse(btn + 32 + mouseModifiers(event), cell.col, cell.row, false);
}, true);

window.addEventListener('mouseup', (event) => {
  if (mouseDragButton < 0) return;
  const btn = sgrButtonFromEvent(event.button);
  const activeBtn = btn >= 0 ? btn : mouseDragButton;
  mouseDragButton = -1;
  lastMouseCell = '';
  if (event.shiftKey || !isFallbackMouseActive()) return;
  const cell = getTerminalMouseCell(event);
  if (!cell) return;
  event.preventDefault();
  event.stopPropagation();
  emitSgrMouse(activeBtn + mouseModifiers(event), cell.col, cell.row, true);
}, true);

container.addEventListener('wheel', (event) => {
  if (event.shiftKey || mouseMode === 'off') return;
  if (isNativeMouseActive()) return;
  if (!isFallbackMouseActive()) return;
  const cell = getTerminalMouseCell(event);
  if (!cell) return;
  let code = -1;
  if (Math.abs(event.deltaY) >= Math.abs(event.deltaX)) {
    if (event.deltaY < 0) code = 64;
    else if (event.deltaY > 0) code = 65;
  } else {
    if (event.deltaX < 0) code = 66;
    else if (event.deltaX > 0) code = 67;
  }
  if (code < 0) return;
  event.preventDefault();
  event.stopPropagation();
  emitSgrMouse(code + mouseModifiers(event), cell.col, cell.row, false);
}, { capture: true, passive: false });

container.addEventListener('contextmenu', (event) => {
  if (!event.shiftKey && isAnyMouseActive()) {
    event.preventDefault();
    event.stopPropagation();
  }
}, true);

container.addEventListener('auxclick', (event) => {
  if (event.button === 1 && !event.shiftKey && isAnyMouseActive()) {
    event.preventDefault();
    event.stopPropagation();
  }
}, true);

function release({ notify = false, error = '' } = {}) {
  const session = current;
  current = null;
  mouseDragButton = -1;
  lastMouseCell = '';
  lastReportedMouseActive = null;
  if (session?.local) {
    if (session.id && !session.closedLocally) {
      postToParent({ type: 'amadeus-console-local-close', sessionId: session.id });
    }
  } else if (session?.id) {
    fetch('/app/api/console/close', {
      method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: session.id }),
    }).catch(() => {});
  }
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (terminal) {
    terminal.options.disableStdin = true;
    terminal.dispose();
    terminal = null;
    fitAddon = null;
  }
  if (notify) {
    postToParent({ type: 'amadeus-console-state', status: 'closed', error });
  }
}

function failure(session, message) {
  if (current !== session) return;
  release({ notify: true, error: message });
}

function enqueue(session, action, payload) {
  session.writes = session.writes.then(async () => {
    if (current === session) await request(action, { id: session.id, ...payload });
  }).catch(err => failure(session, err.message));
}

function sendResize(session, cols, rows) {
  const c = Math.max(2, Math.min(500, cols));
  const r = Math.max(1, Math.min(300, rows));
  if (session.local) {
    if (session.status === 'ready') {
      postToParent({ type: 'amadeus-console-local-resize', sessionId: session.id, cols: c, rows: r });
    }
  } else {
    enqueue(session, 'resize', { cols: c, rows: r });
  }
}

function sendBytes(session, bytes) {
  for (let i = 0; i < bytes.length; i += 16384) {
    const data = btoa(String.fromCharCode(...bytes.subarray(i, i + 16384)));
    if (session.local) {
      if (session.status === 'ready') {
        postToParent({ type: 'amadeus-console-local-write', sessionId: session.id, data });
      } else {
        session.pendingWrites.push(data);
      }
    } else {
      enqueue(session, 'write', { data });
    }
  }
}

function attach(session) {
  terminal = new window.Terminal({
    cursorBlink: true,
    scrollback: 2500,
    fontSize: activeFontSize,
    fontFamily: activeFontFamily,
    theme: buildXtermTheme(activeTheme.palette),
    linkHandler: { activate() {} },
  });
  fitAddon = new window.FitAddon.FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open(container);
  terminal.onResize(({ cols, rows }) => sendResize(session, cols, rows));
  terminal.onData(text => sendBytes(session, new TextEncoder().encode(text)));
  terminal.onBinary(text => sendBytes(session, Uint8Array.from(text, c => c.charCodeAt(0))));
  terminal.buffer?.onBufferChange?.(() => notifyMouseState());
  fitAddon.fit();
  if (!session.local) {
    sendResize(session, terminal.cols, terminal.rows);
  }
  resizeObserver = new ResizeObserver(() => { if (current === session) fitAddon?.fit(); });
  resizeObserver.observe(container);
  terminal.focus();
  notifyMouseState(true);
}

function connectLocal(sessionId) {
  if (current) release({ notify: false });
  const session = {
    local: true,
    id: sessionId,
    status: 'pending',
    closedLocally: false,
    pendingWrites: [],
  };
  current = session;
  attach(session);
  const cols = Math.max(2, Math.min(500, terminal?.cols || 80));
  const rows = Math.max(1, Math.min(300, terminal?.rows || 24));
  postToParent({ type: 'amadeus-console-local-open', sessionId, cols, rows });
}

async function connect(device, target) {
  if (current) release({ notify: false });
  const session = { local: false, writes: Promise.resolve(), id: '', status: 'pending' };
  current = session;
  try {
    const result = await request('open', { device, target });
    session.id = result.id;
    if (current !== session) { await request('close', { id: result.id }); return; }
    while (current === session) {
      const reply = await request('read', { id: session.id, status: session.status });
      if (current !== session) return;
      if (!terminal && (reply.status === 'ready' || reply.data)) {
        attach(session);
        postToParent({ type: 'amadeus-console-state', status: 'ready' });
      }
      session.status = reply.status;
      if (reply.data && terminal) {
        const bytes = Uint8Array.from(atob(reply.data), c => c.charCodeAt(0));
        await new Promise(resolve => terminal.write(bytes, resolve));
        notifyMouseState();
      }
      if (reply.status === 'closed') {
        failure(session, reply.error || 'соединение закрыто');
        return;
      }
    }
  } catch (err) {
    failure(session, err.message);
  }
}

window.addEventListener('message', (event) => {
  if (event.origin !== window.location.origin || event.source !== window.parent) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'amadeus-console-theme') {
    applyAppearance(msg);
  } else if (msg.type === 'amadeus-console-connect') {
    if (msg.mode === 'local' && msg.sessionId) {
      connectLocal(msg.sessionId);
    } else {
      connect(msg.device, msg.target);
    }
  } else if (msg.type === 'amadeus-console-mouse-mode') {
    if (msg.mode === 'auto' || msg.mode === 'on' || msg.mode === 'off') {
      mouseMode = msg.mode;
      mouseDragButton = -1;
      lastMouseCell = '';
      notifyMouseState(true);
    }
  } else if (msg.type === 'amadeus-console-local-ready') {
    if (current && current.local && current.id === msg.sessionId) {
      current.status = 'ready';
      if (terminal) {
        sendResize(current, terminal.cols, terminal.rows);
        terminal.focus();
      }
      while (current.pendingWrites.length) {
        const data = current.pendingWrites.shift();
        postToParent({ type: 'amadeus-console-local-write', sessionId: current.id, data });
      }
      notifyMouseState(true);
    }
  } else if (msg.type === 'amadeus-console-local-data') {
    if (current && current.local && current.id === msg.sessionId && terminal && typeof msg.data === 'string' && msg.data.length) {
      const bytes = Uint8Array.from(atob(msg.data), c => c.charCodeAt(0));
      terminal.write(bytes, () => notifyMouseState());
    }
  } else if (msg.type === 'amadeus-console-local-closed') {
    if (current && current.local && current.id === msg.sessionId) {
      current.closedLocally = true;
      release({ notify: false });
    }
  } else if (msg.type === 'amadeus-console-disconnect') {
    if (current?.local) current.closedLocally = true;
    release({ notify: false });
  } else if (msg.type === 'amadeus-console-input') {
    if (current && current.status === 'ready' && typeof msg.text === 'string' && msg.text.length) {
      sendBytes(current, new TextEncoder().encode(msg.text));
    }
  }
});

window.addEventListener('pagehide', () => release({ notify: false }));
postToParent({ type: 'amadeus-console-ready' });
