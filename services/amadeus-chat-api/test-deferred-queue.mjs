import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createChatOrchestrator } from './chat-orchestrator.mjs';
import { createAmadeusDb } from './db.mjs';
import { createEventBus } from './event-bus.mjs';
import {
  QUEUE_REASON_LABELS,
  QUEUE_STATUS_MORE_LATER,
  QUEUE_STATUS_TOGETHER,
  QUEUE_STATUS_WAIT,
  canResumeDeferredQueue,
  describeDeferredQueue,
  describeServerQueue,
  formatQueueStatus,
  removeDeferredItem,
  takeNextDeferredWave,
  toggleDeferredItemMode,
} from './public/modules/deferred-queue.js';

const msg = (id, text, separate = false) => ({ id, text, separate, createdAt: 1 });

test('idle recovery skips compaction rows and checks the actual turn outcome', () => {
  const history = (status, hasActiveRun = false) => ({
    hasActiveRun,
    messages: [
      { role: 'assistant', status: 'complete' },
      { role: 'user' },
      ...(status ? [{ role: 'assistant', status }] : []),
      { role: 'system', kind: 'compaction', status: 'complete' },
    ],
  });
  assert.equal(canResumeDeferredQueue(history('complete')), true);
  assert.equal(canResumeDeferredQueue(history('complete', true)), false);
  for (const status of [null, 'aborted', 'error', 'streaming']) {
    assert.equal(canResumeDeferredQueue(history(status)), false);
    assert.equal(canResumeDeferredQueue({ hasActiveRun: false, lastTurnStatus: status }), false);
  }
  assert.equal(canResumeDeferredQueue({ ...history('complete'), queued: [{ id: 'busy' }] }), false);
  assert.equal(canResumeDeferredQueue({ hasActiveRun: false, lastTurnStatus: 'complete' }), true);
  assert.equal(formatQueueStatus('idle'), 'ожидает отправки');
});

test('idle sync releases one wave even with overlapping histories and a late final', async () => {
  const app = fs.readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');
  const source = app.slice(app.indexOf('const flushingQueues ='), app.indexOf('async function sendMessage('));
  const ready = { hasActiveRun: false, lastTurnStatus: 'complete' };
  const first = msg('a', 'first');
  const last = { ...msg('c', 'last', true), attachments: [{ token: 'file' }] };
  const state = {
    activeKey: 'chat', rightView: 'chat', sessions: [], queuedTurns: [],
    queuedBySession: { chat: [first, msg('b', 'merged'), last] },
  };
  const sent = [];
  const stoppingSessions = new Set();
  const { deferredHead, resumeDeferredQueue } = runInNewContext(
    source + '\n({ deferredHead, resumeDeferredQueue })',
    {
      state, stoppingSessions, panes: new Map([[1, state]]),
      canResumeDeferredQueue, takeNextDeferredWave,
      isSessionNodeUnavailable: () => false,
      getQueueForSession: key => state.queuedBySession[key] || [],
      makeClientMessageId: () => 'id',
      draw() {}, showNotice() {},
      async sendMessage(text) {
        sent.push(text);
        if (text === 'last') throw new Error('offline');
      },
    }
  );
  const head = deferredHead('chat');
  const resume = () => resumeDeferredQueue('chat', head, ready);
  stoppingSessions.add('chat');
  await resume();
  stoppingSessions.clear();
  state.streamingRunId = 'run';
  await resume();
  state.streamingRunId = null;
  assert.deepEqual(sent, []);
  const sending = resume();
  assert.equal(deferredHead('chat'), null);
  await Promise.all([sending, resume()]);
  await resumeDeferredQueue('chat', head);
  assert.deepEqual(sent, ['first\n\nmerged']);
  assert.equal(deferredHead('chat'), last);
  await resumeDeferredQueue('chat', last, ready);
  await resumeDeferredQueue('chat', last, ready);
  assert.deepEqual(sent, ['first\n\nmerged', 'last']);
  assert.equal(deferredHead('chat'), last);
  assert.ok(last.error);
  assert.equal(last.attachments[0].token, 'file');
});

test('describeDeferredQueue marks wave 1, merged items, and 2nd wave without parens', () => {
  assert.equal(QUEUE_STATUS_WAIT, 'отправится позже · агент занят');
  const items = [
    msg('a', 'first'),
    msg('b', 'second', false),
    msg('c', 'third', true),
    msg('d', 'fourth', false),
  ];
  const res = describeDeferredQueue(items);
  assert.deepEqual(
    res.map((r) => [r.item.id, r.wave, r.statusLabel, r.canToggleSeparate, r.separate]),
    [
      ['a', 1, QUEUE_STATUS_WAIT, false, false],
      ['b', 1, QUEUE_STATUS_TOGETHER, true, false],
      ['c', 2, QUEUE_STATUS_MORE_LATER, true, true],
      ['d', 2, QUEUE_STATUS_TOGETHER, true, false],
    ]
  );
  for (const r of res) {
    assert.ok(!/[()]/.test(r.statusLabel), `status must not contain parentheses: ${r.statusLabel}`);
  }
});

