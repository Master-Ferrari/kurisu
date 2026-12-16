import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { handlePluginRoutes } from './routes/plugins.mjs';
import { buildPluginsPaneItems } from './public/modules/plugins-pane.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { createChatApiServer } from './server.mjs';
import { createPluginMcps } from './plugin-mcp.mjs';
import { resolveExecutionWorkspace } from './sandbox.mjs';
import { createPluginRuntime } from './public/modules/plugin-runtime.js';
import { buildMcpModal } from './public/modules/mcp-modal.js';

const owner = '123456789';
const clientId = 'test-client';

test('native route only serves operator packages with verified content length and digest', async t => {
  const distRoot = mkdtempSync(path.join(tmpdir(), 'amadeus-dist-'));
  t.after(() => rmSync(distRoot, { recursive: true, force: true }));
  const file = 'localhost-v1-windows-amd64.bin';
  mkdirSync(path.join(distRoot, 'native'));
  writeFileSync(path.join(distRoot, 'native', file), 'test');
  for (const method of ['HEAD', 'GET']) {
    const res = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end(data) { this.data = data; } };
    assert.ok(await handlePluginRoutes({ req: { method }, pathname: '/app/api/plugins/native/' + file, distRoot, res }));
    assert.equal(res.headers['X-Amadeus-SHA256'], createHash('sha256').update('test').digest('hex'));
    assert.equal(res.headers['Content-Length'], 4);
    assert.equal(res.data?.toString(), method === 'HEAD' ? undefined : 'test');
  }
  assert.equal(await handlePluginRoutes({ req: { method: 'GET' }, pathname: '/app/api/plugins/native/../' + file, distRoot }), false);
});

test('native setup gates old localhost copies and never opens a file picker from an MCP call', async t => {
  const previous = { localStorage: globalThis.localStorage, window: globalThis.window };
  const store = new Map();
  globalThis.localStorage = { getItem: k => store.get(k), setItem: (k,v) => store.set(k,v), removeItem: k => store.delete(k) };
  let allowed = false, picker = 0, calls = 0, closes = 0, forgotten = 0;
  const bridge = {
    PluginConnect: () => { picker++; },
    PluginStartManaged: async (id, v, interactive) => interactive && allowed ? 'session' : '',
    PluginCall: async (token, method) => { assert.equal(token, 'session'); assert.equal(method, 'list_pages'); calls++; return '[]'; },
    PluginRunning: async () => true,
    PluginClose: async () => { closes++; },
    PluginForgetManaged: async () => { forgotten++; },
  };
  globalThis.window = { location: { origin: 'https://example.org' }, go: { main: { App: bridge } } };
  const broker = createPluginMcps({ getClientId: key => key });
  const rt = createPluginRuntime({ draw() {}, getHostContext: () => ({}), getOwner: () => owner, getClientId: () => clientId,
    api: async (_, opts) => broker.api(owner, JSON.parse(opts.body)) });
  t.after(() => { rt.stopAll(); broker.shutdown(); Object.assign(globalThis, previous); });
  const row = () => rt.getUnifiedList()[0];
  const render = () => buildPluginsPaneItems({ pluginRuntime: rt }, {}, 68, 24).find(i => i.id === 'scroll-plugins').items;
  const bundle = { id: 'localhost', name: 'localhost', code: `export default async a => {
    await a.mcp.register({ name: 'localhost', tools: [{ name: 'open', description: 'test', handler: async () => {
      return (await a.native.connect()).call('list_pages');
    } }] });
  }` };
  assert.equal(await rt.applyBundleLocally(bundle), false);
  assert.equal(row().enabled, false);
  assert.equal(row().installed, false);
  assert.equal(render().find(i => i.id === 'plg-tgl-localhost').text, '[завершить установку]');
  assert.equal(await rt.setEnabled('localhost', true), false);
  assert.deepEqual(broker.list(owner, clientId), []);
  assert.equal(picker, 0);
  allowed = true;
  assert.equal(await rt.setEnabled('localhost', true), true);
  assert.equal(calls, 1);
  assert.equal(row().enabled, true);
  assert.equal(row().installed, true);
  assert.equal(render().find(i => i.id === 'plg-tgl-localhost').text, '[выкл]');
  assert.equal(render().find(i => i.id === 'plg-tgl-localhost').label, 'выключить');
  const [entry] = broker.list(owner, clientId);
  assert.equal(entry.name, 'localhost');
  assert.equal(broker.resolve(owner, entry, clientId).deviceId, clientId);
  assert.equal(broker.resolve(owner, entry, 'another-client'), undefined);
  assert.deepEqual(broker.list(owner, 'another-client'), []);
  await rt.removeLocal('localhost');
  assert.equal(forgotten, 1);
  assert.equal(closes, 1);
  assert.deepEqual(broker.list(owner, clientId), []);
  assert.equal(picker, 0);
});

