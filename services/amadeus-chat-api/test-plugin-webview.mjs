import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebviewApi, coverPluginViews } from './public/modules/plugin-webview.js';

function setup(t, win) {
  const previous = globalThis.window;
  globalThis.window = win;
  t.after(() => {
    coverPluginViews(false);
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  const cleanups = new Set();
  let active = true;
  const api = createWebviewApi('sample', cleanups, () => {
    if (!active) throw new Error('inactive');
  });
  return { api, stop() { active = false; for (const fn of cleanups) fn(); } };
}

const url = 'https://example.org/';
const flush = () => new Promise(resolve => setImmediate(resolve));

test('embedded views are owned, positioned, hidden for modals and cleaned up once', async t => {
  const commands = [];
  const { api, stop } = setup(t, { go: { main: { App: {
    async WebviewCreate(...args) {
      assert.deepEqual(args, ['sample', 'embedded', url]);
      return 'private';
    },
    async WebviewCommand(key, ...args) {
      assert.equal(key, 'private');
      commands.push(args);
    },
  } } } });
  for (const bad of ['file:///tmp/test', 'javascript:void(0)', 'https://user:pass@example.org']) {
    await assert.rejects(api.create({ url: bad }));
  }
  await assert.rejects(api.create({ url, mode: 'fake' }));
  const view = await api.create({ url });
  assert.equal(view.setInteractive, undefined);
  await assert.rejects(view.setBounds(-4, 0, 100, 50));
  await assert.rejects(view.navigate('file:///etc'));
  assert.deepEqual(commands, []);
  await view.setBounds(4, 10, 120.1, 80);
  await view.setBounds(4, 10, 120, 80);
  assert.deepEqual(commands[0], ['bounds', '', 4, 10, 120, 80]);
  coverPluginViews(true);
  await flush();
  coverPluginViews(false);
  await view.navigate(url + 'path');
  await view.back();
  await view.forward();
  await view.reload();
  stop();
  await flush();
  await view.destroy();
  await assert.rejects(view.back());
  assert.deepEqual(commands.map(c => c[0]), ['bounds', 'show', 'hide', 'show', 'navigate', 'back', 'forward', 'reload', 'destroy']);
});

test('a view that finishes opening after plugin deactivation closes immediately', async t => {
  const gate = Promise.withResolvers();
  const commands = [];
  const { api, stop } = setup(t, { go: { main: { App: {
    WebviewCreate: () => gate.promise,
    WebviewCommand: async (key, op) => commands.push([key, op]),
  } } } });
  const opening = api.create({ url, mode: 'window' });
  stop();
  gate.resolve('late');
  await assert.rejects(opening, /inactive/);
  assert.deepEqual(commands, [['late', 'destroy']]);
});

test('passive embedded views stay visible and input changes are serialized', async t => {
  const ops = [];
  const { api } = setup(t, { go: { main: { App: {
    WebviewCreate: async () => 'private',
    WebviewCommand: async (_, op) => ops.push(op),
    WebviewSetInteractive: async (key, enabled) => {
      assert.equal(key, 'private');
      ops.push(enabled);
    },
  } } } });
  const view = await api.create({ url });
  await Promise.all([view.setInteractive(false), view.setBounds(0, 0, 100, 60)]);
  await view.setInteractive(true);
  await assert.rejects(view.setInteractive('false'));
  await view.destroy();
  await assert.rejects(view.setInteractive(false));
  assert.deepEqual(ops, [false, 'bounds', 'show', true, 'destroy']);
  const standalone = await api.create({ url, mode: 'window' });
  assert.equal(standalone.setInteractive, undefined);
  await standalone.destroy();
});

test('plain web reports no native views', async t => {
  const { api } = setup(t, {});
  assert.equal(api.available, false);
  await assert.rejects(api.create({ url }));
});

for (const platform of ['android', 'ios']) {
  test('mobile window bridge ' + platform, async t => {
    const messages = [];
    const bridge = {
      async postMessage(body) {
        const request = platform === 'ios' ? body : JSON.parse(body);
        messages.push(request);
        if (platform === 'android') this.onmessage({ data: JSON.stringify({ seq: request.seq }) });
      },
    };
    const { api } = setup(t, platform === 'ios' ?
      { webkit: { messageHandlers: { amadeusViews: bridge } } } : { AmadeusViews: bridge });
    const view = await api.create({ mode: 'window', url });
    await assert.rejects(view.setBounds(1, 1, 50, 50));
    await view.hide();
    await view.show();
    await view.destroy();
    assert.deepEqual(messages.map(m => m.op), ['window', 'hide', 'show', 'destroy']);
    assert.match(messages[0].token, /^[a-f0-9]{48}$/);
    assert.equal(new Set(messages.map(m => m.token)).size, 1);
  });
}