test('describeDeferredQueue numbers wave starts when 3 or more waves exist', () => {
  const items = [
    msg('a', 'w1'),
    msg('b', 'w2', true),
    msg('c', 'w2b', false),
    msg('d', 'w3', true),
  ];
  const res = describeDeferredQueue(items);
  assert.deepEqual(
    res.map((r) => [r.item.id, r.wave, r.statusLabel]),
    [
      ['a', 1, QUEUE_STATUS_WAIT],
      ['b', 2, `${QUEUE_STATUS_MORE_LATER} · 2`],
      ['c', 2, QUEUE_STATUS_TOGETHER],
      ['d', 3, `${QUEUE_STATUS_MORE_LATER} · 3`],
    ]
  );
  for (const r of res) {
    assert.ok(!/[()]/.test(r.statusLabel), `status must not contain parentheses: ${r.statusLabel}`);
  }
});

test('takeNextDeferredWave flushes one wave at a time and preserves wave boundary on restore', () => {
  const items = [
    msg('a', 'w1a'),
    msg('b', 'w1b', false),
    msg('c', 'w2a', true),
    msg('d', 'w2b', false),
    msg('e', 'w3', true),
  ];

  const first = takeNextDeferredWave(items);
  assert.deepEqual(first.batch.map((x) => x.id), ['a', 'b']);
  assert.deepEqual(first.rest.map((x) => x.id), ['c', 'd', 'e']);

  // Restoring batch at front after a send failure preserves wave 2 boundary on 'c'
  const restored = [...first.batch, ...first.rest];
  assert.deepEqual(
    describeDeferredQueue(restored).map((r) => [r.item.id, r.wave]),
    [['a', 1], ['b', 1], ['c', 2], ['d', 2], ['e', 3]]
  );

  // After wave 1 succeeds, remaining 2 waves drop numbering back to plain 'отправится ещё позже'
  assert.deepEqual(
    describeDeferredQueue(first.rest).map((r) => [r.item.id, r.wave, r.statusLabel, r.canToggleSeparate]),
    [
      ['c', 1, QUEUE_STATUS_WAIT, false],
      ['d', 1, QUEUE_STATUS_TOGETHER, true],
      ['e', 2, QUEUE_STATUS_MORE_LATER, true],
    ]
  );

  const second = takeNextDeferredWave(first.rest);
  assert.deepEqual(second.batch.map((x) => x.id), ['c', 'd']);
  assert.deepEqual(second.rest.map((x) => x.id), ['e']);

  const third = takeNextDeferredWave(second.rest);
  assert.deepEqual(third.batch.map((x) => x.id), ['e']);
  assert.deepEqual(third.rest, []);
});

test('toggleDeferredItemMode flips separate for items after index 0 only', () => {
  const items = [msg('a', 'w1'), msg('b', 'w1b', false)];
  assert.equal(toggleDeferredItemMode(items, 'a').changed, false);

  const t1 = toggleDeferredItemMode(items, 'b');
  assert.equal(t1.changed, true);
  assert.equal(t1.separate, true);
  assert.equal(describeDeferredQueue(t1.items)[1].statusLabel, QUEUE_STATUS_MORE_LATER);

  const t2 = toggleDeferredItemMode(t1.items, 'b');
  assert.equal(t2.changed, true);
  assert.equal(t2.separate, false);
  assert.equal(describeDeferredQueue(t2.items)[1].statusLabel, QUEUE_STATUS_TOGETHER);
});

test('removeDeferredItem keeps merged follower in later wave when wave start is removed', () => {
  const items = [
    msg('a', 'w1'),
    msg('b', 'w2 start', true),
    msg('c', 'w2 merged', false),
  ];

  // Removing wave 2 start ('b') keeps 'c' as wave 2 instead of silently merging into 'a'
  const r1 = removeDeferredItem(items, 'b');
  assert.equal(r1.removed?.id, 'b');
  assert.deepEqual(
    describeDeferredQueue(r1.rest).map((r) => [r.item.id, r.wave, r.statusLabel]),
    [
      ['a', 1, QUEUE_STATUS_WAIT],
      ['c', 2, QUEUE_STATUS_MORE_LATER],
    ]
  );

  // Removing wave 1 start ('a') promotes 'b' to wave 1 and keeps 'c' merged with 'b'
  const r2 = removeDeferredItem(items, 'a');
  assert.equal(r2.removed?.id, 'a');
  assert.deepEqual(
    describeDeferredQueue(r2.rest).map((r) => [r.item.id, r.wave, r.statusLabel]),
    [
      ['b', 1, QUEUE_STATUS_WAIT],
      ['c', 1, QUEUE_STATUS_TOGETHER],
    ]
  );
});