test('plugin MCP registrations are account scoped, expire and cannot replace builtins', () => {
  let now = 0;
  const broker = createPluginMcps({ clock: () => now, getClientId: () => clientId });
  const request = { action: 'register', owner, id: 'notes', name: 'notes', clientId,
    tools: [{ name: 'list', inputSchema: { type: 'object' }, description: 'test' }] };
  try {
    assert.throws(() => broker.api(owner, { ...request, name: 'amadeus' }));
    assert.throws(() => broker.api(owner, { ...request, name: 'plugins' }));
    assert.throws(() => broker.api('99', request), { status: 403 });
    const { key } = broker.api(owner, request);
    assert.deepEqual(broker.api('99', { action: 'list', owner: '99' }).servers, []);
    assert.throws(() => broker.api('99', { action: 'poll', owner: '99', key }), { status: 410 });
    const second = broker.api(owner, { ...request, clientId: 'other' });
    assert.equal(broker.api(owner, { action: 'list', owner }).servers.length, 1);
    broker.api(owner, { action: 'remove', owner, key });
    assert.equal(broker.api(owner, { action: 'list', owner }).servers.length, 1);
    now += 61000;
    assert.throws(() => broker.api(owner, { action: 'poll', owner, key: second.key }), { status: 410 });
  } finally { broker.shutdown(); }
});

test('install JS plugin, select MCP, call it over stdio and revoke on disable', { timeout: 20000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'amadeus-plugin-tools-'));
  const internalKey = 'q'.repeat(48);
  const api = createChatApiServer({
    internalKey, dbPath: path.join(dir, 'test.db'), openclawDir: dir, vmOpts: { userBase: dir },
    enableTelegramPoller: false, pilot: async () => ({ devices: [], bindings: [] }),
  });
  await new Promise(resolve => api.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + api.server.address().port;
  const previous = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = { getItem: k => store.get(k), setItem: (k,v) => store.set(k,v), removeItem: k => store.delete(k) };
  let child;
  const host = {
    draw() {}, getHostContext: () => ({}), getOwner: () => owner, getClientId: () => clientId,
    async api(route, opts) {
      const res = await fetch(base + route, { ...opts, headers: { 'x-amadeus-internal-key': internalKey,
        'x-amadeus-owner': owner, 'content-type': 'application/json' } });
      const body = await res.json();
      if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status });
      return body;
    },
  };
  const rt = createPluginRuntime(host);
  t.after(async () => {
    rt.stopAll();
    child?.kill();
    api.shutdown();
    api.server.closeAllConnections();
    await new Promise(resolve => api.server.close(resolve));
    if (previous === undefined) delete globalThis.localStorage; else globalThis.localStorage = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const broadcast = api.eventBus.broadcast.bind(api.eventBus);
  api.eventBus.broadcast = (recipient, event, data) => {
    broadcast(recipient, event, data);
    if (event === 'plugins') void rt.handleSseEvent(data, clientId);
  };
  const bundle = { id: 'notes', name: 'notes', code: `
    export default async function(a) {
      await a.mcp.register({ name:'notebook', description:'чтение и запись заметок', tools: [
        { name:'echo', description:'echo', readOnly:true, handler:({ text }) => 'hello ' + text },
        { name:'write', handler:() => 'done' },
      ] })
    }` };
  const list = async () => (await host.api('/app/api/plugins/mcp',
    { method: 'POST', body: JSON.stringify({ owner, action: 'list' }) })).servers;
  assert.equal(await rt.applyBundleLocally(bundle), true);
  assert.equal(await rt.applyBundleLocally(bundle), true);
  const pluginMcps = await list();
  assert.deepEqual(pluginMcps, [{ bindingId: 'plugin:notes', name: 'notebook', description: 'чтение и запись заметок' }]);
  const m = { kind: 'mcp-picker', forParentModal: {}, pluginMcps };
  const render = () => buildMcpModal({ state: { cols: 88, rows: 35, me: { devices: [] } },
    getNative: () => null, draw() {} }, m);
  const get = (container, id) => render().items.find(x => x.id === container).items.find(x => x.id === id);
  get('mp-pc-scroll', 'mp-pc-1').onActivate();
  assert.deepEqual(m.draftMcps, []);
  get('mp-srv-scroll', 'mp-chk-0').onActivate();
  assert.equal(m.draftMcps[0].bindingId, 'plugin:notes');
  const session = api.db.createSession(owner, { engine: 'codex', mcps: m.draftMcps, readOnly: false });
  const sessionMcps = await api.pcWorkspaceProxy.resolveSessionMcps(owner, session.mcps, session.key);
  const env = resolveExecutionWorkspace({ session, userBase: dir, pcWorkspaceProxy: api.pcWorkspaceProxy,
    pcApiUrl: base + '/internal/pc-tools', sessionMcps });
  const spec = env.mcpUser.find(m => m.name === 'notebook');
  assert.ok(spec);
  child = spawn(spec.command, spec.args, { env: { ...process.env, ...spec.envMap } });
  const it = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const response = JSON.parse((await it.next()).value);
    assert.equal(response.id, id);
    return response;
  }
  const info = (await rpc('initialize')).result.serverInfo;
  assert.equal(info.name, 'notebook');
  assert.equal(info.description, 'чтение и запись заметок');
  const tools = (await rpc('tools/list')).result.tools;
  if (!tools.length) assert.fail(JSON.stringify(await rpc('tools/call', { name: 'echo' })));
  assert.deepEqual(tools.map(t => t.name), ['echo', 'write']);
  const reply = await rpc('tools/call', { name: 'echo', arguments: { text: 'world' } });
  assert.equal(reply.result.content[0].text, 'hello world');
  api.db.patchSession(session.key, owner, { readOnly: true });
  assert.ok((await rpc('tools/call', { name: 'write' })).error);
  api.db.patchSession(session.key, owner, { mcps: [] });
  assert.ok((await rpc('tools/list')).error);
  api.db.patchSession(session.key, owner, { mcps: m.draftMcps });
  const manager = { kind: 'mcp-manager' };
  const managerItems = () => buildMcpModal({
    state: { cols: 48, rows: 22, me: {} }, draw() {}, pluginRuntime: rt,
    getNative: () => ({ listMcpServers() {} }),
  }, manager, () => ({})).items.find(i => i.id === 'mcp-scroll').items;
  const action = id => managerItems().find(i => i.id === 'mcp-plugin-' + id);
  assert.ok(action('notes-notebook'));
  assert.equal(action('desc-notes-notebook').text, 'чтение и запись заметок');
  const disable = action('disable-notes');
  const remove = action('remove-notes');
  assert.ok(remove.y > disable.y || remove.x > disable.x + disable.text.length);
  assert.ok(remove.x + remove.text.length <= 38);
  await action('disable-notes').onActivate();
  assert.equal(rt.getLocalMcpPlugins().length, 0);
  for (let i = 0; i < 50 && (await list()).length; i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(await list(), []);
  assert.ok((await rpc('tools/list')).error);
  await rt.setEnabled('notes', true);
  assert.deepEqual(await list(), pluginMcps);
  action('remove-notes').onActivate();
  action('cancel').onActivate();
  assert.ok(action('notes-notebook'));
  action('remove-notes').onActivate();
  await action('confirm').onActivate();
  assert.equal(rt.getUnifiedList().some(row => row.id === 'notes' && row.installed), false);
});

