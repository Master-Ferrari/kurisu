import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { createChatApiServer } from './server.mjs';
import { AgyProcessQueue } from './agy-process-queue.mjs';
import { buildMcpModal } from './public/modules/mcp-modal.js';
import { syncDescriptions } from './public/modules/mcp-description-sync.js';
import { formatPromptText, resolveExecutionWorkspace } from './sandbox.mjs';
import { createMcpAccess } from './mcp-access.mjs';
import { createPcApprovals } from './pc-approvals.mjs';
import { buildPaneSheet } from './public/modules/pane-sheet.js';

const owner = '123456789';
const client = 'a'.repeat(32);
const deviceId = '12345678-1234-4321-8123-123456789abc';

test('catalog appears on first prompt and after changes only', () => {
  const workspaceEnv = { mcpCatalog: [['docs', 'поиск по документам', 'пк', false]] };
  const args = { threadId: 'one', session: {}, workspaceEnv, text: 'ask',
    onPromptContext: ctx => { args.previousPromptContext = ctx; } };
  assert.match(formatPromptText(args), /request_mcp[\s\S]*поиск по документам/);
  assert.equal(formatPromptText(args), 'ask');
  workspaceEnv.mcpCatalog[0][3] = true;
  assert.match(formatPromptText(args), /request_mcp[\s\S]*true/);
});

test('desktop MCP form validates, queues until paired and pre-fills the description', async t => {
  const storage = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k),
  } });
  t.after(() => old ? Object.defineProperty(globalThis, 'localStorage', old) : delete globalThis.localStorage);
  const state = { cols: 78, rows: 26, me: { owner, mcpDescriptions: {} }, pcMount: {} };
  const modal = { kind: 'mcp-manager', view: 'form' };
  let saves = 0;
  const api = async (_, { body }) => {
    const data = JSON.parse(body);
    assert.equal(data.source, deviceId);
    assert.equal(data.command, undefined);
    if (data.remove) return { mcpDescriptions: {} };
    return { mcpDescriptions: { [deviceId + '/docs']: data.description } };
  };
  let focused;
  const ctx = { state, api, frame: { focus(id) { focused = id; } }, draw() {}, showNotice() {}, getNative: () => ({
    listMcpServers() {}, async saveMcpServer(cfg) { saves++; return [cfg]; },
  }) };
  const render = () => buildMcpModal(ctx, modal, () => ({}));
  const field = id => render().items.flatMap(i => i.items || [i]).find(i => i.id === id);
  field('mcpf-name').onInput('docs');
  field('mcpf-cmd').onInput('private-command');
  assert.equal(field('mcpf-desc-lbl').text, 'описание для агента · до 30 слов');
  const tooManyWords = Array.from({ length: 31 }, (_, i) => `w${i + 1}`).join(' ');
  for (const bad of ['...', tooManyWords, 'а'.repeat(241)]) {
    field('mcpf-desc').onInput(bad);
    await field('mcpf-save').onActivate();
    assert.match(modal.error, /30/);
  }
  assert.equal(saves, 0);
  const description = 'интерактивные веб-сниппеты и виджеты в чате. рекомендуется для объяснения сложных тем пользователю на интерактивных примерах.';
  field('mcpf-desc').onInput(description);
  await field('mcpf-save').onActivate();
  assert.equal(saves, 1);
  assert.equal(storage.size, 1);
  state.pcMount.bindingId = deviceId;
  assert.equal(await syncDescriptions(state, api), true);
  assert.equal(storage.size, 0);
  field('mcp-edt-docs').onActivate();
  await delay(5);
  assert.equal(focused, 'mcpf-name');
  assert.equal(field('mcpf-desc').value, description);
  field('mcpf-desc').onInput('   ');
  await field('mcpf-save').onActivate();
  assert.equal(saves, 2);
  assert.deepEqual(state.me.mcpDescriptions, {});

  modal.view = 'form';
  field('mcpf-name').onInput('empty');
  field('mcpf-cmd').onInput('private-command');
  await field('mcpf-save').onActivate();
  assert.equal(saves, 3);
  assert.equal(modal.view, 'list');
  assert.deepEqual(state.me.mcpDescriptions, {});
});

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
  const save = data => fetch(base + '/app/api/mcp-description', {
    method: 'POST',
    headers: { 'x-amadeus-internal-key': internalKey, 'x-amadeus-owner': owner, 'content-type': 'application/json' },
    body: JSON.stringify({ owner, source: deviceId, name: 'docs', ...data }),
  });
  const tooLongWords = Array.from({ length: 31 }, (_, i) => `w${i + 1}`).join(' ');
  for (const description of ['', '   ', '...', tooLongWords, 'x'.repeat(241)]) {
    assert.equal((await save({ description })).status, 400);
  }
  assert.equal((await save({ owner: '999', description: 'other' })).status, 400);
  assert.equal((await save({ name: 'old', description: 'docs' })).status, 200);
  const saved = await save({ previousName: 'old', description: '  поиск   по документам ' });
  assert.deepEqual((await saved.json()).mcpDescriptions, { [deviceId + '/docs']: 'поиск по документам' });
  assert.deepEqual(api.db.getMcpDescriptions('999'), {});
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/list' }) + '\n');
  const tools = JSON.parse((await lines.next()).value).result.tools;
  const hint = tools.find(t => t.name === 'request_mcp').description;
  assert.match(hint, /plugins.*docs.*поиск по документам/);
  assert.doesNotMatch(hint, /private-command/);
  const catalog = await call('list_mcps');
  assert.equal(catalog.servers.find(s => s.name === 'docs')?.description, 'поиск по документам');
  assert.equal((await save({ remove: true })).status, 200);
  assert.deepEqual(api.db.getMcpDescriptions(owner), {});
  assert.deepEqual(catalog.servers.map(s => s.name), ['plugins', 'clients', 'pages', 'mcp', 'docs']);
  assert.doesNotMatch(JSON.stringify(catalog), /private-command/);
  assert.equal((await call('request_mcp', { name: 'missing' })).ok, false);
  const denied = call('request_mcp', { name: 'docs' });
  const first = await prompt();
  assert.equal(first.kind, 'mcp');
  assert.equal(first.onceOnly, true);
  assert.match(first.command, /docs.*work.*до отключения/);
  assert.doesNotMatch(first.command, /со следующего хода/);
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

