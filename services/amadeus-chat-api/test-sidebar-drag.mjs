import assert from 'node:assert/strict';
import test from 'node:test';

import { FrameMono } from './public/framemono/index.js';
import {
  PaneLayout,
  SIDEBAR_COLLAPSE_COL,
  SIDEBAR_EXPAND_COL,
  resolveSidebarDrag,
} from './public/modules/pane-layout.js';

function makeDockedWidth(cols = 140, viewportWidth = 1280, cellWidth = 9) {
  const layout = new PaneLayout();
  return (preferred) => layout.sidebarWidth(cols, viewportWidth, cellWidth, preferred);
}

test('resolveSidebarDrag collapses below threshold and re-expands when dragged back right', () => {
  const computeDockedWidth = makeDockedWidth();
  assert.equal(SIDEBAR_COLLAPSE_COL, 15);
  assert.equal(SIDEBAR_EXPAND_COL, 16);

  // Shrink smoothly down to the 21-col floor
  assert.deepEqual(
    resolveSidebarDrag({ colX: 30, collapsed: false, currentCols: 34, computeDockedWidth }),
    { collapsed: false, sidebarCols: 30 },
  );
  assert.deepEqual(
    resolveSidebarDrag({ colX: 18, collapsed: false, currentCols: 21, computeDockedWidth }),
    { collapsed: false, sidebarCols: 21 },
  );
  assert.deepEqual(
    resolveSidebarDrag({ colX: 15, collapsed: false, currentCols: 21, computeDockedWidth }),
    { collapsed: false, sidebarCols: 21 },
  );

  // Crossing below SIDEBAR_COLLAPSE_COL collapses without corrupting saved width
  assert.deepEqual(
    resolveSidebarDrag({ colX: 14, collapsed: false, currentCols: 21, computeDockedWidth }),
    { collapsed: true, sidebarCols: 21 },
  );
  assert.deepEqual(
    resolveSidebarDrag({ colX: 4, collapsed: true, currentCols: 21, computeDockedWidth }),
    { collapsed: true, sidebarCols: 21 },
  );

  // 1-column hysteresis at 15 prevents flicker on the collapse edge
  assert.deepEqual(
    resolveSidebarDrag({ colX: 15, collapsed: true, currentCols: 21, computeDockedWidth }),
    { collapsed: true, sidebarCols: 21 },
  );

  // Pulling back right to >= SIDEBAR_EXPAND_COL re-expands smoothly
  assert.deepEqual(
    resolveSidebarDrag({ colX: 16, collapsed: true, currentCols: 21, computeDockedWidth }),
    { collapsed: false, sidebarCols: 21 },
  );
  assert.deepEqual(
    resolveSidebarDrag({ colX: 28, collapsed: true, currentCols: 21, computeDockedWidth }),
    { collapsed: false, sidebarCols: 28 },
  );
});

test('resolveSidebarDrag stays collapsed when viewport cannot dock sidebar', () => {
  const narrowDockedWidth = makeDockedWidth(60, 500, 9);
  assert.equal(narrowDockedWidth(25), 0);
  assert.deepEqual(
    resolveSidebarDrag({ colX: 25, collapsed: true, currentCols: 21, computeDockedWidth: narrowDockedWidth }),
    { collapsed: true, sidebarCols: 21 },
  );
});

