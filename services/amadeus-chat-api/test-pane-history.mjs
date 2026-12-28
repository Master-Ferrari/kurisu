import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_PANE_HISTORY_ENTRIES, PaneHistory } from './public/modules/pane-history.js';

test('basic visit, move back/forward, and duplicate suppression remain backward compatible', () => {
  const history = new PaneHistory();
  assert.equal(history.current, null);
  assert.equal(history.move('back'), null);
  assert.equal(history.move('forward'), null);
  assert.equal(history.move('sideways'), null);

  // Empty starting chat view has no entry
  history.visit('chat', null);
  history.visit('chat', '');
  assert.equal(history.current, null);
  assert.deepEqual(history.back, []);

  history.visit('chat', 'c1');
  history.visit('storage');
  history.visit('chat', 'c2');
  history.visit('chat', 'c2'); // no-op duplicate
  assert.deepEqual(history.current, { view: 'chat', key: 'c2' });
  assert.deepEqual(history.back, [
    { view: 'chat', key: 'c1' },
    { view: 'storage', key: null },
  ]);
  assert.deepEqual(history.forward, []);

  assert.deepEqual(history.move('back'), { view: 'storage', key: null });
  assert.deepEqual(history.forward, [{ view: 'chat', key: 'c2' }]);

  // Re-visiting current keeps forward intact
  history.visit('storage');
  assert.deepEqual(history.forward, [{ view: 'chat', key: 'c2' }]);

  assert.deepEqual(history.move('back'), { view: 'chat', key: 'c1' });
  assert.equal(history.move('back'), null);
  assert.deepEqual(history.forward, [
    { view: 'chat', key: 'c2' },
    { view: 'storage', key: null },
  ]);

  assert.deepEqual(history.move('forward'), { view: 'storage', key: null });
  // Visiting a new view clears forward
  history.visit('artifacts');
  assert.deepEqual(history.current, { view: 'artifacts', key: null });
  assert.deepEqual(history.forward, []);
  assert.deepEqual(history.back, [
    { view: 'chat', key: 'c1' },
    { view: 'storage', key: null },
  ]);

  // Visiting empty chat clears current and pushes previous entry onto back
  history.visit('chat', null);
  assert.equal(history.current, null);
  assert.deepEqual(history.back.at(-1), { view: 'artifacts', key: null });
  assert.deepEqual(history.move('back'), { view: 'artifacts', key: null });
  assert.deepEqual(history.forward, []);
});

test('forgetChat removes chat entries, collapses adjacent duplicates, and ignores non-chat views', () => {
  const history = new PaneHistory();
  history.visit('chat', 'a');
  history.visit('chat', 'b');
  history.visit('chat', 'a');
  history.visit('storage');
  history.visit('chat', 'b');
  history.visit('console');
  history.move('back'); // current = b, forward = [console]
  history.move('back'); // current = storage, forward = [console, b]

  history.forgetChat('b');
  assert.deepEqual(history.current, { view: 'storage', key: null });
  assert.deepEqual(history.back, [{ view: 'chat', key: 'a' }]);
  assert.deepEqual(history.forward, [{ view: 'console', key: null }]);

  // Forgetting current chat sets current to null without losing stacks
  history.move('back'); // current = a, back = [], forward = [console, storage]
  history.forgetChat('a');
  assert.equal(history.current, null);
  assert.deepEqual(history.back, []);
  assert.deepEqual(history.forward, [
    { view: 'console', key: null },
    { view: 'storage', key: null },
  ]);

  // Passing null/empty key does not wipe non-chat views
  history.move('forward'); // current = storage
  history.forgetChat(null);
  history.forgetChat('');
  assert.deepEqual(history.current, { view: 'storage', key: null });
  assert.deepEqual(history.forward, [{ view: 'console', key: null }]);
});