test('formatQueueStatus & describeServerQueue render distinct wait reasons in lowercase without parens', () => {
  assert.equal(formatQueueStatus('chat_busy'), 'отправится позже · агент занят');
  assert.equal(formatQueueStatus('compacting'), 'отправится позже · сжатие контекста');
  assert.equal(formatQueueStatus('concurrency_limit'), 'отправится позже · лимит активных чатов');
  assert.equal(formatQueueStatus('server_restarting'), 'отправится позже · перезагрузка сервера');
  assert.equal(formatQueueStatus('node_updating'), 'отправится позже · обновление ноды');
  assert.equal(formatQueueStatus('node_offline'), 'отправится позже · нода недоступна');
  assert.equal(formatQueueStatus('starting'), 'запуск…');
  assert.equal(formatQueueStatus('unknown_code'), QUEUE_STATUS_WAIT);

  for (const label of Object.values(QUEUE_REASON_LABELS)) {
    assert.equal(label, label.toLowerCase(), `label must be lowercase: ${label}`);
    assert.ok(!/[()]/.test(label), `label must not contain parens: ${label}`);
  }

  // Deferred queue supports custom first-wave reason (e.g. compacting)
  const deferred = describeDeferredQueue([msg('a', 'hi'), msg('b', 'more', false)], { reason: 'compacting' });
  assert.deepEqual(
    deferred.map((r) => r.statusLabel),
    ['отправится позже · сжатие контекста', QUEUE_STATUS_TOGETHER]
  );

  // Server queue with failed first item promotes first live item to show the wait reason
  const serverItems = [
    { id: 'err1', text: 'boom', error: 'нода недоступна', createdAt: 1 },
    { id: 'q1', text: 'first live', reason: 'concurrency_limit', createdAt: 2 },
    { id: 'q2', text: 'second live', reason: 'queued_behind', createdAt: 3 },
    { id: 'q3', text: 'third live', reason: 'queued_behind', createdAt: 4 },
  ];
  assert.deepEqual(
    describeServerQueue(serverItems).map((r) => [r.item.id, r.statusLabel]),
    [
      ['err1', 'нода недоступна'],
      ['q1', 'отправится позже · лимит активных чатов'],
      ['q2', `${QUEUE_STATUS_MORE_LATER} · 2`],
      ['q3', `${QUEUE_STATUS_MORE_LATER} · 3`],
    ]
  );
});