test('request_mcp automatically restarts the active turn with newly connected MCPs', { timeout: 15000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'amadeus-mcp-reload-'));
  const internalKey = 'r'.repeat(48);
  const calls = [];
  let api;
  const mockCodexEngine = {
    name: 'codex',
    isAvailable: () => true,
    listModels: async () => [],
    abortTurn: async () => false,
    runTurn: async (opts) => {
      const pass = calls.length;
      calls.push({
        pass,
        text: opts.text,
        threadId: opts.session.engineThreadId,
        mcpUser: (opts.workspaceEnv?.mcpUser || []).map(m => m.name),
        mcpCatalog: opts.workspaceEnv?.mcpCatalog || [],
        previousPromptContext: opts.previousPromptContext,
      });
      opts.onThreadReady?.({ engineThreadId: 'thread-reload-1', engineCwd: opts.workspaceEnv.cwd });
      opts.onPromptContext?.({
        threadId: 'thread-reload-1',
        workspaceHint: opts.workspaceEnv.workspaceHint,
        workspaceKey: JSON.stringify(opts.session.workspace || null),
        senderPc: opts.workspaceEnv.senderPc || '',
        mcpCatalog: JSON.stringify(opts.workspaceEnv.mcpCatalog || []),
      });
      if (pass === 0) {
        opts.onTool?.('read');
        opts.onDelta?.('Подключаю plugins…');
        const reqPromise = fetch(
          opts.workspaceEnv.mcpAmadeus.envMap.AMADEUS_LEGACY_API_URL,
          {
            method: 'POST',
            headers: {
              authorization: 'Bearer ' + opts.workspaceEnv.mcpAmadeus.envMap.AMADEUS_LEGACY_TOKEN,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ action: 'request_mcp', name: 'plugins', reason: 'обновить плагин' }),
          }
        ).then(r => r.json());
        let pendingPrompt = null;
        for (let i = 0; i < 100; ++i) {
          const res = await fetch(base + '/app/api/pc-approvals/pending', {
            method: 'POST',
            headers: { 'x-amadeus-internal-key': internalKey, 'x-amadeus-owner': owner, 'content-type': 'application/json' },
            body: JSON.stringify({ client }),
          }).then(r => r.json());
          if (res.prompts?.length) { pendingPrompt = res.prompts[0]; break; }
          await delay(10);
        }
        assert.ok(pendingPrompt, 'expected MCP approval prompt');
        assert.doesNotMatch(pendingPrompt.command, /со следующего хода/);
        await fetch(base + '/app/api/pc-approvals/answer', {
          method: 'POST',
          headers: { 'x-amadeus-internal-key': internalKey, 'x-amadeus-owner': owner, 'content-type': 'application/json' },
          body: JSON.stringify({ client, id: pendingPrompt.id, decision: 'once' }),
        });
        const reply = await reqPromise;
        assert.equal(reply.ok, true);
        assert.equal(reply.autoRestart, true);
        assert.equal(reply.availableFrom, 'auto_restart');
        assert.match(reply.instruction, /автоматически перезапустит/);
        return {
          status: 'complete',
          text: 'Подключаю plugins…',
          engineThreadId: 'thread-reload-1',
          tools: ['read', 'request_mcp'],
          execs: [],
          diffs: [],
          generatedPaths: [],
        };
      }
      opts.onTool?.('read_plugin_guide');
      opts.onDelta?.('Плагин обновлён!');
      return {
        status: 'complete',
        text: 'Плагин обновлён!',
        engineThreadId: 'thread-reload-1',
        tools: ['read_plugin_guide'],
        execs: [],
        diffs: [],
        generatedPaths: [],
      };
    },
  };
  api = createChatApiServer({
    internalKey,
    dbPath: path.join(dir, 'test.db'),
    openclawDir: dir,
    vmOpts: { userBase: dir },
    enableTelegramPoller: false,
    codexEngine: mockCodexEngine,
    pilot: async () => ({ devices: [] }),
  });
  t.after(async () => {
    api.shutdown();
    api.server.closeAllConnections();
    await new Promise(resolve => api.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => api.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + api.server.address().port;
  const { key } = api.db.createSession(owner, { engine: 'codex', readOnly: false });

  const started = await api.chatOrchestrator.startTurn({
    sessionKey: key,
    owner,
    text: 'обнови плагин',
    approvalClient: client,
  });
  const saved = await started.completionPromise;
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].mcpUser, []);
  assert.deepEqual(calls[1].mcpUser, ['plugins']);
  assert.equal(calls[1].threadId, 'thread-reload-1');
  assert.equal(calls[1].previousPromptContext?.threadId, 'thread-reload-1');
  assert.match(calls[1].text, /plugins/);
  assert.equal(calls[1].mcpCatalog.find(row => row[0] === 'plugins')?.[3], true);

  assert.equal(saved.status, 'complete');
  assert.equal(saved.text, 'Плагин обновлён!');
  assert.deepEqual(saved.tools, ['read', 'request_mcp', 'read_plugin_guide']);
  const msgs = api.db.listMessages(key);
  assert.equal(msgs.length, 4);
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[1].role, 'assistant');
  assert.equal(msgs[2].role, 'user');
  assert.equal(msgs[2].kind, 'mcp_decision');
  assert.equal(msgs[2].text, 'plugins · разрешено');
  assert.equal(msgs[3].role, 'assistant');
  assert.equal(msgs[3].text, 'Плагин обновлён!');
});

