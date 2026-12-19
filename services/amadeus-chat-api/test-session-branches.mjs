import test from 'node:test';
import assert from 'node:assert/strict';
import { PALETTE } from './public/modules/constants.js';
import { sessionIndicator, sortSidebarSessions } from './public/modules/formatters.js';
import { STATUS_GLYPHS, textWidth } from './public/framemono/grid.js';
import {
  BRANCH_DEFAULT_LIMIT,
  PROJECT_DEFAULT_LIMIT,
  formatBranchFooterRow,
  getBranchLimit,
  groupBranches,
  nextBranchLimit,
  nextProjectLimit,
  paginateBranchChildren,
  paginateProjectBranches,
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

test('paginateProjectBranches shares pagination, hot surfacing, and hidden unread summary with branches', () => {
  assert.equal(PROJECT_DEFAULT_LIMIT, 6);
  assert.equal(nextProjectLimit(6), 12);
  assert.equal(nextProjectLimit(12), 22);
  assert.equal(nextProjectLimit(22), 32);

  const branches = Array.from({ length: 15 }, (_, i) => ({
    root: {
      key: `r-${i + 1}`,
      unread: i >= 6 && i % 2 === 0,
      lastTurnStatus: 'complete',
    },
    children: i === 10
      ? [{ key: 'hot-child', unread: false, hot: true }]
      : i === 12
        ? [{ key: 'unread-child', unread: true, lastTurnStatus: 'complete' }]
        : [],
  }));

  // Step 0 (limit 6): branch 11 surfaces because of hot-child; remaining 9 branches hidden.
  // Hidden roots with unread: i=6,8,12,14 (4) + unread-child inside branch 13 (1) = 5 unread.
  const p0 = paginateProjectBranches(branches, { limit: 6, isHotSession: (s) => Boolean(s.hot) });
  assert.equal(p0.visible.length, 6);
  assert.equal(p0.visible.some((b) => b.root.key === 'r-11'), true);
  assert.equal(p0.hiddenCount, 9);
  assert.equal(p0.hiddenUnread, 5);
  assert.equal(p0.hiddenHasCompleteUnread, true);
  assert.equal(p0.canCollapse, false);
  assert.equal(p0.nextLimit, 12);

  // Step 1 (limit 12): 12 visible, 3 hidden, canCollapse = true, next = 22
  const p1 = paginateProjectBranches(branches, { limit: 12, isHotSession: (s) => Boolean(s.hot) });
  assert.equal(p1.visible.length, 12);
  assert.equal(p1.hiddenCount, 3);
  assert.equal(p1.canCollapse, true);
  assert.equal(p1.nextLimit, 22);

  // Step 2 (limit 22): all 15 visible, 0 hidden, canCollapse = true, next = null
  const p2 = paginateProjectBranches(branches, { limit: 22, isHotSession: (s) => Boolean(s.hot) });
  assert.equal(p2.visible.length, 15);
  assert.equal(p2.hiddenCount, 0);
  assert.equal(p2.canCollapse, true);
  assert.equal(p2.nextLimit, null);

  const footer = formatBranchFooterRow({
    hiddenCount: p1.hiddenCount,
    canCollapse: p1.canCollapse,
    hiddenUnread: p1.hiddenUnread,
    hiddenHasCompleteUnread: p1.hiddenHasCompleteUnread,
    maxWidth: 36,
    itemNoun: 'диалоги',
  });
  assert.equal(footer.moreText, '[▸ ещё 3]');
  assert.equal(footer.collapseText, '[▴ скрыть]');
  assert.equal(footer.moreLabel, 'показать ещё диалоги (скрыто 3)');
  assert.equal(footer.collapseLabel, 'скрыть диалоги');
});

test('muted subchats are excluded from hidden unread counts in branch and project footers', () => {
  const children = makeChildren(5, (i) => ({
    unread: true,
    muted: i !== 3,
    lastTurnStatus: 'complete',
  }));
  const branchPage = paginateBranchChildren(children, { limit: 2 });
  assert.equal(branchPage.hiddenCount, 3);
  assert.equal(branchPage.hiddenUnread, 1);
  assert.equal(branchPage.hiddenHasCompleteUnread, true);

  const allMutedBranch = paginateBranchChildren(
    makeChildren(4, () => ({ unread: true, muted: true, lastTurnStatus: 'complete' })),
    { limit: 2 }
  );
  assert.equal(allMutedBranch.hiddenCount, 2);
  assert.equal(allMutedBranch.hiddenUnread, 0);
  assert.equal(allMutedBranch.hiddenHasCompleteUnread, false);

  const projectBranches = Array.from({ length: 8 }, (_, i) => ({
    root: { key: `r-${i + 1}`, parentKey: '', unread: i === 6, lastTurnStatus: 'complete' },
    children: i === 7
      ? [
          { key: 'muted-child', parentKey: 'r-8', unread: true, muted: true, lastTurnStatus: 'complete' },
          { key: 'unmuted-child', parentKey: 'r-8', unread: true, muted: false, lastTurnStatus: 'error' },
        ]
      : i === 6
        ? [{ key: 'muted-only', parentKey: 'r-7', unread: true, muted: true, lastTurnStatus: 'complete' }]
        : [],
  }));
  const projPage = paginateProjectBranches(projectBranches, { limit: 6 });
  assert.equal(projPage.hiddenCount, 2);
  // Only hidden root r-7 (unread) + unmuted-child inside r-8 count; muted subchats are excluded.
  assert.equal(projPage.hiddenUnread, 2);
  assert.equal(projPage.hiddenHasCompleteUnread, true);

  const onlyMutedChildrenHidden = Array.from({ length: 7 }, (_, i) => ({
    root: { key: `m-${i + 1}`, parentKey: '', unread: false, lastTurnStatus: 'complete' },
    children: i === 6
      ? [{ key: 'mc-1', parentKey: 'm-7', unread: true, muted: true, lastTurnStatus: 'complete' }]
      : [],
  }));
  const projMutedOnly = paginateProjectBranches(onlyMutedChildrenHidden, { limit: 6 });
  assert.equal(projMutedOnly.hiddenCount, 1);
  assert.equal(projMutedOnly.hiddenUnread, 0);
  assert.equal(projMutedOnly.hiddenHasCompleteUnread, false);
});

test('subchat status indicators use small circles when muted, ignore pin, and mute glyphs are single-cell', () => {
  assert.equal(STATUS_GLYPHS.has('○̸'), true);
  assert.equal(STATUS_GLYPHS.has('◦'), true);
  assert.equal(STATUS_GLYPHS.has('∙'), true);
  assert.equal(textWidth('[○̸]'), 3);
  assert.equal(textWidth('[○]'), 3);
  assert.equal(textWidth('◦'), 1);
  assert.equal(textWidth('∙'), 1);

  const mutedSub = { key: 'sub1', parentKey: 'root1', muted: true, pinned: true, unread: false, lastTurnStatus: 'complete' };
  assert.deepEqual(sessionIndicator(mutedSub), { text: '◦', color: PALETTE.dim });
  assert.deepEqual(sessionIndicator({ ...mutedSub, unread: true }), { text: '∙', color: PALETTE.green });
  assert.deepEqual(sessionIndicator({ ...mutedSub, unread: true, lastTurnStatus: 'error' }), { text: '∙', color: PALETTE.dim });
  assert.deepEqual(sessionIndicator(mutedSub, { isWorking: true, blinkOn: true }), { text: '∙', color: PALETTE.amber });
  assert.deepEqual(sessionIndicator(mutedSub, { isWorking: true, blinkOn: false }), { text: '◦', color: PALETTE.amberDim });
  assert.deepEqual(sessionIndicator(mutedSub, { hasQuestion: true }), { text: '?', color: PALETTE.amber, bold: true });

  const unmutedSub = { key: 'sub2', parentKey: 'root1', muted: false, pinned: true, unread: true, lastTurnStatus: 'complete' };
  assert.deepEqual(sessionIndicator(unmutedSub), { text: '●', color: PALETTE.green });
  assert.deepEqual(sessionIndicator({ ...unmutedSub, unread: false }), { text: '○', color: PALETTE.dim });

  // Subchats never sort as pinned even if stale pinned flag exists
  const sorted = sortSidebarSessions(
    [
      { key: 'root-idle', parentKey: '', pinned: false },
      { key: 'sub-stale-pin', parentKey: 'root-idle', pinned: true },
      { key: 'root-pin', parentKey: '', pinned: true },
    ],
    () => false
  );
  assert.deepEqual(sorted.map((s) => s.key), ['root-pin', 'root-idle', 'sub-stale-pin']);
});
