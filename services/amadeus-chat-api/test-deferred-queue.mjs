import assert from 'node:assert/strict';
import test from 'node:test';
import {
  QUEUE_STATUS_MORE_LATER,
  QUEUE_STATUS_TOGETHER,
  QUEUE_STATUS_WAIT,
  describeDeferredQueue,
  removeDeferredItem,
  takeNextDeferredWave,
  toggleDeferredItemMode,
} from './public/modules/deferred-queue.js';

const msg = (id, text, separate = false) => ({ id, text, separate, createdAt: 1 });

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
