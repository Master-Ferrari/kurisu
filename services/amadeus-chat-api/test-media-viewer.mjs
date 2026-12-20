import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';

import { textWidth, widthOf } from './public/framemono/grid.js';
import {
  clampPan,
  clampZoomScale,
  computeFitScale,
  computePinchStep,
  computeZoomStep,
  createViewerZoomState,
} from './public/framemono/zoom-media.js';
import {
  buildViewerPaneItems,
  createViewerState,
  formatViewerStatus,
  resolveArtifactMediaFile,
  selectViewerPaneId,
} from './public/modules/media-viewer.js';
import { buildArtifactsPaneItems } from './public/modules/artifacts-pane.js';
import { viewTitle, paneComposer } from './public/modules/composer-header.js';

test('FrameMono fullscreen icon has single-cell width', () => {
  assert.equal(widthOf('⛶'), 1);
  assert.equal(widthOf('❐'), 1);
  assert.equal(textWidth('[⛶ фулскрин]'), 12);
  assert.equal(textWidth('[❐ свернуть]'), 12);
});

test('zoom math computes fit scale, wheel anchor zoom, pinch zoom, and clamped pan', () => {
  const fit = computeFitScale(600, 337.5, 1000, 562.5);
  assert.ok(Math.abs(fit - 0.6) < 1e-6);
  assert.equal(Math.round(fit * 100), 60);

  const st = createViewerZoomState();
  const zoomed = computeZoomStep({
    vw: 600,
    vh: 400,
    natW: 1000,
    natH: 800,
    state: st,
    nextScaleRaw: 1.5,
    anchorX: 450,
    anchorY: 100,
  });
  assert.equal(zoomed.fit, false);
  assert.equal(zoomed.scale, 1.5);
  assert.equal(zoomed.percent, 150);
  // Anchor right of center pushes panX negative (toward left) so anchor point stays under cursor
  assert.ok(zoomed.panX < 0);
  assert.ok(zoomed.panY > 0);

  // Pan clamps to media bounds; smaller-than-viewport media centers at 0
  const centered = clampPan(200, -150, 800, 600, 400, 300, 0.5);
  assert.equal(centered.panX, 0);
  assert.equal(centered.panY, 0);
  assert.equal(centered.canPan, false);

  const panned = clampPan(9999, -9999, 600, 400, 1000, 800, 1.5);
  assert.equal(panned.panX, (1500 - 600) / 2);
  assert.equal(panned.panY, -(1200 - 400) / 2);
  assert.equal(panned.canPan, true);

  // Pinch doubles scale when finger distance doubles
  const pinched = computePinchStep({
    vw: 600,
    vh: 400,
    natW: 1000,
    natH: 800,
    pinch: { d0: 100, midX: 300, midY: 200, scale0: 0.5, panX0: 0, panY0: 0 },
    d1: 200,
    midX: 320,
    midY: 210,
    rectLeft: 0,
    rectTop: 0,
  });
  assert.equal(pinched.scale, 1);
  assert.equal(pinched.percent, 100);
  assert.equal(pinched.panX, 20);
  assert.equal(pinched.panY, 10);

  // Scale bounds prevent zero or huge runaway zoom
  assert.ok(clampZoomScale(0.001, 0.6) >= 0.05);
  assert.ok(clampZoomScale(999, 0.6) <= 16);
});

test('formatViewerStatus shows percentage and gracefully degrades on narrow widths', () => {
  assert.equal(formatViewerStatus(60, 12345, 30), ' 60% · 12.1 KB ');
  assert.equal(formatViewerStatus(60, 12345, 8), ' 60% ');
  assert.equal(formatViewerStatus(60, 0, 20), ' 60% ');
  assert.equal(formatViewerStatus(null, 12345, 20), ' 12.1 KB ');
  assert.equal(formatViewerStatus(60, 12345, 2), '');
});