test('serialize and restore perform full JSON roundtrip across chats and system views', () => {
  const original = new PaneHistory();
  original.visit('chat', 'chat-1');
  original.visit('storage', 'stray-key-ignored');
  original.visit('artifacts');
  original.visit('console');
  original.visit('chat', 'chat-2');
  original.move('back'); // current = console, forward = [chat-2]
  original.move('back'); // current = artifacts, forward = [chat-2, console]

  const snapshot = original.serialize();
  assert.deepEqual(snapshot, {
    back: [
      { view: 'chat', key: 'chat-1' },
      { view: 'storage', key: null },
    ],
    forward: [
      { view: 'chat', key: 'chat-2' },
      { view: 'console', key: null },
    ],
    current: { view: 'artifacts', key: null },
  });

  // Mutating snapshot must not affect original
  snapshot.current.view = 'mutated';
  snapshot.back.push({ view: 'plugins', key: null });
  assert.deepEqual(original.current, { view: 'artifacts', key: null });
  assert.equal(original.back.length, 2);

  const json = JSON.stringify(original.serialize());
  const parsed = JSON.parse(json);
  const restored = new PaneHistory();
  assert.equal(restored.restore(parsed), true);
  assert.deepEqual(restored.serialize(), original.serialize());

  // Mutating parsed payload after restore must not affect restored instance
  parsed.current.view = 'tampered';
  parsed.forward[0].key = 'tampered';
  assert.deepEqual(restored.current, { view: 'artifacts', key: null });
  assert.deepEqual(restored.move('forward'), { view: 'console', key: null });
  assert.deepEqual(restored.move('forward'), { view: 'chat', key: 'chat-2' });
  assert.deepEqual(restored.move('back'), { view: 'console', key: null });
  assert.deepEqual(restored.move('back'), { view: 'artifacts', key: null });
  assert.deepEqual(restored.move('back'), { view: 'storage', key: null });
  assert.deepEqual(restored.move('back'), { view: 'chat', key: 'chat-1' });
  assert.equal(restored.move('back'), null);
});

test('restore handles corrupted, partial, empty, and duplicate payloads safely', () => {
  const history = new PaneHistory();
  history.visit('chat', 'existing');

  for (const bad of [null, undefined, 'corrupt', 42, true, [], {}]) {
    history.visit('chat', 'existing');
    assert.equal(history.restore(bad), false);
    assert.equal(history.current, null);
    assert.deepEqual(history.back, []);
    assert.deepEqual(history.forward, []);
  }

  // Only invalid entries -> returns false and resets
  assert.equal(
    history.restore({
      current: { view: 'chat', key: '' },
      back: [null, 123, 'bad', {}, { view: '' }, { view: '   ' }, { view: 'chat' }, { view: 'chat', key: '   ' }, { view: 'chat', key: 99 }],
      forward: 'not-an-array',
    }),
    false,
  );
  assert.equal(history.current, null);
  assert.deepEqual(history.back, []);
  assert.deepEqual(history.forward, []);

  // Partial payloads with only one populated field return true
  assert.equal(history.restore({ back: [{ view: 'storage', key: 'extra' }] }), true);
  assert.equal(history.current, null);
  assert.deepEqual(history.back, [{ view: 'storage', key: null }]);
  assert.deepEqual(history.forward, []);

  assert.equal(history.restore({ forward: [{ view: 'console' }] }), true);
  assert.equal(history.current, null);
  assert.deepEqual(history.back, []);
  assert.deepEqual(history.forward, [{ view: 'console', key: null }]);

  assert.equal(history.restore({ current: { view: 'chat', key: 'only-current' } }), true);
  assert.deepEqual(history.current, { view: 'chat', key: 'only-current' });
  assert.deepEqual(history.back, []);
  assert.deepEqual(history.forward, []);

  // Adjacent duplicates and boundary duplicates against current are stripped
  assert.equal(
    history.restore({
      current: { view: 'chat', key: 'c2' },
      back: [
        { view: 'chat', key: 'c1' },
        { view: 'chat', key: '' }, // dropped, making c1 adjacent to c1
        { view: 'chat', key: 'c1' },
        { view: 'storage', key: 'ignored' },
        { view: 'storage', key: null },
        { view: 'chat', key: 'c2' }, // matches current at boundary
        { view: 'chat', key: 'c2' },
      ],
      forward: [
        { view: 'artifacts' },
        null,
        { view: 'artifacts' },
        { view: 'chat', key: 'c2' }, // matches current at boundary
      ],
    }),
    true,
  );
  assert.deepEqual(history.current, { view: 'chat', key: 'c2' });
  assert.deepEqual(history.back, [
    { view: 'chat', key: 'c1' },
    { view: 'storage', key: null },
  ]);
  assert.deepEqual(history.forward, [{ view: 'artifacts', key: null }]);
});

