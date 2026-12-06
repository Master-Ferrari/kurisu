import { THEMES, THEME_PREF_KEY } from './constants.js';
import { numberDevices } from './workspace.js';

const picker = document.querySelector('#picker');
const list = document.querySelector('#devices');
const notice = document.querySelector('#notice');
const refresh = document.querySelector('#refresh');
const local = document.querySelector('#local');
const sessionBar = document.querySelector('#session-bar');
const status = document.querySelector('#status');
const disconnect = document.querySelector('#disconnect');
const container = document.querySelector('#terminal');

let current = null;
let terminal;
let resizeObserver;
let deviceRequest = 0;

const theme = THEMES.find(t => t.id === localStorage.getItem(THEME_PREF_KEY)) || THEMES[0];
const palette = theme.palette;
document.documentElement.style.colorScheme = theme.scheme || 'dark';
for (const key of ['background', 'foreground', 'line', 'positive', 'muted', 'dim', 'green', 'cardBg', 'activeBg']) {
  if (palette[key]) document.documentElement.style.setProperty('--' + key, palette[key]);
}

function setNotice(message) {
  notice.textContent = message || '';
  notice.hidden = !message;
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
  sessionBar.hidden = true;
  container.hidden = true;
  picker.hidden = false;
}

function failure(session, message) {
  if (current !== session) return;
  release();
  setNotice(message);
}

function enqueue(session, action, payload) {
  session.writes = session.writes.then(async () => {
    if (current === session) await request(action, { id: session.id, ...payload });
  }).catch(err => failure(session, err.message));
}

function attach(session) {
  terminal = new window.Terminal({
    cursorBlink: true,
    scrollback: 2500,
    fontSize: 14,
    fontFamily: '"PT Mono", monospace',
    theme: { background: palette.background, foreground: palette.foreground, cursor: palette.positive },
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
  setNotice('');
  picker.hidden = true;
  sessionBar.hidden = false;
  terminal?.dispose();
  terminal = null;
  container.hidden = true;
  status.textContent = label + ' · подключение…';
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

function buildDevices(onlineDevices, pairedDevices) {
  const onlineByBinding = new Map();
  for (const d of onlineDevices || []) {
    if (d?.bindingId) onlineByBinding.set(d.bindingId, d);
  }
  const merged = [];
  const seen = new Set();
  for (const p of pairedDevices || []) {
    if (!p?.id || seen.has(p.id)) continue;
    seen.add(p.id);
    const on = onlineByBinding.get(p.id);
    merged.push({
      bindingId: p.id,
      deviceId: on?.deviceId || '',
      label: (on?.label && on.label !== 'ПК' ? on.label : p.label) || 'пк',
      folderName: on?.folderName || '',
      online: Boolean(on),
    });
  }
  for (const on of onlineDevices || []) {
    if (!on?.bindingId || seen.has(on.bindingId)) continue;
    seen.add(on.bindingId);
    merged.push({
      bindingId: on.bindingId,
      deviceId: on.deviceId || '',
      label: on.label || 'пк',
      folderName: on.folderName || '',
      online: true,
    });
  }
  return numberDevices(merged, pairedDevices || []);
}

function renderCard(device, localDeviceId) {
  const card = document.createElement('article');
  card.className = 'pc-card' + (device.online ? '' : ' offline');

  const head = document.createElement('div');
  head.className = 'pc-head';

  const idWrap = document.createElement('div');
  idWrap.className = 'pc-id';
  const pcTag = 'пк' + device.number;

  const numEl = document.createElement('span');
  numEl.className = 'pc-num';
  numEl.textContent = pcTag;
  idWrap.append(numEl);

  if (device.label && device.label.toLowerCase() !== pcTag) {
    const nameEl = document.createElement('span');
    nameEl.className = 'pc-name';
    nameEl.textContent = '· ' + device.label;
    idWrap.append(nameEl);
  }

  if (localDeviceId && device.deviceId && device.deviceId === localDeviceId) {
    const localTag = document.createElement('span');
    localTag.className = 'pc-local';
    localTag.textContent = '· этот пк';
    idWrap.append(localTag);
  }

  const stEl = document.createElement('span');
  stEl.className = 'pc-status ' + (device.online ? 'online' : 'offline');
  stEl.textContent = device.online ? '● онлайн' : '○ офлайн';

  head.append(idWrap, stEl);
  card.append(head);

  if (!device.online) {
    const offNote = document.createElement('div');
    offNote.className = 'pc-offline-note';
    offNote.textContent = 'пк не в сети';
    card.append(offNote);
    return card;
  }

  const envs = document.createElement('div');
  envs.className = 'pc-envs';

  const projKind = document.createElement('span');
  projKind.className = 'env-kind';
  projKind.textContent = 'среда';
  envs.append(projKind);

  if (device.folderName) {
    const projBtn = document.createElement('button');
    projBtn.className = 'btn-primary env-btn';
    projBtn.textContent = '(' + device.folderName + ')';
    projBtn.onclick = () => connect(device.deviceId, 'project', pcTag + ' · ' + device.folderName);
    envs.append(projBtn);
  } else {
    const noneEl = document.createElement('span');
    noneEl.className = 'env-none';
    noneEl.textContent = 'папка не выбрана';
    envs.append(noneEl);
  }

  const homeKind = document.createElement('span');
  homeKind.className = 'env-kind';
  homeKind.textContent = 'директория';
  envs.append(homeKind);

  const homeBtn = document.createElement('button');
  homeBtn.className = 'btn-primary env-btn';
  homeBtn.textContent = '(домашняя директория)';
  homeBtn.onclick = () => connect(device.deviceId, 'home', pcTag + ' · домашняя директория');
  envs.append(homeBtn);

  card.append(envs);
  return card;
}

const app = window.parent.go?.main?.App;
if (app?.EnableConsole) {
  local.onclick = async () => {
    try {
      await app.EnableConsole();
      setNotice('подтверди привязку пк, затем обнови список');
    } catch {
      setNotice('не удалось подключить пк');
    }
  };
}

async function loadDevices() {
  const epoch = ++deviceRequest;
  list.replaceChildren();
  setNotice('загрузка…');
  try {
    const localStatePromise = app?.GetFolderStatus ? app.GetFolderStatus().catch(() => null) : Promise.resolve(null);
    const [meResponse, result, localState] = await Promise.all([
      fetch('/app/api/me', { credentials: 'same-origin' }),
      request('devices', {}),
      localStatePromise,
    ]);
    if (!meResponse.ok) throw new Error('не удалось загрузить устройства');
    const me = await meResponse.json();
    if (epoch !== deviceRequest) return;
    if (app?.EnableConsole) {
      local.hidden = Boolean(localState?.deviceId);
    }
    const devices = buildDevices(result.devices, me.pairedDevices);
    if (!devices.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'нет привязанных пк';
      list.append(empty);
    } else {
      for (const d of devices) {
        list.append(renderCard(d, localState?.deviceId || ''));
      }
    }
    setNotice('');
  } catch (err) {
    if (epoch !== deviceRequest) return;
    setNotice(err.message);
  }
}

refresh.onclick = loadDevices;
disconnect.onclick = () => { release(); setNotice('соединение закрыто'); };
window.addEventListener('pagehide', release);
loadDevices();