test('viewer modal renders fullscreen toggle, dock button, zoom percentage, and spans app area in fullscreen', async (t) => {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      return next(spec.startsWith('/app/') ? new URL('./public/' + spec.slice(5), import.meta.url).href : spec, ctx);
    },
  });
  t.after(() => hook.deregister());
  const { buildModalOverlay } = await import('./public/modules/modals.js');

  const imgFile = { kind: 'image', name: 'architecture-diagram.png', url: '/app/api/media/arch.png', size: 24576 };
  let docked = null;
  for (const cols of [36, 48, 86, 140]) {
    const modal = {
      kind: 'media-preview',
      file: imgFile,
      fullscreen: false,
      viewer: { ...createViewerZoomState(), percent: 60 },
    };
    const state = { cols, rows: 32, modal, sessions: [] };
    const ctx = {
      state,
      copyMediaFile() {},
      downloadMediaFile() {},
      embedModalInViewerPane: (m) => { docked = m; },
      draw() {},
    };
    const overlay = buildModalOverlay(ctx);
    const closeBtn = overlay.items.find((i) => i.id === 'mp-close');
    const fsBtn = overlay.items.find((i) => i.id === 'mp-fullscreen');
    const dockBtn = overlay.items.find((i) => i.id === 'mp-dock');
    const sz = overlay.items.find((i) => i.id === 'mp-sz');
    const media = overlay.items.find((i) => i.id === 'mp-img');

    assert.ok(closeBtn && fsBtn && dockBtn && media, `missing controls at cols=${cols}`);
    assert.equal(media.zoomable, true);
    assert.equal(fsBtn.y, 0);
    assert.equal(dockBtn.y, 0);
    assert.ok(fsBtn.text.includes('⛶'));
    assert.ok(fsBtn.x + textWidth(fsBtn.text) < closeBtn.x, `fs overlaps close at cols=${cols}`);
    assert.ok(dockBtn.x + textWidth(dockBtn.text) < fsBtn.x, `dock overlaps fs at cols=${cols}`);
    assert.ok(sz && sz.text.includes('60%'), `zoom status missing 60% at cols=${cols}`);
    assert.equal(sz.x, 2);
    assert.equal(sz.y, overlay.height - 1);

    // Toggle fullscreen
    fsBtn.onActivate();
    assert.equal(modal.fullscreen, true);
    const fsOverlay = buildModalOverlay(ctx);
    assert.equal(fsOverlay.x, 0);
    assert.equal(fsOverlay.y, 1);
    assert.equal(fsOverlay.width, cols);
    assert.equal(fsOverlay.height, 30); // rows - 2 (below titlebar, above footer)
    assert.equal(fsOverlay.scrimTopRows, 1);
    assert.equal(fsOverlay.scrimBottomRows, 1);
    const fsBtnActive = fsOverlay.items.find((i) => i.id === 'mp-fullscreen');
    assert.ok(fsBtnActive.text.includes('❐'));

    // Dock button triggers embed callback
    dockBtn.onActivate();
    assert.equal(docked, modal);
  }
});

test('viewer pane renders empty state, zoomable image/video, status percentage, and fits narrow widths', () => {
  assert.equal(viewTitle({ rightView: 'viewer' }), 'вьювер');
  assert.equal(paneComposer({ rightView: 'viewer' }, null, false, false, false, []).title, 'вьювер');

  const emptyPane = { paneId: 2, rightView: 'viewer', viewer: createViewerState() };
  const emptyItems = buildViewerPaneItems(
    { state: emptyPane, draw() {}, downloadMediaFile() {}, copyMediaFile() {} },
    emptyPane,
    46,
    24,
    3,
    0
  );
  assert.equal(emptyItems.find((i) => i.id === 'vp-title').text, 'вьювер');
  assert.ok(emptyItems.some((i) => i.id === 'vp-empty-0'));
  assert.ok(!emptyItems.some((i) => i.id === 'vp-img' || i.id === 'vp-video'));

  for (const width of [24, 34, 48, 86]) {
    const vidPane = {
      paneId: 2,
      rightView: 'viewer',
      viewer: {
        file: { kind: 'video', name: 'demo.mp4', url: '/app/api/media/demo.mp4', size: 81920 },
        artifact: null,
        zoom: { ...createViewerZoomState(), percent: 75 },
        ownedBlobUrl: '',
      },
    };
    const items = buildViewerPaneItems(
      { state: vidPane, draw() {}, downloadMediaFile() {}, copyMediaFile() {} },
      vidPane,
      width,
      24,
      3,
      0
    );
    const media = items.find((i) => i.id === 'vp-video');
    const sz = items.find((i) => i.id === 'vp-sz');
    const dl = items.find((i) => i.id === 'vp-dl');
    const cp = items.find((i) => i.id === 'vp-cp');
    assert.ok(media && media.type === 'video' && media.zoomable === true && media.controls === true);
    assert.ok(dl && dl.x + textWidth(dl.text) <= width - 1);
    if (cp) assert.ok(cp.x + textWidth(cp.text) < dl.x);
    if (sz) {
      assert.equal(sz.x, 2);
      assert.equal(sz.y, 23);
      assert.ok(sz.text.includes('75%'));
      assert.ok(sz.x + sz.width < (cp ? cp.x : dl.x));
    }
  }
});