test('MAX_PANE_HISTORY_ENTRIES caps back and forward stacks in visit, move, restore, and serialize', () => {
  assert.equal(MAX_PANE_HISTORY_ENTRIES, 100);

  const history = new PaneHistory();
  const totalVisits = MAX_PANE_HISTORY_ENTRIES + 25;
  for (let i = 1; i <= totalVisits; i++) {
    history.visit('chat', `c${i}`);
  }
  assert.deepEqual(history.current, { view: 'chat', key: `c${totalVisits}` });
  assert.equal(history.back.length, MAX_PANE_HISTORY_ENTRIES);
  assert.deepEqual(history.back[0], { view: 'chat', key: `c${totalVisits - MAX_PANE_HISTORY_ENTRIES}` });
  assert.deepEqual(history.back.at(-1), { view: 'chat', key: `c${totalVisits - 1}` });

  // Overflowing forward stack via restore + move keeps most recent forward entries
  const manyBack = Array.from({ length: MAX_PANE_HISTORY_ENTRIES + 30 }, (_, i) => ({
    view: 'chat',
    key: `b${i + 1}`,
  }));
  const manyForward = Array.from({ length: MAX_PANE_HISTORY_ENTRIES + 15 }, (_, i) => ({
    view: 'chat',
    key: `f${i + 1}`,
  }));
  assert.equal(
    history.restore({
      current: { view: 'chat', key: 'cur' },
      back: manyBack,
      forward: manyForward,
    }),
    true,
  );
  assert.equal(history.back.length, MAX_PANE_HISTORY_ENTRIES);
  assert.deepEqual(history.back[0], { view: 'chat', key: 'b31' });
  assert.deepEqual(history.back.at(-1), { view: 'chat', key: `b${MAX_PANE_HISTORY_ENTRIES + 30}` });
  assert.equal(history.forward.length, MAX_PANE_HISTORY_ENTRIES);
  assert.deepEqual(history.forward[0], { view: 'chat', key: 'f16' });
  assert.deepEqual(history.forward.at(-1), { view: 'chat', key: `f${MAX_PANE_HISTORY_ENTRIES + 15}` });

  // Moving back pushes current onto full forward stack and drops oldest forward entry (f16)
  assert.deepEqual(history.move('back'), { view: 'chat', key: `b${MAX_PANE_HISTORY_ENTRIES + 30}` });
  assert.equal(history.forward.length, MAX_PANE_HISTORY_ENTRIES);
  assert.deepEqual(history.forward[0], { view: 'chat', key: 'f17' });
  assert.deepEqual(history.forward.at(-1), { view: 'chat', key: 'cur' });

  // serialize() also enforces cap even if stacks were mutated externally
  history.back.unshift({ view: 'chat', key: 'extra-1' }, { view: 'chat', key: 'extra-2' });
  const serialized = history.serialize();
  assert.equal(serialized.back.length, MAX_PANE_HISTORY_ENTRIES);
  assert.equal(serialized.forward.length, MAX_PANE_HISTORY_ENTRIES);
});

test('prune removes invalid chats and views, collapses duplicates, and clears invalid current without shifting back', () => {
  const history = new PaneHistory();
  history.restore({
    current: { view: 'chat', key: 'c-active' },
    back: [
      { view: 'chat', key: 'a' },
      { view: 'chat', key: 'deleted-1' },
      { view: 'chat', key: 'a' },
      { view: 'console', key: null },
      { view: 'chat', key: 'c-active' },
      { view: 'chat', key: 'deleted-2' },
    ],
    forward: [
      { view: 'storage', key: null },
      { view: 'console', key: null },
      { view: 'storage', key: null },
      { view: 'chat', key: 'deleted-3' },
      { view: 'chat', key: 'c-active' },
      { view: 'console', key: null },
    ],
  });

  const checkedChats = [];
  const validChats = new Set(['a', 'c-active']);
  history.prune({
    isViewValid: (view) => view !== 'console',
    isChatValid: (key) => {
      checkedChats.push(key);
      return validChats.has(key);
    },
  });

  // isChatValid must only be called for chat entries
  assert.ok(checkedChats.every((k) => typeof k === 'string'));
  assert.deepEqual(history.current, { view: 'chat', key: 'c-active' });
  // back: [a, deleted-1, a, console, c-active, deleted-2] -> [a, a, c-active] -> [a] (c-active matches current)
  assert.deepEqual(history.back, [{ view: 'chat', key: 'a' }]);
  // forward: [storage, console, storage, deleted-3, c-active, console] -> [storage, storage, c-active] -> [storage]
  assert.deepEqual(history.forward, [{ view: 'storage', key: null }]);

  // When current is pruned, current becomes null without popping back
  history.prune({ isChatValid: (key) => key === 'a' });
  assert.equal(history.current, null);
  assert.deepEqual(history.back, [{ view: 'chat', key: 'a' }]);
  assert.deepEqual(history.forward, [{ view: 'storage', key: null }]);

  // Calling prune with no options or null is a safe no-op
  history.prune();
  history.prune(null);
  assert.equal(history.current, null);
  assert.deepEqual(history.back, [{ view: 'chat', key: 'a' }]);
  assert.deepEqual(history.forward, [{ view: 'storage', key: null }]);
});