test('MCP manager uses the frame and keeps chat and picker selections separate', async () => {
  const session = { key: 'chat', mcps: [{ bindingId: 'plugin:notes', name: 'notebook' }] };
  const state = { cols: 88, rows: 35, me: {}, sessions: [session] };
  const manager = { kind: 'mcp-manager' };
  let writes = 0;
  const ctx = {
    state, draw() {}, activeSession: () => session, getNative: () => ({ listMcpServers() {} }),
    api: async (path, { body }) => {
      writes++;
      assert.equal(path, '/app/api/sessions/mcps');
      const data = JSON.parse(body);
      assert.equal(data.sessionKey, session.key);
      return { mcps: data.mcps };
    },
  };
  const render = () => buildMcpModal(ctx, manager, (id, w) => ({ id, type: 'button', x: Math.max(2, w - 5), y: 0, text: '[×]' }));
  const toggle = () => render().items.find(i => i.id === 'mcp-scroll').items.find(i => i.id === 'mcp-builtin-toggle-plugins');
  for (const cols of [48, 88]) {
    state.cols = cols;
    const { items, width, height } = render();
    assert.equal(items.find(i => i.id === 'mcp-sub').y, 1);
    assert.equal(items.find(i => i.id === 'mcp-close').x, width - 5);
    const footer = items.filter(i => i.y === height - 1);
    const footerButtons = footer.filter(i => i.type === 'button');
    const footerDots = footer.filter(i => i.type === 'text' && i.text === ' · ');
    assert.equal(footerButtons.length, 3);
    assert.equal(footerDots.length, 2);
    let end = 0;
    for (const part of footer) {
      assert.ok(part.x >= end);
      end = part.x + part.text.length;
      assert.ok(end < width);
    }
    assert.equal(items.find(i => i.id === 'mcp-box').title, 'подключенные мсп');
    const scroll = items.find(i => i.id === 'mcp-scroll');
    assert.equal(scroll.y, 2);
    assert.equal(scroll.height, height - 3);
    const headings = scroll.items.filter(i => i.id.endsWith('-heading'));
    assert.deepEqual(headings.map(i => i.text.replace(/─/g, '')),
      ['встроенные мсп', 'локальные мсп', 'мсп плагинов']);
    for (const heading of headings) {
      assert.match(heading.text, /^─[^─]+─+$/);
      assert.equal(heading.text.length, width - 4);
    }
  }
  await toggle().onActivate();
  assert.equal(toggle().text, '[выключить]');
  assert.deepEqual(session.mcps.map(i => i.name), ['notebook', 'plugins']);
  manager.returnToModal = { kind: 'mcp-picker', draftMcps: session.mcps, forParentModal: {} };
  await toggle().onActivate();
  assert.equal(toggle().text, '[включить]');
  assert.equal(writes, 1);
  assert.equal(session.mcps.length, 2);
  assert.equal(manager.returnToModal.draftMcps.length, 1);
  delete manager.returnToModal;
  await toggle().onActivate();
  assert.deepEqual(session.mcps.map(i => i.name), ['notebook']);
});
