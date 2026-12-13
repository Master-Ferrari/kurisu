import test from 'node:test';
import assert from 'node:assert/strict';
import { buildArtifactsPaneItems } from './public/modules/artifacts-pane.js';
import { PaneLayout } from './public/modules/pane-layout.js';
import { textWidth } from './public/framemono/grid.js';

test('storage uses one scroll, preserves cloud and PC actions and fits narrow rows', () => {
  const file = { relPath: 'demo.js', name: 'demo.js', size: 123 };
  const pc = 'pc:test';
  const root = pc + '::.';
  const state = {
    rightView: 'storage', artifacts: [],
    storage: {
      currentRoot: 'cloud', currentRel: '.', parentRel: null, pcRoots: [{id: pc, label: 'test'}],
      expandedDirs: { '.': true, [root]: true },
      treeChildren: { '.': [{ name: 'test', relPath: 'test', size: 25, fileCount: 1 }] },
      treeFiles: { '.': [file], [root]: [file] },
    },
  };
  let last;
  const ctx = {
    state, draw() {}, getNative: () => ({ openInExplorer: true }),
    downloadMediaFile: f => last = f, openExplorerLink: f => last = f.path,
    toggleStorageTreeNode: (path, id) => last = [path, id],
    loadStorageDir: (...args) => last = args,
  };
  for (const w of [24, 30, 45, 46, 72, 120]) {
    const items = buildArtifactsPaneItems(ctx, 0, 0, w, 25);
    assert.equal(items.filter(i => i.type === 'scroll').length, 1);
    assert.ok(!items.some(i => i.type === 'splitter' || i.id.startsWith('pane-tab-')));
    const list = items.find(i => i.type === 'scroll');
    assert.equal(list.x + list.width, w);
    const occupied = new Set();
    for (const i of list.items) {
      const width = i.width ?? textWidth(i.text);
      assert.ok(width > 0 && i.x + width < list.width, i.id);
      for (let x = i.x; x < i.x + width; x++) {
        const pos = x + ',' + i.y;
        assert.ok(!occupied.has(pos), i.id);
        occupied.add(pos);
      }
    }
    const press = id => list.items.find(i => i.id === id).onActivate();
    press('st-tfold-test');
    assert.deepEqual(last, ['test', 'cloud']);
    press('st-tname-test');
    assert.deepEqual(last, ['test', '', 'cloud']);
    press('st-file-.-0-download');
    assert.equal(last, file);
    press('st-file-.-0-del');
    assert.equal(state.modal.kind, 'confirm-delete-storage');
    press('st-file-' + root + '-0-explorer');
    assert.equal(last, file.relPath);
    assert.ok(!list.items.some(i => i.id.includes(root) && i.id.endsWith('-del')));
    press('st-tfile-' + root + '-0');
    assert.equal(state.modal.artifact.source, 'pc');
  }
});

test('pane dividers leave one cell at each end, including T layouts', () => {
  const rect = { x: 5, y: 2, width: 121, height: 61 };
  for (const cells of [[1, 2, 1, 2], [1, 1, 2, 2], [1, 2, 3, 3], [1, 1, 2, 3], [1, 2, 1, 3], [1, 2, 3, 4]]) {
    const layout = new PaneLayout();
    assert.ok(layout.restore({ cells, active: 1, focusCell: 0, ratio: { x: 0.5, y: 0.5 } }));
    const { dividers, panes } = layout.geometry(rect, false);
    assert.ok(dividers.length);
    for (const d of dividers) {
      const [at, size, cross, breadth] = d.axis === 'x' ? ['y','height','x','width'] : ['x','width','y','height'];
      const adjacent = panes.filter(p => p[cross] + p[breadth] === d[cross] || p[cross] === d[cross] + 1);
      assert.equal(d[at], Math.min(...adjacent.map(p => p[at])) + 1);
      assert.equal(d[at] + d[size], Math.max(...adjacent.map(p => p[at] + p[size])) - 1);
    }
  }
});
