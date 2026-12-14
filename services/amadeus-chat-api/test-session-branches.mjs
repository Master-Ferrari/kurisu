import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BRANCH_DEFAULT_LIMIT,
  formatBranchFooterRow,
  getBranchLimit,
  groupBranches,
  nextBranchLimit,
  paginateBranchChildren,
} from './public/modules/session-branches.js';

function makeChildren(count, makeExtra = () => ({})) {
  return Array.from({ length: count }, (_, i) => ({
    key: `c-${i + 1}`,
    parentKey: 'root',
    unread: false,
    ...makeExtra(i),
  }));
}

test('nextBranchLimit progresses 2 -> 5 -> 8 -> 18 -> 28 -> 38', () => {
  assert.equal(BRANCH_DEFAULT_LIMIT, 2);
  assert.equal(nextBranchLimit(2), 5);
  assert.equal(nextBranchLimit(5), 8);
  assert.equal(nextBranchLimit(8), 18);
  assert.equal(nextBranchLimit(18), 28);
  assert.equal(nextBranchLimit(28), 38);

  assert.equal(getBranchLimit('root', {}), 2);
  assert.equal(getBranchLimit('root', { root: 1 }), 2);
  assert.equal(getBranchLimit('root', { root: 5 }), 5);
  assert.equal(getBranchLimit('root', { root: 18 }), 18);
});

test('paginateBranchChildren enforces limits, surfaces hot items, and tracks collapse state', () => {
  const two = makeChildren(2, () => ({ unread: true, lastTurnStatus: 'complete' }));
  const pTwo = paginateBranchChildren(two, { limit: 2 });
  assert.equal(pTwo.visible.length, 2);
  assert.equal(pTwo.hiddenCount, 0);
  assert.equal(pTwo.canCollapse, false);
  assert.equal(pTwo.nextLimit, null);

  const many = makeChildren(27, (i) => ({
    unread: i !== 6 && i !== 20 && i !== 23,
    lastTurnStatus: 'complete',
    hot: i === 2,
  }));

  // Step 0: limit 2 -> includes hot item (index 2) + top 1 non-hot (index 0) = 2 rows, 25 hidden
  const s0 = paginateBranchChildren(many, { limit: 2, isHot: (c) => c.hot });
  assert.deepEqual(s0.visible.map((c) => c.key), ['c-1', 'c-3']);
  assert.equal(s0.hiddenCount, 25);
  assert.equal(s0.hiddenUnread, 22);
  assert.equal(s0.hiddenHasCompleteUnread, true);
  assert.equal(s0.canCollapse, false);
  assert.equal(s0.nextLimit, 5);

  // Step 1: limit 5 -> 5 visible, 22 hidden, canCollapse = true, next = 8
  const s1 = paginateBranchChildren(many, { limit: 5, isHot: (c) => c.hot });
  assert.equal(s1.visible.length, 5);
  assert.equal(s1.hiddenCount, 22);
  assert.equal(s1.canCollapse, true);
  assert.equal(s1.nextLimit, 8);

  // Step 2: limit 8 -> 8 visible, 19 hidden, next = 18
  const s2 = paginateBranchChildren(many, { limit: 8, isHot: (c) => c.hot });
  assert.equal(s2.visible.length, 8);
  assert.equal(s2.hiddenCount, 19);
  assert.equal(s2.nextLimit, 18);

  // Step 3: limit 18 -> 18 visible, 9 hidden, next = 28
  const s3 = paginateBranchChildren(many, { limit: 18, isHot: (c) => c.hot });
  assert.equal(s3.visible.length, 18);
  assert.equal(s3.hiddenCount, 9);
  assert.equal(s3.nextLimit, 28);

  // Step 4: limit 28 -> all 27 visible, 0 hidden, canCollapse = true, next = null
  const s4 = paginateBranchChildren(many, { limit: 28, isHot: (c) => c.hot });
  assert.equal(s4.visible.length, 27);
  assert.equal(s4.hiddenCount, 0);
  assert.equal(s4.canCollapse, true);
  assert.equal(s4.nextLimit, null);

  // More hot items than limit: all hot items still surface
  const hotHeavy = makeChildren(6, (i) => ({ hot: i < 4 }));
  const sh = paginateBranchChildren(hotHeavy, { limit: 2, isHot: (c) => c.hot });
  assert.equal(sh.visible.length, 4);
  assert.equal(sh.hiddenCount, 2);
});

