import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyIndicatorTick,
  createDrawScheduler,
  createHeaderTimerManager,
  createPerfTracer,
} from './public/modules/draw-scheduler.js';

function createFakeRaf() {
  let nextId = 1;
  const queue = new Map();
  return {
    requestFrame(fn) {
      const id = nextId++;
      queue.set(id, fn);
      return id;
    },
    cancelFrame(id) {
      queue.delete(id);
    },
    pendingCount() {
      return queue.size;
    },
    flushOne() {
      const entries = [...queue.entries()];
      queue.clear();
      for (const [, fn] of entries) fn(performance.now());
    },
  };
}

test('createDrawScheduler coalesces indicator requests within one frame and keeps broadest scope', () => {
  const raf = createFakeRaf();
  const draws = [];
  const indicators = [];
  const sched = createDrawScheduler({
    runDraw: (reason) => draws.push(reason),
    runIndicators: (scopes) => {
      indicators.push({ ...scopes });
      return { changed: true, fallback: false };
    },
    requestFrame: raf.requestFrame,
    cancelFrame: raf.cancelFrame,
  });

  sched.requestDraw('blink');
  sched.requestDraw('eq');
  assert.equal(raf.pendingCount(), 1);
  raf.flushOne();
  assert.equal(draws.length, 0);
  assert.equal(indicators.length, 1);
  assert.deepEqual(indicators[0], { blink: true, eq: true, header: false, content: false, geometry: false });

  sched.requestDraw('blink');
  sched.requestDraw('content');
  sched.requestDraw('geometry');
  assert.equal(raf.pendingCount(), 1);
  raf.flushOne();
  assert.deepEqual(draws, ['geometry']);
});

test('createDrawScheduler defers requests made during render to the next frame', () => {
  const raf = createFakeRaf();
  const calls = [];
  let reenter = true;
  const sched = createDrawScheduler({
    runDraw: (reason) => {
      calls.push(`draw:${reason}`);
      if (reenter) {
        reenter = false;
        sched.requestDraw('blink');
      }
    },
    runIndicators: (scopes) => {
      calls.push(`ind:${scopes.blink ? 'blink' : 'other'}`);
      return { changed: true, fallback: false };
    },
    requestFrame: raf.requestFrame,
    cancelFrame: raf.cancelFrame,
  });

  sched.requestDraw('content');
  raf.flushOne();
  assert.deepEqual(calls, ['draw:content']);
  assert.equal(raf.pendingCount(), 1);

  raf.flushOne();
  assert.deepEqual(calls, ['draw:content', 'ind:blink']);
  assert.equal(raf.pendingCount(), 0);
});

test('createDrawScheduler keeps drawSync synchronous and cancels redundant queued rAF', () => {
  const raf = createFakeRaf();
  const calls = [];
  const sched = createDrawScheduler({
    runDraw: (reason) => calls.push(`draw:${reason}`),
    runIndicators: () => {
      calls.push('ind');
      return { changed: true, fallback: false };
    },
    requestFrame: raf.requestFrame,
    cancelFrame: raf.cancelFrame,
  });

  sched.requestDraw('blink');
  assert.equal(raf.pendingCount(), 1);
  sched.drawSync('sync');
  assert.equal(raf.pendingCount(), 0);
  assert.deepEqual(calls, ['draw:sync']);
});

test('createDrawScheduler falls back to full draw when indicator fast-path requests fallback', () => {
  const raf = createFakeRaf();
  const draws = [];
  const sched = createDrawScheduler({
    runDraw: (reason) => draws.push(reason),
    runIndicators: () => ({ changed: false, fallback: 'content' }),
    requestFrame: raf.requestFrame,
    cancelFrame: raf.cancelFrame,
  });

  sched.requestDraw('header');
  raf.flushOne();
  assert.deepEqual(draws, ['content']);
});

