import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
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
  await rt.setEnabled('notes', false);
  for (let i = 0; i < 50 && (await list()).length; i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(await list(), []);
  assert.ok((await rpc('tools/list')).error);
  await rt.setEnabled('notes', true);
  assert.deepEqual(await list(), pluginMcps);
  await rt.removeLocal('notes');
});
