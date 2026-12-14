import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pluginDb } from './plugin-db.mjs';
import { pluginServices } from './public/modules/plugin-services.js';

test('SQL is confined to one account and database, with atomic quotas', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'plugin-db-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (sql, params = [], id = 'notes', owner = '42') =>
    pluginDb(root, owner, { id, owner, sql, params, action: 'query' }, 65536, 98304);
  await assert.rejects(pluginDb(root, '42', { owner: '43', id: 'notes', action: 'usage' }), { status: 403 });
  await assert.rejects(run('select 1', [], '../test'), { status: 400 });
  await run('create table notes(body text)');
  const value = "привет ' 🐱";
  const write = await run('insert into notes values (?)', [value]);
  const read = await run('select * from notes');
  assert.deepEqual(read.rows, [{ body: value }]);
  assert.equal(read.usage.revision, write.usage.revision);
  await assert.rejects(run('select * from notes', [], 'other'), /no such table/);
  await assert.rejects(run('select * from notes', [], 'notes', '43'), /no such table/);
  for (const sql of ["attach ':memory:' as extra", 'pragma writable_schema=on',
    "select load_extension('x')", 'begin', 'select 1; delete from notes', "vacuum into 'out'"]) {
    await assert.rejects(run(sql), { status: 400 });
  }
  await assert.rejects(run('insert into notes values (?)', ['x'.repeat(90000)]), { status: 507 });
  assert.deepEqual((await run('select * from notes')).rows, read.rows);
  await run('delete from notes');
  await run('create table notes(body text)', [], 'other');
  const concurrent = await Promise.allSettled(['notes', 'other'].map(id =>
    run('insert into notes values (?)', ['x'.repeat(46000)], id)));
  assert.equal(concurrent.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(concurrent.find(r => r.status === 'rejected').reason.status, 507);
});

test('plugin services pin account, require managed native and warn once per threshold', async () => {
  const notices = [], cleanups = new Set();
  let owner = '42', bytes = 80, closed = false;
  const managed = Object.freeze({
    version: 1,
    async call(method, params = {}) {
      if (closed) throw new Error('соединение закрыто');
      return params;
    },
    async close() { closed = true; },
  });
  cleanups.add(() => { closed = true; });
  const { native, db } = pluginServices('notes', {
    getOwner: () => owner,
    showNotice: msg => notices.push(msg),
    api: async (url, opts) => {
      const req = JSON.parse(opts.body);
      assert.equal(req.owner, owner);
      assert.equal(req.id, 'notes');
      if (req.action === 'revision') return { revision: bytes };
      return { rows: [], usage: { bytes, limit: 100, revision: bytes } };
    },
  }, cleanups, managed);
  await db.cloud.query('select 1');
  await db.cloud.usage();
  let events = 0;
  const off = db.cloud.onChange(() => events++);
  await new Promise(resolve => setImmediate(resolve));
  bytes = 95;
  await db.cloud.query('select 1');
  assert.equal(notices.length, 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events, 1);
  off();
  await assert.rejects(native.connect('other'));
  const conn = await native.connect();
  assert.deepEqual(await conn.call('ping', { ok: true }), { ok: true });
  const unmanaged = pluginServices('notes', { getOwner: () => owner }, new Set());
  assert.equal(unmanaged.native.available, false);
  await assert.rejects(unmanaged.native.connect());
  owner = '43';
  await assert.rejects(db.cloud.usage());
  owner = '42';
  for (const fn of cleanups) fn();
  assert.equal(closed, true);
  await assert.rejects(db.local.usage());
  await assert.rejects(conn.call('ping'));
});