test('AgyProcessQueue slot.stop cleanly replaces a running child in the same slot and AGY turns reuse the reservation on MCP reload', { timeout: 15000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'amadeus-agy-slot-'));
  const queue = new AgyProcessQueue(path.join(dir, 'agy.lock'), 1);
  t.after(async () => {
    await queue.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const exitCode = await queue.submit(async slot => {
    slot.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    slot.keepAliveUntil = Date.now() + 60_000;
    await slot.stop();
    assert.equal(slot.keepAliveUntil, 0);
    slot.spawn(process.execPath, ['-e', 'process.exit(0)']);
    const res = await slot.closed;
    return res.code;
  });
  assert.equal(exitCode, 0);

  const internalKey = 's'.repeat(48);
  const reservations = [];
  let api;
  const mockAgyEngine = {
    name: 'agy',
    maxConcurrency: 1,
    isAvailable: () => true,
    listModels: async () => [],
    abortTurn: async () => false,
    reserveTurn(controller, work) {
      const slot = { id: 'reserved-slot-1', async stop() {} };
      return Promise.resolve(work({ slot, controller }));
    },
    runTurn: async (opts, reservation) => {
      reservations.push({ pass: reservations.length, slotId: reservation?.slot?.id, mcpUser: (opts.workspaceEnv?.mcpUser || []).map(m => m.name) });
      opts.onThreadReady?.({ engineThreadId: 'agy-thread-1', engineCwd: opts.workspaceEnv.cwd });
      if (reservations.length === 1) {
        const run = api.chatOrchestrator.getActiveRun(opts.session.key);
        api.db.patchSession(opts.session.key, owner, { mcps: [{ name: 'plugins', builtin: true }] });
        assert.equal(run.scheduleMcpReload('plugins'), true);
        return { status: 'complete', text: '', engineThreadId: 'agy-thread-1', tools: ['request_mcp'], execs: [], diffs: [], generatedPaths: [] };
      }
      return { status: 'complete', text: 'Готово в AGY', engineThreadId: 'agy-thread-1', tools: ['read_plugin_guide'], execs: [], diffs: [], generatedPaths: [] };
    },
  };
  api = createChatApiServer({
    internalKey,
    dbPath: path.join(dir, 'test.db'),
    openclawDir: dir,
    vmOpts: { userBase: dir },
    enableTelegramPoller: false,
    agyEngine: mockAgyEngine,
    baseOwner: owner,
    openclawConfig: { channels: { telegram: { allowFrom: [owner] } } },
    pilot: async () => ({ devices: [] }),
  });
  t.after(async () => {
    api.shutdown();
    api.server.closeAllConnections();
    await new Promise(resolve => api.server.close(resolve));
  });
  const { key } = api.db.createSession(owner, { engine: 'agy', readOnly: false });
  const started = await api.chatOrchestrator.startTurn({ sessionKey: key, owner, text: 'сделай плагин', approvalClient: client });
  const saved = await started.completionPromise;
  assert.equal(saved.text, 'Готово в AGY');
  assert.equal(reservations.length, 2);
  assert.equal(reservations[0].slotId, 'reserved-slot-1');
  assert.equal(reservations[1].slotId, 'reserved-slot-1');
  assert.deepEqual(reservations[0].mcpUser, []);
  assert.deepEqual(reservations[1].mcpUser, ['plugins']);
});