test('chatOrchestrator reports accurate queue reasons across chat_busy, compacting, concurrency_limit, server_restarting, node_updating, node_offline, starting, and queued_behind', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-qreason-'));
  const db = createAmadeusDb({ dbPath: path.join(tmpDir, 'amadeus.db') });
  const eventBus = createEventBus({ pingIntervalMs: 60_000 });
  const owner = '1001';
  const broadcastEvents = [];
  const origBroadcast = eventBus.broadcast.bind(eventBus);
  eventBus.broadcast = (own, event, payload) => {
    broadcastEvents.push({ own, event, payload });
    return origBroadcast(own, event, payload);
  };

  let turnGate = null;
  let reserveGate = null;
  let startedCount = 0;
  const makeEngine = (name) => ({
    name,
    maxConcurrency: 1,
    async runTurn({ onStatus }) {
      startedCount += 1;
      onStatus?.('думаю…');
      if (turnGate) await turnGate.promise;
      return { status: 'complete', text: 'ok', threadId: `${name}_thr` };
    },
    abortTurn() {},
  });

  const agyEngine = {
    ...makeEngine('agy'),
    async reserveTurn(controller, work) {
      if (reserveGate) await reserveGate.promise;
      return work({ slot: null, controller });
    },
  };
  const codexEngine = makeEngine('codex');

  let nodeBlocked = false;
  let nodePhase = 'idle';
  let nodeOnline = true;
  let updatesOnChange = null;
  const nodes = {
    resolve(session) {
      return session.engine === 'agy' ? agyEngine : codexEngine;
    },
    lookup() {
      return { id: 'nd2', online: nodeOnline, engines: ['codex', 'agy'] };
    },
    inspect(own, id) {
      return { id, online: id === 'nd1' ? true : nodeOnline, engines: ['codex', 'agy'] };
    },
    checkWorkspace() {},
    agyCeiling() { return 1; },
    access: {
      concurrency: () => ({ personal: 1, shared: 0 }),
      onLimitChange() {},
    },
    updates: {
      blocked: (id) => id === 'nd2' && nodeBlocked,
      status: (id) => ({ id, phase: id === 'nd2' ? nodePhase : 'idle' }),
      bind(_pool, onChange) { updatesOnChange = onChange; },
    },
    onLinkChange() {},
  };

  const orch = createChatOrchestrator({
    db,
    codexEngine,
    agyEngine,
    eventBus,
    telegramBridge: {
      startTurnFeedback: () => null,
      mirrorMessageAsync: async () => {},
    },
    mediaStore: { getForOwner: () => null },
    storageArtifacts: {},
    pcWorkspaceProxy: null,
    adminService: {
      isAdmin: () => true,
      hasAgyAccess: () => true,
      hasCodexAccess: () => true,
      getRights: () => ({ exec: false }),
    },
    userBase: path.join(tmpDir, 'users'),
    nodes,
  });

  try {
    const s1 = db.createSession(owner, { engine: 'agy', title: 'chat 1', nodeId: 'nd1' });
    const s2 = db.createSession(owner, { engine: 'agy', title: 'chat 2', nodeId: 'nd1' });
    const sRemote = db.createSession(owner, { engine: 'codex', title: 'remote chat', nodeId: 'nd2' });

    // 0. While agy reserveTurn holds the claimed slot before beginTurn runs -> starting
    reserveGate = Promise.withResolvers();
    turnGate = Promise.withResolvers();
    orch.startTurn({ sessionKey: s1.key, owner, text: 'work in s1', origin: { source: 'web' } });
    assert.deepEqual(orch.queuedTurns.list(s1.key, owner).map((x) => x.reason), ['starting']);

    // Release reserveGate so s1 starts executing
    reserveGate.resolve();
    reserveGate = null;
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !orch.getActiveRun(s1.key)) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(orch.getActiveRun(s1.key), 's1 should have active run');

    // 1. Enqueue turns in s1 -> chat_busy on 1st, queued_behind on 2nd
    orch.startTurn({ sessionKey: s1.key, owner, text: 'follow-up 1', origin: { source: 'web' } });
    orch.startTurn({ sessionKey: s1.key, owner, text: 'follow-up 2', origin: { source: 'web' } });
    assert.deepEqual(orch.queuedTurns.list(s1.key, owner).map((x) => x.reason), ['chat_busy', 'queued_behind']);

    // 2. If active run in s1 is compacting -> compacting
    orch.getActiveRun(s1.key).status = 'сжатие контекста…';
    assert.equal(orch.queuedTurns.list(s1.key, owner)[0].reason, 'compacting');
    orch.getActiveRun(s1.key).status = 'думаю…';

    // 3. Enqueue a turn in s2 (another chat on same engine/node) -> concurrency_limit
    orch.startTurn({ sessionKey: s2.key, owner, text: 'waiting for slot', origin: { source: 'web' } });
    assert.deepEqual(orch.queuedTurns.list(s2.key, owner).map((x) => x.reason), ['concurrency_limit']);

    // 4. Switch server to draining -> both s1 and s2 report server_restarting and broadcast queue_changed
    broadcastEvents.length = 0;
    orch.setDraining(true);
    assert.equal(orch.queuedTurns.list(s1.key, owner)[0].reason, 'server_restarting');
    assert.equal(orch.queuedTurns.list(s2.key, owner)[0].reason, 'server_restarting');
    const changedKeys = new Set(
      broadcastEvents.filter((e) => e.event === 'sessions' && e.payload?.action === 'queue_changed').map((e) => e.payload.sessionKey)
    );
    assert.ok(changedKeys.has(s1.key) && changedKeys.has(s2.key), 'setDraining must broadcast queue_changed for waiting chats');
    orch.setDraining(false);
    assert.equal(orch.queuedTurns.list(s2.key, owner)[0].reason, 'concurrency_limit');

    // 5. Remote node updating -> node_updating, then offline -> node_offline
    nodeBlocked = true;
    nodePhase = 'draining';
    orch.startTurn({ sessionKey: sRemote.key, owner, text: 'remote task', origin: { source: 'web' } });
    assert.equal(orch.queuedTurns.list(sRemote.key, owner)[0].reason, 'node_updating');

    broadcastEvents.length = 0;
    nodePhase = 'offline';
    nodeOnline = false;
    updatesOnChange?.('nd2', 'offline');
    assert.equal(orch.queuedTurns.list(sRemote.key, owner)[0].reason, 'node_offline');
    assert.ok(
      broadcastEvents.some((e) => e.event === 'sessions' && e.payload?.action === 'queue_changed' && e.payload.sessionKey === sRemote.key),
      'node update phase change must broadcast queue_changed'
    );

    // Cleanup queued turns and finish active run
    orch.queuedTurns.discard(s1.key, owner);
    orch.queuedTurns.discard(s2.key, owner);
    orch.queuedTurns.discard(sRemote.key, owner);
    turnGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(startedCount, 1);
  } finally {
    orch.queuedTurns.stop();
    eventBus.close?.();
    db.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
