import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLoginCodeStore } from './login-codes.mjs';
import { createConsoleSessions } from './routes/console.mjs';

test('only a Telegram code redeemed by its initiating client can authorize a console', () => {
  const store = createLoginCodeStore();
  const owner = '123';
  const challenge = 'a'.repeat(64);
  const legacy = store.issue(owner);
  assert.equal(store.redeem(legacy.code, challenge).owner, owner);
  assert.equal(store.redeem(legacy.code, challenge).telegramLogin, undefined);
  const tg = store.issue(owner, 0, {controllerChallenge:challenge});
  assert.equal(store.redeem(tg.code, challenge).telegramLogin, true);
  const other = store.issue(owner, 0, {controllerChallenge:challenge});
  assert.equal(store.redeem(other.code, 'b'.repeat(64)).ok, true);
  assert.equal(store.redeem(other.code, challenge).telegramLogin, undefined);
});

test('interactive console requires the owner, an available directory and approval before input', { skip: process.platform === 'win32', timeout: 15000 }, async t => {
  const device = '00000000-0000-0000-0000-000000000001';
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ama-pty-'));
  await mkdir(path.join(dir, device));
  const fake = net.createServer();
  fake.listen(path.join(dir, device, 'console.sock'));
  await once(fake, 'listening');
  const sessions = createConsoleSessions({ mountsRoot: dir, listDevices: async owner =>
    owner === 'alice' ? [{ id: device, binding: 'paired', shares: [] }] : [] });
  const api = http.createServer(async (req, res) => {
    try { await sessions.handle(req, res, req.headers.owner, req.url.slice(1)); }
    catch (err) { res.writeHead(err.status || 500).end(JSON.stringify({ error: err.message })); }
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(async () => {
    sessions.shutdown();
    fake.close();
    await new Promise(resolve => api.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  async function call(action, body, owner = 'alice') {
    const res = await fetch('http://127.0.0.1:' + api.address().port + '/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json', owner }, body: JSON.stringify(body),
    });
    return { status: res.status, ...await res.json() };
  }

  assert.equal((await call('open', { device, target: 'home' }, 'bob')).status, 404);
  assert.equal((await call('open', { device, target: 'project' })).status, 400);
  assert.equal((await call('devices', {})).devices[0].folderName, '');
  assert.equal((await call('open', { device, target: 'home' })).status, 403);
  const permit = 'a'.repeat(64);
  const peer = once(fake, 'connection');
  const { id } = await call('open', { device, target: 'home', permit });
  assert.match(id, /^[a-f0-9]{64}$/);
  const [socket] = await peer;
  assert.equal((await once(socket, 'data'))[0].toString(), 'h' + permit);
  assert.equal((await call('write', { id, data: 'eA==' })).status, 409);
  assert.equal((await call('open', { device, target: 'home' })).status, 409);
  for (const op of ['read', 'write', 'close']) assert.equal((await call(op, { id }, 'bob')).status, 404);
  const output = Buffer.from('\x1b[32mпривет\x1b[0m');
  socket.write('rea');
  socket.write(Buffer.concat([Buffer.from('dy\n'), output]));
  let r = await call('read', { id, status: 'pending' });
  assert.equal(r.status, 'ready');
  assert.deepEqual(Buffer.from(r.data, 'base64'), output);
  const resized = once(socket, 'data');
  assert.equal((await call('resize', { id, cols: 90, rows: 25 })).ok, true);
  assert.deepEqual([...(await resized)[0]], [82,0,0,0,8,0,0,0,90,0,0,0,25]);
  const input = once(socket, 'data');
  assert.equal((await call('write', { id, data: 'Aw==' })).ok, true);
  assert.deepEqual([...(await input)[0]], [73,0,0,0,1,3]);
  const closed = once(socket, 'close');
  assert.equal((await call('close', { id })).ok, true);
  await closed;
  assert.equal((await call('read', { id })).status, 404);

  const rejected = once(fake, 'connection');
  const next = await call('open', { device, target: 'home', permit });
  const [other] = await rejected;
  other.resume();
  other.end('denied\n');
  r = await call('read', { id: next.id, status: 'pending' });
  assert.equal(r.status, 'closed');
  assert.match(r.error, /отклонён/);
});