test('MCP auto-restart stops at the reload cap and respects abortTurn', { timeout: 15000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'amadeus-mcp-cap-'));
  const internalKey = 'c'.repeat(48);
  let passes = 0;
  let fourthScheduled = null;
  let api;
  const mockCodexEngine = {
    name: 'codex',
    isAvailable: () => true,
    listModels: async () => [],
    abortTurn: async () => true,
    runTurn: async (opts) => {
      passes += 1;
      const run = api.chatOrchestrator.getActiveRun(opts.session.key);
      if (opts.session.title === 'abort-case') {
        assert.equal(run.scheduleMcpReload('plugins'), true);
        await api.chatOrchestrator.abortTurn(opts.session.key, owner);
        return { status: 'complete', text: 'прервано', engineThreadId: 't-abort', tools: [], execs: [], diffs: [], generatedPaths: [] };
      }
      const scheduled = run.scheduleMcpReload(`mcp-${passes}`);
      if (passes === 4) fourthScheduled = scheduled;
      return { status: 'complete', text: `pass-${passes}`, engineThreadId: 't-cap', tools: [], execs: [], diffs: [], generatedPaths: [] };
    },
  };
  api = createChatApiServer({
    internalKey,
    dbPath: path.join(dir, 'test.db'),
    openclawDir: dir,
    vmOpts: { userBase: dir },
    enableTelegramPoller: false,
    codexEngine: mockCodexEngine,
    pilot: async () => ({ devices: [] }),
  });
  t.after(async () => {
    api.shutdown();
    api.server.closeAllConnections();
    await new Promise(resolve => api.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const capSess = api.db.createSession(owner, { engine: 'codex', title: 'cap-case' });
  const capTurn = await api.chatOrchestrator.startTurn({ sessionKey: capSess.key, owner, text: 'go', approvalClient: client });
  const capResult = await capTurn.completionPromise;
  assert.equal(passes, 4);
  assert.equal(fourthScheduled, false);
  assert.equal(capResult.text, 'pass-4');

  passes = 0;
  const abortSess = api.db.createSession(owner, { engine: 'codex', title: 'abort-case' });
  const abortTurn = await api.chatOrchestrator.startTurn({ sessionKey: abortSess.key, owner, text: 'go', approvalClient: client });
  await abortTurn.completionPromise;
  assert.equal(passes, 1);
});

test('request_mcp does not expire by default and pauses turn watchdog while waiting', async () => {
  const sessionKey = 'mcp-no-timeout';
  const scope = { owner, sessionKey, purpose: 'legacy-chat' };
  const run = { owner, sessionKey, approvalClient: client, mcpApprovalClient: client };
  const getRun = () => run;
  const session = { mcps: [] };
  const watchdogEvents = [];
  const approvals = createPcApprovals({ notify() {}, getRun, timeoutMs: 25 });
  const access = createMcpAccess({
    db: { getSession: () => session, patchSession: (k, o, patch) => Object.assign(session, patch) },
    pcWorkspaceProxy: { listAvailableMcps: async () => [] },
    pluginMcps: { list: () => [{ bindingId: 'plugin:notes', name: 'docs' }] },
    eventBus: { broadcast() {} },
    pcApprovals: approvals,
    getRun,
    pauseWatchdog: key => watchdogEvents.push(['pause', key]),
    resumeWatchdog: key => watchdogEvents.push(['resume', key]),
  });

  const task = access(scope, { action: 'request_mcp', name: 'docs', source: 'plugin:notes' });
  await delay(60);
  const [prompt] = approvals.list(owner, client);
  assert.ok(prompt, 'MCP prompt must stay pending past PC approval timeoutMs');
  assert.equal(prompt.expiresAt, null);
  assert.deepEqual(watchdogEvents, [['pause', sessionKey]]);
  assert.equal(approvals.answer(owner, { id: prompt.id, client, decision: 'once' }), true);
  const result = await task;
  assert.equal(result.ok, true);
  assert.deepEqual(watchdogEvents, [['pause', sessionKey], ['resume', sessionKey]]);
});

test('built-in mcp server reconfigures local MCPs via desktop bridge and restarts turn to verify live tools', { timeout: 15000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'amadeus-mcp-admin-'));
  const internalKey = 'm'.repeat(48);
  const bindingId = '11111111-1111-1111-1111-111111111111';
  const deviceId = '22222222-2222-2222-2222-222222222222';
  const localServers = [];
  const calls = [];
  let api;

  const mockCodexEngine = {
    name: 'codex',
    isAvailable: () => true,
    listModels: async () => [],
    abortTurn: async () => false,
    runTurn: async (opts) => {
      const pass = calls.length;
      calls.push({
        pass,
        text: opts.text,
        mcpUser: (opts.workspaceEnv?.mcpUser || []).map(m => m.name),
      });
      opts.onThreadReady?.({ engineThreadId: 'thr-mcp-admin-1', engineCwd: opts.workspaceEnv.cwd });
      if (pass === 0) {
        const mcpSpec = opts.workspaceEnv.mcpUser.find(m => m.name === 'mcp');
        assert.ok(mcpSpec, 'built-in mcp server must be mounted');
        assert.equal(mcpSpec.envMap.AMADEUS_ONLY_MCP_ADMIN, '1');
        const callAdmin = (payload) =>
          fetch(mcpSpec.envMap.AMADEUS_LEGACY_API_URL, {
            method: 'POST',
            headers: {
              authorization: 'Bearer ' + mcpSpec.envMap.AMADEUS_LEGACY_TOKEN,
              'content-type': 'application/json',
            },
            body: JSON.stringify(payload),
          }).then(r => r.json());

        // Ensure mcp token cannot invoke amadeus.request_mcp (token isolation)
        const isoRes = await callAdmin({ action: 'request_mcp', name: 'plugins' });
        assert.equal(isoRes.ok, false);

        // Save a new local MCP via desktop bridge
        const saveRes = await callAdmin({
          action: 'save_local_mcp',
          device: 'пк1',
          name: 'blender',
          transport: 'stdio',
          command: 'uvx',
          args: ['blender-mcp'],
          description: 'редактирование сцен в Blender',
        });
        assert.equal(saveRes.ok, true, JSON.stringify(saveRes));
        assert.equal(saveRes.server.name, 'blender');

        // Run live test_local_mcp on the desktop bridge
        const testRes = await callAdmin({ action: 'test_local_mcp', device: 'пк1', name: 'blender' });
        assert.equal(testRes.ok, true, JSON.stringify(testRes));
        assert.deepEqual(testRes.tools, ['get_scene']);

        // Connect and schedule automatic turn reload
        const reloadRes = await callAdmin({
          action: 'reload_chat_mcps',
          device: 'пк1',
          connect: ['blender'],
          reason: 'проверить живой blender',
        });
        assert.equal(reloadRes.ok, true, JSON.stringify(reloadRes));
        assert.equal(reloadRes.autoRestart, true);
        assert.deepEqual(reloadRes.connected, ['blender']);
        return { status: 'complete', text: 'Настроила blender, перезапускаю ход…', engineThreadId: 'thr-mcp-admin-1', tools: [], execs: [], diffs: [], generatedPaths: [] };
      }
      return { status: 'complete', text: 'Проверила blender вживую — всё работает.', engineThreadId: 'thr-mcp-admin-1', tools: [], execs: [], diffs: [], generatedPaths: [] };
    },
  };

  api = createChatApiServer({
    internalKey,
    dbPath: path.join(dir, 'test.db'),
    openclawDir: dir,
    vmOpts: { userBase: dir },
    enableTelegramPoller: false,
    codexEngine: mockCodexEngine,
    pilot: async (req) => {
      if (req.action === 'bindings') {
        return { bindings: [{ id: bindingId, label: 'DESKTOP-MAIN' }] };
      }
      return {
        devices: [{
          id: deviceId,
          binding: bindingId,
          label: 'DESKTOP-MAIN',
          shares: [{ id: 's1', name: 'repo' }],
          mcps: localServers.filter(s => s.enabled !== false).map(s => ({ name: s.name, transport: s.transport })),
        }],
      };
    },
  });
  await new Promise(resolve => api.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${api.server.address().port}`;
  t.after(async () => {
    api.shutdown();
    api.server.closeAllConnections();
    await new Promise(resolve => api.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  // Register simulated Amadeus Desktop bridge and serve polled RPC calls
  const postAdmin = (body) =>
    fetch(base + '/app/api/mcp-admin', {
      method: 'POST',
      headers: {
        'x-amadeus-internal-key': internalKey,
        'x-amadeus-owner': owner,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ owner, ...body }),
    }).then(r => r.json());

  const { key: bridgeKey } = await postAdmin({
    action: 'register',
    clientId: client,
    bindingId,
    deviceId,
    deviceLabel: 'DESKTOP-MAIN',
    platform: 'windows',
  });
  assert.ok(bridgeKey);

  let stopPoller = false;
  const poller = (async () => {
    while (!stopPoller) {
      const polled = await postAdmin({ action: 'poll', key: bridgeKey }).catch(() => ({ calls: [] }));
      for (const call of polled.calls || []) {
        if (call.op === 'list') {
          await postAdmin({ action: 'reply', key: bridgeKey, callId: call.callId, result: { servers: [...localServers] } });
        } else if (call.op === 'save') {
          const idx = localServers.findIndex(s => s.name === call.params.config.name);
          if (idx >= 0) localServers[idx] = call.params.config;
          else localServers.push(call.params.config);
          await postAdmin({ action: 'reply', key: bridgeKey, callId: call.callId, result: { servers: [...localServers] } });
        } else if (call.op === 'test') {
          await postAdmin({ action: 'reply', key: bridgeKey, callId: call.callId, result: { ok: true, serverName: 'blender-mcp', tools: ['get_scene'], toolCount: 1 } });
        }
      }
      await delay(15);
    }
  })();

  const sess = api.db.createSession(owner, {
    engine: 'codex',
    title: 'setup-mcp',
    mcps: [{ bindingId: 'amadeus', name: 'mcp', builtin: true }],
  });
  const turn = await api.chatOrchestrator.startTurn({
    sessionKey: sess.key,
    owner,
    text: 'подключи blender mcp',
    clientId: client,
    approvalClient: client,
  });
  const finalRes = await turn.completionPromise;
  stopPoller = true;
  await poller;

  assert.equal(calls.length, 2, 'turn must automatically restart after reload_chat_mcps');
  assert.deepEqual(calls[0].mcpUser, ['mcp']);
  assert.deepEqual(calls[1].mcpUser, ['mcp', 'blender']);
  assert.match(calls[1].text, /проверить живой blender/);
  assert.equal(finalRes.text, 'Проверила blender вживую — всё работает.');
  assert.equal(api.db.getMcpDescriptions(owner)[`${bindingId}/blender`], 'редактирование сцен в Blender');

  // Verify global built-in MCP policy (forbid / allow) and remote UI manage endpoint (phone/web)
  const authedPost = (urlPath, body) =>
    fetch(base + urlPath, {
      method: 'POST',
      headers: {
        'x-amadeus-internal-key': internalKey,
        'x-amadeus-owner': owner,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }).then(async r => ({ status: r.status, data: await r.json() }));

  // Forbidding `pages` removes it from /app/api/me, /app/api/sessions/mcps, and resolveExecutionWorkspace
  const forbidRes = await authedPost('/app/api/mcp-builtin-policy', { name: 'pages', allowed: false });
  assert.equal(forbidRes.status, 200);
  assert.deepEqual(forbidRes.data.disabledBuiltinMcps, ['pages']);
  const meAfterForbid = await fetch(base + '/app/api/me', {
    headers: { 'x-amadeus-internal-key': internalKey, 'x-amadeus-owner': owner },
  }).then(r => r.json());
  assert.deepEqual(meAfterForbid.disabledBuiltinMcps, ['pages']);
  assert.equal(meAfterForbid.devices[0]?.adminBridgeOnline, true);

  const bindRes = await authedPost('/app/api/sessions/mcps', {
    sessionKey: sess.key,
    mcps: [
      { bindingId: 'amadeus', name: 'pages', builtin: true },
      { bindingId: 'amadeus', name: 'plugins', builtin: true },
    ],
  });
  assert.deepEqual(bindRes.data.mcps.map(m => m.name), ['plugins']);

  const envForbidden = resolveExecutionWorkspace({
    session: { key: sess.key, owner, workspace: { mode: 'none' }, mcps: [{ bindingId: 'amadeus', name: 'pages', builtin: true }], readOnly: false },
    userBase: dir,
    pcWorkspaceProxy: api.pcWorkspaceProxy,
    pcApiUrl: base + '/internal/pc-tools',
    disabledBuiltinMcps: ['pages'],
  });
  assert.deepEqual(envForbidden.mcpUser, []);

  // Re-allowing `pages` restores it
  const allowRes = await authedPost('/app/api/mcp-builtin-policy', { name: 'pages', allowed: true });
  assert.equal(allowRes.status, 200);
  assert.deepEqual(allowRes.data.disabledBuiltinMcps, []);

  // Phone/web remote UI manage endpoint works against the online desktop bridge
  const stopPoller2 = { stopped: false };
  const poller2 = (async () => {
    while (!stopPoller2.stopped) {
      const polled = await postAdmin({ action: 'poll', key: bridgeKey }).catch(() => ({ calls: [] }));
      for (const call of polled.calls || []) {
        if (call.op === 'save') {
          localServers.push(call.params.config);
          await postAdmin({ action: 'reply', key: bridgeKey, callId: call.callId, result: { servers: [...localServers] } });
        } else if (call.op === 'export_json') {
          await postAdmin({ action: 'reply', key: bridgeKey, callId: call.callId, result: { json: '{"mcpServers":{"remote_srv":{"command":"npx"}}}' } });
        }
      }
      await delay(15);
    }
  })();
  const remoteSave = await authedPost('/app/api/mcp-admin/manage', {
    op: 'save',
    device: bindingId,
    config: { name: 'remote_srv', transport: 'stdio', enabled: true, command: 'npx', args: ['-y', 'demo'] },
    description: 'добавлено с телефона',
  });
  assert.equal(remoteSave.status, 200, JSON.stringify(remoteSave));
  assert.equal(remoteSave.data.mcpDescriptions[`${bindingId}/remote_srv`], 'добавлено с телефона');
  const remoteExport = await authedPost('/app/api/mcp-admin/manage', { op: 'export_json', device: bindingId });
  assert.equal(remoteExport.status, 200);
  assert.match(remoteExport.data.json, /remote_srv/);
  stopPoller2.stopped = true;
  await poller2;
});


