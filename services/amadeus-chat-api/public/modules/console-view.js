import { THEMES, THEME_PREF_KEY } from './constants.js';
import { numberDevices } from './workspace.js';

const picker = document.querySelector('#picker');
const list = document.querySelector('#devices');
const refresh = document.querySelector('#refresh');
const status = document.querySelector('#status');
const disconnect = document.querySelector('#disconnect');
const container = document.querySelector('#terminal');
let current = null;
let terminal;
let resizeObserver;
let deviceRequest = 0;
const palette = (THEMES.find(t => t.id === localStorage.getItem(THEME_PREF_KEY)) || THEMES[0]).palette;
for (const key of ['background', 'foreground', 'positive', 'muted']) {
  document.documentElement.style.setProperty('--' + key, palette[key]);
}

async function request(action, body) {
  const response = await fetch('/app/api/console/' + action, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'ошибка подключения');
  return result;
}

function release() {
  const session = current;
  current = null;
  if (session?.id) {
    fetch('/app/api/console/close', { method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: session.id }) }).catch(() => {});
  }
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (terminal) terminal.options.disableStdin = true;
  disconnect.hidden = true;
  picker.hidden = false;
}

function failure(session, message) {
  if (current !== session) return;
  release();
  status.textContent = message;
}

function enqueue(session, action, payload) {
  session.writes = session.writes.then(async () => {
    if (current === session) await request(action, { id: session.id, ...payload });
  }).catch(err => failure(session, err.message));
}

function attach(session) {
  terminal = new window.Terminal({ cursorBlink: true, scrollback: 2500, fontSize: 14,
    fontFamily: '"PT Mono", monospace', theme: { background: palette.background, foreground: palette.foreground, cursor: palette.positive },
    linkHandler: { activate() {} },
  });
  const fit = new window.FitAddon.FitAddon();
  terminal.loadAddon(fit);
  container.hidden = false;
  terminal.open(container);
  terminal.onResize(({ cols, rows }) => enqueue(session, 'resize', { cols: Math.min(500, cols), rows: Math.min(300, rows) }));
  function send(bytes) {
    for (let i = 0; i < bytes.length; i += 16384) {
      const data = btoa(String.fromCharCode(...bytes.subarray(i, i + 16384)));
      enqueue(session, 'write', { data });
    }
  }
  terminal.onData(text => send(new TextEncoder().encode(text)));
  terminal.onBinary(text => send(Uint8Array.from(text, c => c.charCodeAt(0))));
  fit.fit();
  enqueue(session, 'resize', { cols: Math.min(500, terminal.cols), rows: Math.min(300, terminal.rows) });
  resizeObserver = new ResizeObserver(() => { if (current === session) fit.fit(); });
  resizeObserver.observe(container);
  terminal.focus();
}

async function connect(device, target, label) {
  if (current) return;
  const session = { writes: Promise.resolve(), id: '', status: 'pending' };
  current = session;
  deviceRequest++;
  picker.hidden = true;
  disconnect.hidden = false;
  terminal?.dispose();
  terminal = null;
  container.hidden = true;
  status.textContent = 'подтверди открытие консоли на выбранном пк';
  try {
    const result = await request('open', { device, target });
    session.id = result.id;
    if (current !== session) { await request('close', { id: result.id }); return; }
    while (current === session) {
      const reply = await request('read', { id: session.id, status: session.status });
      if (current !== session) return;
      if (!terminal && (reply.status === 'ready' || reply.data)) {
        status.textContent = label;
        attach(session);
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
  } catch (err) { failure(session, err.message); }
}

async function loadDevices() {
  const epoch = ++deviceRequest;
  list.replaceChildren();
  status.textContent = 'загрузка…';
  try {
    const [result, response] = await Promise.all([request('devices', {}), fetch('/app/api/me', { credentials: 'same-origin' })]);
    if (!response.ok) throw new Error('не удалось загрузить устройства');
    const me = await response.json();
    if (epoch !== deviceRequest) return;
    const devices = numberDevices(result.devices, me.pairedDevices || []);
    for (const d of devices) {
      const pc = 'пк' + d.number;
      const folder = d.folderName;
      for (const target of folder ? ['project', 'home'] : ['home']) {
        const label = pc + ' · ' + (target === 'project' ? folder : 'домашняя папка');
        const btn = document.createElement('button');
        btn.textContent = '(' + label + ')';
        btn.onclick = () => connect(d.deviceId, target, label);
        list.append(btn);
      }
    }
    status.textContent = devices.length ? '' : 'нет подключённых пк';
  } catch (err) { if (epoch === deviceRequest) status.textContent = err.message; }
}
const local = document.querySelector('#local');
const app = window.parent.go?.main?.App;
if (app?.EnableConsole) {
  app.GetFolderStatus().then(state => { local.hidden = !!state.deviceId; }).catch(() => {});
  local.onclick = async () => {
    try {
      await app.EnableConsole();
      status.textContent = 'подтверди привязку пк, затем обнови список';
    } catch { status.textContent = 'не удалось подключить пк'; }
  };
}
refresh.onclick = loadDevices;
disconnect.onclick = () => { release(); status.textContent = 'соединение закрыто'; };
window.addEventListener('pagehide', release);
loadDevices();