test('FrameMono splitter keeps pointer drag alive across collapse and re-expand without releasing', () => {
  const prevDocument = globalThis.document;
  const makeFakeEl = () => {
    const listeners = new Map();
    const el = {
      className: '',
      dataset: {},
      style: {},
      attrs: {},
      capturedPointers: [],
      removed: false,
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      setPointerCapture(id) { this.capturedPointers.push(id); },
      remove() { this.removed = true; },
    };
    return el;
  };
  globalThis.document = { createElement: () => makeFakeEl() };

  try {
    const computeDockedWidth = makeDockedWidth();
    const appended = [];
    let paintCount = 0;
    const host = {
      nodes: new Map(),
      layer: { append: (el) => appended.push(el) },
      element: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1400, height: 500 }) },
      columns: 140,
      rows: 50,
      cellWidth: 10,
      cellHeight: 10,
      paint: () => { paintCount += 1; },
    };

    const appState = {
      sidebarCols: 30,
      sidebarManuallyCollapsed: false,
      sidebarCollapsed: false,
      sidebarDragging: false,
    };

    const syncSplitter = () => {
      appState.sidebarCollapsed = appState.sidebarManuallyCollapsed;
      if (appState.sidebarCollapsed && !appState.sidebarDragging) {
        const entry = host.nodes.get('sidebar-splitter');
        if (entry) {
          entry.el.remove();
          host.nodes.delete('sidebar-splitter');
        }
        return;
      }
      FrameMono.prototype.reconcileSplitter.call(host, {
        id: 'sidebar-splitter',
        type: 'splitter',
        x: appState.sidebarCollapsed ? 0 : appState.sidebarCols,
        y: 2,
        height: 40,
        hitOnly: appState.sidebarCollapsed,
        onDragStart: () => { appState.sidebarDragging = true; },
        onDrag: (colX) => {
          const res = resolveSidebarDrag({
            colX,
            collapsed: appState.sidebarManuallyCollapsed,
            currentCols: appState.sidebarCols,
            computeDockedWidth,
          });
          let changed = false;
          if (res.sidebarCols !== appState.sidebarCols) {
            appState.sidebarCols = res.sidebarCols;
            changed = true;
          }
          if (res.collapsed !== appState.sidebarManuallyCollapsed) {
            appState.sidebarManuallyCollapsed = res.collapsed;
            changed = true;
          }
          if (changed) syncSplitter();
        },
        onDragEnd: () => {
          if (!appState.sidebarDragging) return;
          appState.sidebarDragging = false;
          if (appState.sidebarCollapsed) syncSplitter();
        },
      });
    };

    syncSplitter();
    const initialEntry = host.nodes.get('sidebar-splitter');
    assert.ok(initialEntry);
    const el = initialEntry.el;

    // 1. Grab splitter at x = 30 (300px)
    el.dispatch('pointerdown', { button: 0, clientX: 300, clientY: 100, pointerId: 7, isTrusted: true, preventDefault() {} });
    assert.equal(appState.sidebarDragging, true);
    assert.equal(initialEntry.dragging, true);
    assert.deepEqual(el.capturedPointers, [7]);

    // 2. Drag left past floor (21) and past collapse threshold (14 => 140px)
    el.dispatch('pointermove', { clientX: 140, clientY: 100 });
    assert.equal(appState.sidebarManuallyCollapsed, true);
    assert.equal(appState.sidebarCollapsed, true);
    assert.equal(host.nodes.get('sidebar-splitter'), initialEntry);
    assert.equal(el.removed, false);
    assert.equal(initialEntry.item.hitOnly, true);

    // 3. Without releasing, drag further left (60px) then back right past expand threshold (160px, then 260px)
    el.dispatch('pointermove', { clientX: 60, clientY: 100 });
    assert.equal(appState.sidebarCollapsed, true);
    el.dispatch('pointermove', { clientX: 150, clientY: 100 });
    assert.equal(appState.sidebarCollapsed, true); // hysteresis
    el.dispatch('pointermove', { clientX: 160, clientY: 100 });
    assert.equal(appState.sidebarCollapsed, false);
    assert.equal(appState.sidebarCols, 21);
    assert.equal(initialEntry.item.hitOnly, false);

    el.dispatch('pointermove', { clientX: 260, clientY: 100 });
    assert.equal(appState.sidebarCollapsed, false);
    assert.equal(appState.sidebarCols, 26);

    // 4. Collapse again without releasing, then release pointer -> hidden splitter unmounts cleanly
    el.dispatch('pointermove', { clientX: 100, clientY: 100 });
    assert.equal(appState.sidebarCollapsed, true);
    assert.equal(el.removed, false);

    el.dispatch('pointerup', { clientX: 100, clientY: 100 });
    assert.equal(appState.sidebarDragging, false);
    assert.equal(initialEntry.dragging, false);
    assert.equal(host.nodes.has('sidebar-splitter'), false);
    assert.equal(el.removed, true);
    assert.equal(appended.length, 1);
    assert.ok(paintCount >= 2);
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});