test('reconcileCurrent aligns current with opened view without erasing back or forward', () => {
  const history = new PaneHistory();
  history.restore({
    current: { view: 'chat', key: 'c2' },
    back: [
      { view: 'chat', key: 'c1' },
      { view: 'storage', key: null },
    ],
    forward: [
      { view: 'artifacts', key: null },
      { view: 'chat', key: 'c3' },
    ],
  });

  // Matching view is a no-op
  history.reconcileCurrent('chat', 'c2');
  assert.deepEqual(history.current, { view: 'chat', key: 'c2' });
  assert.equal(history.back.length, 2);
  assert.equal(history.forward.length, 2);

  // Active chat deleted -> pruned to null -> fallback to top of back ('storage')
  history.prune({ isChatValid: (key) => key !== 'c2' });
  assert.equal(history.current, null);
  history.reconcileCurrent('storage');
  assert.deepEqual(history.current, { view: 'storage', key: null });
  assert.deepEqual(history.back, [{ view: 'chat', key: 'c1' }]);
  assert.deepEqual(history.forward, [
    { view: 'artifacts', key: null },
    { view: 'chat', key: 'c3' },
  ]);

  // Fallback to a brand-new chat keeps both back and forward intact
  history.reconcileCurrent('chat', 'c-fallback');
  assert.deepEqual(history.current, { view: 'chat', key: 'c-fallback' });
  assert.deepEqual(history.back, [{ view: 'chat', key: 'c1' }]);
  assert.deepEqual(history.forward, [
    { view: 'artifacts', key: null },
    { view: 'chat', key: 'c3' },
  ]);

  // Reconciling to top of forward pops duplicate from forward without clearing the rest
  history.reconcileCurrent('chat', 'c3');
  assert.deepEqual(history.current, { view: 'chat', key: 'c3' });
  assert.deepEqual(history.back, [{ view: 'chat', key: 'c1' }]);
  assert.deepEqual(history.forward, [{ view: 'artifacts', key: null }]);

  // Reconciling to empty chat sets current to null while preserving back/forward
  history.reconcileCurrent('chat', null);
  assert.equal(history.current, null);
  assert.deepEqual(history.back, [{ view: 'chat', key: 'c1' }]);
  assert.deepEqual(history.forward, [{ view: 'artifacts', key: null }]);
});

test('full restart lifecycle: serialize -> restore -> prune -> reconcileCurrent -> navigate', () => {
  const beforeRestart = new PaneHistory();
  beforeRestart.visit('chat', 'c1');
  beforeRestart.visit('console');
  beforeRestart.visit('chat', 'c2');
  beforeRestart.visit('chat', 'c3');
  beforeRestart.visit('artifacts');
  beforeRestart.move('back'); // current = c3, forward = [artifacts]

  const persisted = JSON.stringify(beforeRestart.serialize());

  // After client restart: c3 was deleted and console view is disabled; pane falls back to c2
  const afterRestart = new PaneHistory();
  assert.equal(afterRestart.restore(JSON.parse(persisted)), true);
  afterRestart.prune({
    isViewValid: (v) => v !== 'console',
    isChatValid: (k) => k === 'c1' || k === 'c2',
  });
  assert.equal(afterRestart.current, null);
  afterRestart.reconcileCurrent('chat', 'c2');

  assert.deepEqual(afterRestart.current, { view: 'chat', key: 'c2' });
  assert.deepEqual(afterRestart.back, [{ view: 'chat', key: 'c1' }]);
  assert.deepEqual(afterRestart.forward, [{ view: 'artifacts', key: null }]);

  assert.deepEqual(afterRestart.move('back'), { view: 'chat', key: 'c1' });
  assert.deepEqual(afterRestart.move('forward'), { view: 'chat', key: 'c2' });
  assert.deepEqual(afterRestart.move('forward'), { view: 'artifacts', key: null });
});
