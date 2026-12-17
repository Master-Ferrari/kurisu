import test from 'node:test';
import assert from 'node:assert/strict';
import { pluginServices } from './public/modules/plugin-services.js';
import { runIsolated } from './public/modules/plugin-isolated.js';

const key = 'v3:codex:42:abcd';
function fixture(overrides = {}, permOpts = {}) {
  const calls = [], prompts = [], cleanups = new Set();
  const host = {
    getOwner: () => '42',
    requestPluginAccess(id, scope, detail) {
      prompts.push({ id, scope, detail });
      return true;
    },
    async api(url, options) {
      calls.push({ url, body: options.body && JSON.parse(options.body) });
      return {};
    },
    ...overrides,
  };
  return { host, calls, prompts, cleanups, ...pluginServices('notes', host, cleanups, null, permOpts) };
}

test('plugin files use only cloud paths and return no PC roots, absolute paths or media tokens', async t => {
  const file = { name: 'a.txt', size: 3, relPath: 'one/a.txt', token: 'abc', url: '/app/api/media/abc' };
  const f = fixture({
    api(url) {
      assert.equal(url, '/app/api/storage/list?root=cloud&path=one');
      return { currentRel: 'one', dirs: [], files: [file], pcRoots: ['pc'] };
    },
    async uploadFileChunked(data, opts) {
      assert.equal(opts.targetDir, 'one');
      assert.equal(opts.recordArtifact, false);
      assert.equal(data.name, 'a.txt');
      assert.equal(await data.text(), 'abc');
      return { file: { ...file, absPath: '/private' } };
    },
  });
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, file.url);
    return new Response('abc');
  });
  const listed = await f.files.list('one');
  assert.equal(listed.pcRoots, undefined);
  assert.equal(listed.files[0].token, undefined);
  assert.equal(listed.files[0].url, undefined);
  assert.equal(new TextDecoder().decode(await f.files.read(file.relPath)), 'abc');
  assert.equal((await f.files.upload(file.relPath, 'abc')).absPath, undefined);
  assert.deepEqual(f.prompts, []);
  for (const path of ['../secret', 'a/../b', 'pc:42', '/foo', 'a\\b', '.uploading/x', 'a//b']) {
    await assert.rejects(f.files.mkdir(path), TypeError);
  }
  const setup = fixture();
  await setup.files.mkdir('one/sub');
  assert.deepEqual(setup.calls[0].body, { parentRel: 'one', name: 'sub' });
});

test('plugin dialogs filter Telegram, legacy, other owners and private metadata, and enforce manifest permissions without runtime prompts', async () => {
  const session = { key, title: 'test', engineThreadId: 'private', workspace: {} };
  const telegram = { key: 'v3:agy:42:tg', tgThreadId: 123 };
  const sent = [];
  const f = fixture({
    api(url, options) {
      if (url === '/app/api/sessions' && !options.body) return {
        sessions: [session, telegram, { key: 'legacy:42' }, { key: 'v3:agy:43:xx' }], drafts: { secret: true },
      };
      if (url.includes('/history?')) {
        assert.equal(url, '/app/api/sessions/history?key=v3%3Acodex%3A42%3Aabcd&limit=12');
        return { messages: [{ text: 'hi', tools: ['private'] }], draftText: 'private' };
      }
      sent.push(JSON.parse(options.body));
      return { session, runId: 'started' };
    },
  });
  const dialogs = await f.dialogs.list();
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].engineThreadId, undefined);
  assert.equal(dialogs[0].workspace, undefined);
  await assert.rejects(f.dialogs.history(telegram.key));
  await assert.rejects(f.dialogs.history('v3:agy:43:xx'));
  await assert.rejects(f.dialogs.history(key, 601));
  const [msg] = await f.dialogs.history(key, 12);
  assert.equal(msg.text, 'hi');
  assert.equal(msg.tools, undefined);
  await f.dialogs.create({ engine: 'codex', title: 'test', autoApprove: true, mirrorTelegram: true });
  assert.equal(sent[0].autoApprove, false);
  assert.equal(sent[0].mirrorTelegram, false);
  for (const message of ['one', 'two']) await f.dialogs.send(key, message);
  assert.deepEqual(sent[1], { sessionKey: key, message: 'one', clearDraft: false });
  assert.equal(f.prompts.length, 0);

  const readOnly = fixture({}, { enforcedPermissions: new Set(['dialogs.read']) });
  await assert.rejects(readOnly.dialogs.send(key, 'three'), /нет разрешения плагина: dialogs\.send/);
  assert.equal(readOnly.calls.length, 0);
});

test('limits respect manifest/install approval, restricted accounts, owner changes and disposal without runtime popups', async () => {
  const deniedByManifest = fixture({}, { enforcedPermissions: new Set(['files.read']) });
  await assert.rejects(deniedByManifest.limits.get(), /нет разрешения плагина: limits/);
  assert.equal(deniedByManifest.calls.length, 0);
  const deniedByApproval = fixture({}, { approvedPermissions: new Set(['files.read']) });
  await assert.rejects(deniedByApproval.limits.get(), /доступ плагина запрещён/);
  assert.equal(deniedByApproval.calls.length, 0);
  const f = fixture();
  await f.limits.get('personal');
  assert.equal(f.prompts.length, 0);
  assert.equal(f.calls[0].url, '/app/api/limits?source=personal');
  await f.limits.get('personal', { nodeId: 'nd2' });
  assert.equal(f.calls[1].url, '/app/api/limits?source=personal&nodeId=nd2');
  await assert.rejects(f.limits.get('personal', { nodeId: 'nd1&refresh=1' }), TypeError);
  await assert.rejects(f.limits.get('codex&refresh=1'));
  f.host.api = () => ({ restricted: true, personal: { storageQuotaBytes: 100 } });
  assert.equal((await f.limits.get('agy')).restricted, true);
  f.host.api = () => { f.host.getOwner = () => '43'; return {}; };
  await assert.rejects(f.limits.get());
  f.host.getOwner = () => '42';
  for (const fn of f.cleanups) fn();
  await assert.rejects(f.limits.get());
});

test('isolated worker can only invoke allowlisted account methods', async t => {
  const f = fixture();
  let worker, reply;
  class FakeWorker {
    constructor() { worker = this; }
    postMessage(data) { reply = data; }
    terminate() {}
  }
  const original = globalThis.Worker;
  globalThis.Worker = FakeWorker;
  t.after(() => { if (original) globalThis.Worker = original; else delete globalThis.Worker; });
  const ready = runIsolated('', f, f.cleanups);
  await worker.onmessage({ data: { ready: true } });
  await ready;
  await worker.onmessage({ data: { n: 1, op: 'limits.get', args: [] } });
  assert.deepEqual(reply.value, {});
  assert.equal(f.calls[0].url, '/app/api/limits');
  await worker.onmessage({ data: { n: 2, op: 'files.constructor', args: [] } });
  assert.ok(reply.error);
  assert.equal(f.calls.length, 1);
});