test('selectViewerPaneId reuses last used viewer pane and falls back cleanly', () => {
  const panes = new Map([
    [1, { paneId: 1, rightView: 'chat' }],
    [2, { paneId: 2, rightView: 'viewer' }],
    [3, { paneId: 3, rightView: 'viewer' }],
  ]);
  assert.equal(selectViewerPaneId({ panes, lastViewerPaneId: 3, activePaneId: 1, visibleIds: [1, 2, 3] }), 3);
  assert.equal(selectViewerPaneId({ panes, lastViewerPaneId: 2, activePaneId: 1, visibleIds: [1, 2, 3] }), 2);
  // If lastViewerPaneId switched away from viewer, fall back to remaining viewer pane
  panes.get(3).rightView = 'chat';
  assert.equal(selectViewerPaneId({ panes, lastViewerPaneId: 3, activePaneId: 1, visibleIds: [1, 2, 3] }), 2);
  // If no viewer pane exists, returns null so modal opens
  panes.get(2).rightView = 'plugins';
  assert.equal(selectViewerPaneId({ panes, lastViewerPaneId: 2, activePaneId: 1, visibleIds: [1, 2, 3] }), null);
});

test('storage pane routes clicked media files to openMediaViewer while keeping text files in artifact-detail', () => {
  const img = { relPath: 'photo.png', name: 'photo.png', kind: 'image', size: 2048, url: '/app/api/storage/file?p=photo.png' };
  const txt = { relPath: 'notes.txt', name: 'notes.txt', kind: 'text', size: 120, url: '/app/api/storage/file?p=notes.txt' };
  assert.ok(resolveArtifactMediaFile({ ...img, source: 'cloud' }));
  assert.equal(resolveArtifactMediaFile({ ...txt, source: 'cloud' }), null);

  const state = {
    rightView: 'storage',
    artifacts: [],
    modal: null,
    storage: {
      currentRoot: 'cloud',
      currentRel: '.',
      parentRel: null,
      pcRoots: [],
      expandedDirs: { '.': true },
      treeChildren: { '.': [] },
      treeFiles: { '.': [img, txt] },
    },
  };
  let openedViewer = null;
  const items = buildArtifactsPaneItems(
    {
      state,
      draw() {},
      loadStorageDir() {},
      toggleStorageTreeNode() {},
      downloadMediaFile() {},
      openMediaViewer: (file, opts) => { openedViewer = { file, opts }; },
    },
    0,
    0,
    72,
    25
  );
  const list = items.find((i) => i.type === 'scroll');
  list.items.find((i) => i.id === 'st-tfile-.-0').onActivate();
  assert.ok(openedViewer);
  assert.equal(openedViewer.file.name, 'photo.png');
  assert.equal(openedViewer.file.kind, 'image');
  assert.equal(state.modal, null);

  list.items.find((i) => i.id === 'st-tfile-.-1').onActivate();
  assert.equal(state.modal?.kind, 'artifact-detail');
  assert.equal(state.modal?.artifact?.name, 'notes.txt');
});
