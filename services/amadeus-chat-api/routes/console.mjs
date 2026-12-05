import { randomBytes } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { readJsonBody, sendJson } from './helpers.mjs';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const endReasons = {
  denied: 'доступ к консоли отклонён',
  unsupported: 'запущенный клиент на выбранном пк не поддерживает эту версию консоли',
  unavailable: 'не удалось запустить терминал',
  busy: 'консоль на выбранном пк уже открыта',
  disconnected: 'не удалось открыть канал консоли. проверь подключение пк',
};

export function createConsoleSessions({ mountsRoot = '/run/amadeus-workspaces', listDevices }) {
  const sessions = new Map();
  function touch(s) {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => close(s), 45000);
    s.timer.unref();
  }
  function close(s) {
    sessions.delete(s.id);
    clearTimeout(s.timer);
    s.socket.destroy();
    s.closed = true;
    s.wake?.();
  }
  async function open(owner, body) {
    const device = body.device;
    if (typeof device !== 'string' || !uuid.test(device) || !['project','home'].includes(body.target)) fail(400, 'неверная среда');
    const devices = await listDevices(owner);
    const selected = devices.find(d => d.id === device && d.binding);
    if (!selected) fail(404, 'пк не подключён');
    if (body.target === 'project' && !selected.shares?.length) fail(400, 'папка не подключена');
    for (const prior of sessions.values()) if (prior.device === device && prior.closed) close(prior);
    if ([...sessions.values()].some(s => s.device === device && !s.closed)) fail(409, 'консоль уже открыта');
    if (typeof body.permit !== 'string' || !/^[a-f0-9]{64}$/.test(body.permit)) fail(403, 'требуется вход владельца через telegram');
    const socket = net.createConnection(path.join(mountsRoot, device, 'console.sock'));
    const s = { owner, device, socket, id: randomBytes(32).toString('hex'), chunks: [], size: 0, status: 'pending', greeting: Buffer.alloc(0) };
    sessions.set(s.id, s);
    touch(s);
    socket.once('connect', () => socket.write((body.target === 'home' ? 'h' : 'p') + body.permit));
    socket.on('data', chunk => {
      if (s.status === 'pending') {
        const buf = Buffer.concat([s.greeting, chunk]);
        const end = buf.indexOf(10);
        if (end < 0 && buf.length < 32) { s.greeting = buf; return; }
        const status = end < 0 ? '' : buf.toString('ascii', 0, end);
        if (status !== 'ready') {
          s.error = Object.hasOwn(endReasons, status) ? endReasons[status] : 'ошибка подключения консоли';
          socket.destroy();
          return;
        }
        s.status = 'ready';
        chunk = buf.subarray(end + 1);
      }
      if (chunk.length) { s.chunks.push(chunk); s.size += chunk.length; }
      if (s.size >= 65536) socket.pause();
      s.wake?.();
    });
    socket.on('error', () => { s.error ||= 'терминал на выбранном пк недоступен'; });
    socket.on('close', () => { s.closed = true; s.wake?.(); });
    return { id: s.id };
  }
  async function handle(req, res, owner, action) {
    if (req.method !== 'POST' || req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail(400, 'требуется json');
    const body = await readJsonBody(req, 100000);
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'требуется объект json');
    if (action === 'devices') {
      const devices = (await listDevices(owner)).filter(d => d.binding).map(d => ({
        deviceId: d.id, bindingId: d.binding, label: d.label, folderName: d.shares?.[0]?.name || ''
      }));
      return sendJson(res, 200, { devices });
    }
    if (action === 'open') return sendJson(res, 200, await open(owner, body));
    const s = sessions.get(body.id);
    if (!s || s.owner !== owner) fail(404, 'сессия консоли закрыта');
    touch(s);
    if (action === 'close') {
      close(s);
    } else if (action === 'read') {
      if (s.reading) fail(409, 'чтение уже выполняется');
      s.reading = true;
      try {
        if (!s.size && !s.closed && body.status === s.status) {
          await new Promise(resolve => {
            const timer = setTimeout(done, 5000);
            function done() {
              clearTimeout(timer);
              res.off('close', done);
              s.wake = null;
              resolve();
            }
            s.wake = done;
            res.once('close', done);
          });
        }
        if (res.destroyed) return;
        const data = Buffer.concat(s.chunks, s.size).toString('base64');
        s.chunks = [];
        s.size = 0;
        if (s.closed) close(s);
        else s.socket.resume();
        return sendJson(res, 200, { status: s.closed ? 'closed' : s.status, data, error: s.error });
      } finally { s.reading = false; }
    } else if (action === 'write' || action === 'resize') {
      if (s.closed || s.status !== 'ready') fail(409, 'консоль не подключена');
      let data;
      if (action === 'write') {
        if (typeof body.data !== 'string') fail(400, 'некорректный ввод');
        data = Buffer.from(body.data, 'base64');
        if (!data.length || data.length > 65536) fail(400, 'некорректный размер ввода');
      } else {
        if (!Number.isInteger(body.cols) || body.cols < 2 || body.cols > 500 ||
            !Number.isInteger(body.rows) || body.rows < 1 || body.rows > 300) fail(400, 'некорректный размер терминала');
        data = Buffer.alloc(8);
        data.writeUInt32BE(body.cols);
        data.writeUInt32BE(body.rows, 4);
      }
      if (s.socket.writableLength > 262144) fail(429, 'терминал занят');
      const header = Buffer.alloc(5);
      header[0] = action === 'resize' ? 82 : 73;
      header.writeUInt32BE(data.length, 1);
      await new Promise((resolve, reject) => s.socket.write(Buffer.concat([header, data]), err => err ? reject(err) : resolve()));
    } else fail(404, 'неизвестное действие');
    sendJson(res, 200, { ok: true });
  }
  return { handle, shutdown() { for (const s of sessions.values()) close(s); } };
}
