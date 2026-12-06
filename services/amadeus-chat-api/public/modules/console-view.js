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

function release({ notify = false, error = '' } = {}) {
  const session = current;
  current = null;
  if (session?.id) {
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

function sendBytes(session, bytes) {
  for (let i = 0; i < bytes.length; i += 16384) {
    const data = btoa(String.fromCharCode(...bytes.subarray(i, i + 16384)));
    enqueue(session, 'write', { data });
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
  terminal.onResize(({ cols, rows }) => enqueue(session, 'resize', { cols: Math.min(500, cols), rows: Math.min(300, rows) }));
  terminal.onData(text => sendBytes(session, new TextEncoder().encode(text)));
  terminal.onBinary(text => sendBytes(session, Uint8Array.from(text, c => c.charCodeAt(0))));
  fitAddon.fit();
  enqueue(session, 'resize', { cols: Math.min(500, terminal.cols), rows: Math.min(300, terminal.rows) });
  resizeObserver = new ResizeObserver(() => { if (current === session) fitAddon?.fit(); });
  resizeObserver.observe(container);
  terminal.focus();
}

async function connect(device, target) {
  if (current) release({ notify: false });
  const session = { writes: Promise.resolve(), id: '', status: 'pending' };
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
    connect(msg.device, msg.target);
  } else if (msg.type === 'amadeus-console-disconnect') {
    release({ notify: false });
  } else if (msg.type === 'amadeus-console-input') {
    if (current && current.status === 'ready' && typeof msg.text === 'string' && msg.text.length) {
      sendBytes(current, new TextEncoder().encode(msg.text));
    }
  }
});

window.addEventListener('pagehide', () => release({ notify: false }));
postToParent({ type: 'amadeus-console-ready' });