test('formatBranchFooterRow handles initial, intermediate, fully expanded, and narrow widths', () => {
  assert.equal(formatBranchFooterRow({ hiddenCount: 0, canCollapse: false }), null);

  // Initial (limit 2): only "(▸ ещё 25) · ● 22"
  const init = formatBranchFooterRow({
    hiddenCount: 25,
    canCollapse: false,
    hiddenUnread: 22,
    hiddenHasCompleteUnread: true,
    maxWidth: 34,
  });
  assert.equal(init.moreText, '[▸ ещё 25]');
  assert.equal(init.collapseText, null);
  assert.equal(init.showUnread, true);
  assert.equal(init.hiddenUnread, 22);
  assert.equal(init.unreadColor, 'green');

  // Intermediate (limit 5): both buttons on one row + unread
  const mid = formatBranchFooterRow({
    hiddenCount: 22,
    canCollapse: true,
    hiddenUnread: 19,
    hiddenHasCompleteUnread: true,
    maxWidth: 34,
  });
  assert.equal(mid.moreText, '[▸ ещё 22]');
  assert.equal(mid.collapseText, '[▴ скрыть]');
  assert.equal(mid.showUnread, true);
  assert.equal(mid.hiddenUnread, 19);

  // Narrow intermediate drops "ещё" first to keep "(▴ скрыть) · ● 19"
  const midNarrow = formatBranchFooterRow({
    hiddenCount: 22,
    canCollapse: true,
    hiddenUnread: 19,
    hiddenHasCompleteUnread: true,
    maxWidth: 25,
  });
  assert.equal(midNarrow.moreText, '[▸ 22]');
  assert.equal(midNarrow.collapseText, '[▴ скрыть]');
  assert.equal(midNarrow.showUnread, true);

  // Status ● 19 has priority over full "скрыть": shrinks to "(▸ 22) (▴) · ● 19" before dropping status
  const midKeepStatus = formatBranchFooterRow({
    hiddenCount: 22,
    canCollapse: true,
    hiddenUnread: 19,
    hiddenHasCompleteUnread: true,
    maxWidth: 20,
  });
  assert.equal(midKeepStatus.moreText, '[▸ 22]');
  assert.equal(midKeepStatus.collapseText, '[▴]');
  assert.equal(midKeepStatus.showUnread, true);

  // Status drops only when even minimal "(▸ 22) (▴) · ● 19" (17 cells) cannot fit
  const midTiny = formatBranchFooterRow({
    hiddenCount: 22,
    canCollapse: true,
    hiddenUnread: 19,
    hiddenHasCompleteUnread: true,
    maxWidth: 16,
  });
  assert.equal(midTiny.moreText, '[▸ 22]');
  assert.equal(midTiny.collapseText, '[▴]');
  assert.equal(midTiny.showUnread, false);

  // Initial single button keeps status by shrinking to "(▸ 25) · ● 22" first
  const initKeepStatus = formatBranchFooterRow({
    hiddenCount: 25,
    canCollapse: false,
    hiddenUnread: 22,
    hiddenHasCompleteUnread: true,
    maxWidth: 13,
  });
  assert.equal(initKeepStatus.moreText, '[▸ 25]');
  assert.equal(initKeepStatus.showUnread, true);

  const initDropStatus = formatBranchFooterRow({
    hiddenCount: 25,
    canCollapse: false,
    hiddenUnread: 22,
    hiddenHasCompleteUnread: true,
    maxWidth: 12,
  });
  assert.equal(initDropStatus.moreText, '[▸ 25]');
  assert.equal(initDropStatus.showUnread, false);

  // Fully expanded: only "(▴ скрыть)" at the bottom
  const full = formatBranchFooterRow({
    hiddenCount: 0,
    canCollapse: true,
    maxWidth: 20,
  });
  assert.equal(full.moreText, null);
  assert.equal(full.collapseText, '[▴ скрыть]');
  assert.equal(full.showUnread, false);
});

test('groupBranches still groups children under root in priority order', () => {
  const branches = groupBranches([
    { key: 'r1', parentKey: '' },
    { key: 'c1', parentKey: 'r1' },
    { key: 'c2', parentKey: 'r1' },
    { key: 'r2', parentKey: '' },
  ]);
  assert.deepEqual([...branches.keys()], ['r1', 'r2']);
  assert.deepEqual(branches.get('r1').children.map((c) => c.key), ['c1', 'c2']);
  assert.deepEqual(branches.get('r2').children, []);
});
