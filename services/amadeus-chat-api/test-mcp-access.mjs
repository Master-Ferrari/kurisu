import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { createChatApiServer } from './server.mjs';
import { resolveExecutionWorkspace } from './sandbox.mjs';
import { createMcpAccess } from './mcp-access.mjs';
import { createPcApprovals } from './pc-approvals.mjs';
import { buildPaneSheet } from './public/modules/pane-sheet.js';

const owner = '123456789';
const client = 'a'.repeat(32);
const deviceId = '12345678-1234-4321-8123-123456789abc';

test('request_mcp via stdio, approval sheet and next workspace, even with PC auto-approval', { timeout: 15000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'amadeus-request-'));
  const internalKey = 'q'.repeat(48);
  const api = createChatApiServer({
    internalKey, dbPath: path.join(dir, 'test.db'), openclawDir: dir, vmOpts: { userBase: dir },
    enableTelegramPoller: false, pilot: async ({ user }) => ({ devices: user === owner ? [
      { id: deviceId, label: 'work', mcps: [{ name: 'docs', command: 'private-command' }, { name: 'pc' }] },
    ] : [] }),
  });
  let proc;
  t.after(async () => {
    proc?.kill();
    api.shutdown();
    api.server.closeAllConnections();
    await new Promise(resolve => api.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => api.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + api.server.address().port;
  const { key } = api.db.createSession(owner, { engine: 'codex', readOnly: false, autoApprove: true });
  const run = { sessionKey: key, owner, approvalClient: client };
  api.chatOrchestrator.getActiveRun = k => k === key ? run : null;
  async function workspace() {
    const session = api.db.getSession(key, owner);
    const sessionMcps = await api.pcWorkspaceProxy.resolveSessionMcps(owner, session.mcps, key);
    return resolveExecutionWorkspace({ session, sessionMcps, userBase: dir,
      pcWorkspaceProxy: api.pcWorkspaceProxy, pcApiUrl: base + '/internal/pc-tools' });
  }
  const spec = (await workspace()).mcpAmadeus;
  proc = spawn(spec.command, spec.args, { env: { ...process.env, ...spec.envMap } });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function call(name, args = {}) {
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    const reply = JSON.parse((await lines.next()).value);
    return JSON.parse(reply.result.content[0].text);
  }
  async function approval(action, body = {}) {
    const res = await fetch(base + '/app/api/pc-approvals/' + action, { method: 'POST',
      headers: { 'x-amadeus-internal-key': internalKey, 'x-amadeus-owner': owner, 'content-type': 'application/json' },
      body: JSON.stringify({ client, ...body }) });
    return res.json();
  }
  async function prompt() {
    for (let i = 0; i < 100; ++i) {
      const [p] = (await approval('pending')).prompts;
      if (p) return p;
      await delay(15);
    }
    assert.fail('missing approval');
  }
  const catalog = await call('list_mcps');
  assert.deepEqual(catalog.servers.map(s => s.name), ['plugins', 'docs']);
  assert.doesNotMatch(JSON.stringify(catalog), /private-command/);
  assert.equal((await call('request_mcp', { name: 'missing' })).ok, false);
  const denied = call('request_mcp', { name: 'docs' });
  const first = await prompt();
  assert.equal(first.kind, 'mcp');
  assert.equal(first.onceOnly, true);
  assert.match(first.command, /docs.*work.*до отключения/);
  const sheet = buildPaneSheet({ kind: 'approval', prompt: first, width: 50, height: 22, PALETTE: {} });
  assert.equal(sheet.items.find(i => i.id === 'ap-once').text, '[подключить]');
  assert.ok(!sheet.items.some(i => i.id === 'ap-auto'));
  assert.deepEqual((await approval('pending', { client: 'b'.repeat(32) })).prompts, []);
  assert.ok((await approval('answer', { id: first.id, decision: 'deny' })).ok);
  assert.equal((await denied).reason, 'denied');
  assert.deepEqual(api.db.getSession(key, owner).mcps, []);

  const granted = call('request_mcp', { name: 'docs', source: deviceId });
  const second = await prompt();
  api.db.patchSession(key, owner, { mcps: [{ name: 'plugins', builtin: true }] });
  assert.ok((await approval('answer', { id: second.id, decision: 'once' })).ok);
  assert.equal((await granted).availableFrom, 'next_turn');
  assert.deepEqual((await workspace()).mcpUser.map(s => s.name), ['plugins', 'docs']);
  assert.ok((await call('request_mcp', { name: 'docs' })).alreadyConnected);
  assert.deepEqual((await approval('pending')).prompts, []);
});

test('MCP consent is bound to the owner, source, live turn and originating window of a delegated agent', async () => {
  const sessionKey = 'test';
  const scope = { owner, sessionKey, purpose: 'legacy-chat' };
  let run = { owner, sessionKey, approvalClient: '', mcpApprovalClient: client };
  const getRun = () => run;
  const session = { mcps: [] };
  let plugins = [{ bindingId: 'plugin:notes', name: 'docs' }];
  const approvals = createPcApprovals({ notify() {}, getRun, timeoutMs: 200 });
  const access = createMcpAccess({
    db: { getSession: () => session, patchSession: (k, o, patch) => Object.assign(session, patch) },
    pcWorkspaceProxy: { listAvailableMcps: async () => [{ deviceId, name: 'docs' }] },
    pluginMcps: { list: () => plugins }, eventBus: { broadcast() {} }, pcApprovals: approvals, getRun,
  });
  const request = { action: 'request_mcp', name: 'docs', source: 'plugin:notes' };
  assert.equal((await access(scope, { ...request, source: undefined })).choices.length, 2);
  for (const extra of [{ owner: '234' }, { purpose: 'pc' }, { pluginToolsEnabled: true }, { sessionKey: 'other' }]) {
    assert.equal((await access({ ...scope, ...extra }, request)).ok, false);
  }
  session.readOnly = true;
  assert.equal((await access(scope, request)).ok, false);
  session.readOnly = false;
  for (const mode of ['removed', 'abort', 'stale', 'ok']) {
    plugins = [{ bindingId: 'plugin:notes', name: 'docs' }];
    const controller = new AbortController();
    const task = access(scope, request, controller.signal);
    await delay(0);
    const [prompt] = approvals.list(owner, client);
    assert.match(prompt.command, /плагин notes/);
    const answer = { id: prompt.id, client, decision: 'once' };
    assert.equal(approvals.answer('other', answer), false);
    assert.equal((await access(scope, request)).reason, 'already_pending');
    if (mode === 'removed') plugins = [];
    if (mode === 'abort') controller.abort();
    else {
      assert.ok(approvals.answer(owner, answer));
      if (mode === 'stale') run = { ...run };
    }
    assert.equal((await task).ok, mode === 'ok');
    assert.equal(session.mcps.length, mode === 'ok' ? 1 : 0);
  }
  assert.equal(session.mcps[0].bindingId, 'plugin:notes');
});