test('createHeaderTimerManager avoids rescheduling when working sessions and dueAt are unchanged', () => {
  let setCalls = 0;
  let clearCalls = 0;
  let nextId = 1;
  const timers = new Map();
  const mgr = createHeaderTimerManager({
    setTimer: (fn, ms) => {
      setCalls++;
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => {
      clearCalls++;
      timers.delete(id);
    },
  });

  const now = 10_000;
  assert.equal(mgr.sync({ active: true, workingKeys: new Set(['s1']), dueAt: 15_000, now }), true);
  assert.equal(setCalls, 1);
  assert.equal(clearCalls, 0);

  // Repeated sync with same keys & nearly identical dueAt does not recreate timer
  assert.equal(mgr.sync({ active: true, workingKeys: new Set(['s1']), dueAt: 15_020, now: 10_110 }), false);
  assert.equal(setCalls, 1);
  assert.equal(clearCalls, 0);

  // Different session set forces reschedule
  assert.equal(mgr.sync({ active: true, workingKeys: new Set(['s1', 's2']), dueAt: 15_000, now: 10_200 }), true);
  assert.equal(setCalls, 2);
  assert.equal(clearCalls, 1);

  // Becoming inactive clears timer
  assert.equal(mgr.sync({ active: false, workingKeys: new Set(['s1', 's2']), dueAt: 15_000, now: 10_300 }), false);
  assert.equal(clearCalls, 2);
  assert.equal(mgr.isScheduled(), false);
});

test('applyIndicatorTick patches indicators in-place and skips when nothing changed', () => {
  function makeMockView(items) {
    const map = new Map(items.map((it, idx) => [it.id, idx]));
    const patchedCalls = [];
    return {
      items: items.map((it) => ({ ...it })),
      _itemIndexById: map,
      nodes: new Map(),
      patchedCalls,
      patchItems(patches) {
        patchedCalls.push(patches);
        let changed = false;
        for (const p of patches) {
          const idx = map.get(p.id);
          if (idx === undefined) return { patched: false, changed: false };
          const cur = this.items[idx];
          if (p.text !== undefined && p.text !== cur.text) {
            cur.text = p.text;
            changed = true;
          }
          if (p.runs !== undefined) {
            const prevJson = JSON.stringify(cur.runs);
            const nextJson = JSON.stringify(p.runs);
            if (prevJson !== nextJson) {
              cur.runs = p.runs;
              changed = true;
            }
          }
          if (p.color !== undefined && p.color !== cur.color) {
            cur.color = p.color;
            changed = true;
          }
        }
        return { patched: true, changed };
      },
    };
  }

  const sessView = makeMockView([
    { id: 'sdot-s1', type: 'rich', x: 1, y: 0, width: 2, runs: [{ text: '● ', color: '#ffaa00' }] },
    {
      id: 'smeta-s1',
      type: 'rich',
      x: 15,
      y: 0,
      width: 5,
      runs: [{ text: '   5s', color: '#ffaa00' }],
      _elapsedMeta: { runStart: Date.now() - 5000, dateColW: 5, prefix: '' },
    },
  ]);
  const msgView = makeMockView([
    {
      id: 'mlst-0-0',
      type: 'text',
      x: 3,
      y: 2,
      width: 40,
      text: '⠋ ожидание ответа. · 5s',
      color: '#ffaa00',
      _liveMeta: {
        kind: 'liveStatus',
        idx: 0,
        startedAt: Date.now() - 5000,
        baseStatus: '',
        hasStreamingText: false,
        bodyW: 40,
        lineCount: 1,
      },
    },
  ]);
  const pView = makeMockView([
    {
      id: 'lbl-chat-context',
      type: 'text',
      x: 20,
      y: 1,
      width: 6,
      text: '12% · ',
      color: '#aaa',
      _headerCtxMeta: { availWidth: 40, titleWidth: 10, readOnly: false },
    },
  ]);
  pView.nodes.set('scroll-messages', {
    item: { id: 'scroll-messages', liveIndicatorIds: ['mlst-0-0'] },
    view: msgView,
  });
  const rootFrame = makeMockView([
    { id: 'st-audio-eq', type: 'text', x: 10, y: 30, width: 2, text: '▁▂', color: '#ffaa00' },
  ]);
  rootFrame.nodes.set('scroll-sessions', { item: { id: 'scroll-sessions' }, view: sessView });

  const pane = {
    paneId: '0',
    rightView: 'chat',
    activeKey: 's1',
    streamingRunId: 'run-1',
    loadingHistory: false,
    loadingSessions: false,
  };
  const state = {
    screen: 'main',
    rightView: 'chat',
    activeKey: 's1',
    midiWanted: true,
    midiPlaying: true,
    audioEq: '▃▅',
    animFrame: 4,
    blinkOn: false,
    sessions: [{ key: 's1', hasActiveRun: true }],
  };

  const res = applyIndicatorTick({
    scopes: { blink: true, eq: true, header: true, content: false, geometry: false },
    state,
    panes: new Map([['0', pane]]),
    frame: rootFrame,
    paneView: () => pView,
    PALETTE: { amber: '#ffaa00', foreground: '#fff', dim: '#666', muted: '#999' },
    BRAILLE_SPINNER: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴'],
    TYPING_DOTS: ['', '.', '..', '...'],
    speechPlayer: { processing: false, key: '' },
    isSessionWorking: (s) => Boolean(s.hasActiveRun),
    sessionHasQuestion: () => false,
    sessionIndicator: (_s, { blinkOn }) => ({ text: blinkOn ? '●' : '○', color: '#ffaa00' }),
    branchDrag: { targetKey: '' },
    sampleAudioEq: () => '▃▅',
    formatElapsed: () => '5s',
    formatElapsedCompact: () => '5s',
    formatHeaderContext: () => ({ text: '14% · ', width: 6, color: '#bbb' }),
    headerContext: { get: () => ({ pct: 14 }) },
    activeSession: () => state.sessions[0],
    isSelfChatActive: () => false,
    editingLayout: false,
    textWidth: (s) => [...String(s)].length,
    wrapWords: (s) => [String(s)],
  });

  assert.equal(res.fallback, false);
  assert.equal(res.changed, true);
  assert.equal(rootFrame.items[0].text, '▃▅');
  assert.equal(sessView.items[0].runs[0].text, '○ ');
  assert.equal(msgView.items[0].text, '⠼ ожидание ответа. · 5s');
  assert.equal(pView.items[0].text, '14% · ');

  // Second identical tick should detect zero changes
  const res2 = applyIndicatorTick({
    scopes: { blink: true, eq: true, header: true, content: false, geometry: false },
    state,
    panes: new Map([['0', pane]]),
    frame: rootFrame,
    paneView: () => pView,
    PALETTE: { amber: '#ffaa00', foreground: '#fff', dim: '#666', muted: '#999' },
    BRAILLE_SPINNER: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴'],
    TYPING_DOTS: ['', '.', '..', '...'],
    speechPlayer: { processing: false, key: '' },
    isSessionWorking: (s) => Boolean(s.hasActiveRun),
    sessionHasQuestion: () => false,
    sessionIndicator: (_s, { blinkOn }) => ({ text: blinkOn ? '●' : '○', color: '#ffaa00' }),
    branchDrag: { targetKey: '' },
    sampleAudioEq: () => '▃▅',
    formatElapsed: () => '5s',
    formatElapsedCompact: () => '5s',
    formatHeaderContext: () => ({ text: '14% · ', width: 6, color: '#bbb' }),
    headerContext: { get: () => ({ pct: 14 }) },
    activeSession: () => state.sessions[0],
    isSelfChatActive: () => false,
    editingLayout: false,
    textWidth: (s) => [...String(s)].length,
    wrapWords: (s) => [String(s)],
  });
  assert.equal(res2.fallback, false);
  assert.equal(res2.changed, false);

  // Waiting-only session (hasActiveRun: false, activeWaitsCount: 1) also blinks in-place
  const waitView = makeMockView([
    { id: 'sdot-w1', runs: [{ text: '● ', color: '#ffaa00' }] },
  ]);
  const waitRootFrame = {
    nodes: new Map([['scroll-sessions', { view: waitView }]]),
    items: [],
    patchItems: () => ({ patched: true, changed: false }),
  };
  const waitState = {
    screen: 'main',
    rightView: 'chat',
    activeKey: 'other',
    midiWanted: false,
    midiPlaying: false,
    animFrame: 4,
    blinkOn: false,
    sessions: [{ key: 'w1', hasActiveRun: false, activeWaitsCount: 1, unread: true, lastTurnStatus: 'complete' }],
  };
  const resWait = applyIndicatorTick({
    scopes: { blink: true, eq: false, header: false, content: false, geometry: false },
    state: waitState,
    panes: new Map(),
    frame: waitRootFrame,
    paneView: () => null,
    PALETTE: { amber: '#ffaa00', amberDim: '#8a6f42', foreground: '#fff', dim: '#666', muted: '#999' },
    BRAILLE_SPINNER: ['⠋', '⠙'],
    TYPING_DOTS: ['', '.'],
    speechPlayer: { processing: false, key: '' },
    isSessionWorking: (s) => Boolean(s.hasActiveRun),
    isSessionWaiting: (s) => Number(s.activeWaitsCount || 0) > 0,
    sessionHasQuestion: () => false,
    sessionIndicator: (_s, { isWorking, isWaiting, blinkOn }) =>
      isWorking || isWaiting
        ? (blinkOn ? { text: '●', color: '#ffaa00' } : { text: '○', color: '#8a6f42' })
        : { text: '●', color: '#00ff00' },
    branchDrag: { targetKey: '' },
    sampleAudioEq: () => '',
    formatElapsed: () => '',
    formatElapsedCompact: () => '',
    formatHeaderContext: () => null,
    headerContext: { get: () => null },
    activeSession: () => null,
    isSelfChatActive: () => false,
    editingLayout: false,
    textWidth: (s) => [...String(s)].length,
    wrapWords: (s) => [String(s)],
  });
  assert.equal(resWait.fallback, false);
  assert.equal(resWait.changed, true);
  assert.equal(waitView.items[0].runs[0].text, '○ ');
  assert.equal(waitView.items[0].runs[0].color, '#8a6f42');

  // Branch drag target indicator uses a bold amber arrow
  const resDrag = applyIndicatorTick({
    scopes: { blink: true, eq: false, header: false, content: false, geometry: false },
    state: waitState,
    panes: new Map(),
    frame: waitRootFrame,
    paneView: () => null,
    PALETTE: { amber: '#ffaa00', amberDim: '#8a6f42', foreground: '#fff', dim: '#666', muted: '#999' },
    BRAILLE_SPINNER: ['⠋', '⠙'],
    TYPING_DOTS: ['', '.'],
    speechPlayer: { processing: false, key: '' },
    isSessionWorking: (s) => Boolean(s.hasActiveRun),
    isSessionWaiting: (s) => Number(s.activeWaitsCount || 0) > 0,
    sessionHasQuestion: () => false,
    sessionIndicator: () => ({ text: '●', color: '#ffaa00' }),
    branchDrag: { targetKey: 'w1' },
    sampleAudioEq: () => '',
    formatElapsed: () => '',
    formatElapsedCompact: () => '',
    formatHeaderContext: () => null,
    headerContext: { get: () => null },
    activeSession: () => null,
    isSelfChatActive: () => false,
    editingLayout: false,
    textWidth: (s) => [...String(s)].length,
    wrapWords: (s) => [String(s)],
  });
  assert.equal(resDrag.fallback, false);
  assert.equal(resDrag.changed, true);
  assert.equal(waitView.items[0].runs[0].text, '→ ');
  assert.equal(waitView.items[0].runs[0].color, '#ffaa00');
  assert.equal(waitView.items[0].runs[0].bold, true);
});

test('createPerfTracer records numeric stages and resets cleanly', () => {
  const tracer = createPerfTracer({ marks: false });
  const sp = tracer.begin('buildMessageItems');
  tracer.end(sp, { messages: 42, rows: 300 });
  tracer.counters.fullDraws += 1;
  tracer.recordSample({ type: 'draw', reason: 'sync', ms: 4.2, messages: 42, rows: 300, panes: 1 });

  const sum = tracer.summary();
  assert.equal(sum.counters.fullDraws, 1);
  assert.equal(sum.stages.buildMessageItems.count, 1);
  assert.equal(sum.recentSamples.length, 1);

  tracer.reset();
  const after = tracer.summary();
  assert.equal(after.counters.fullDraws, 0);
  assert.equal(Object.keys(after.stages).length, 0);
  assert.equal(after.recentSamples.length, 0);
});
