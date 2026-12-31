import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';

import { textWidth, widthOf } from './public/framemono/grid.js';
import {
  clampPan,
  clampZoomScale,
  computeCoverScale,
  computeFitScale,
  computePinchStep,
  computeZoomStep,
  createViewerZoomState,
  cycleViewerZoomPreset,
} from './public/framemono/zoom-media.js';
import {
  buildViewerPaneItems,
  createViewerState,
  exitViewerFullscreen,
  formatViewerStatus,
  isMarkdownFile,
  isTextViewerFile,
  resolveArtifactMediaFile,
  resolveArtifactTextFile,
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

test('cycleViewerZoomPreset cycles 100% -> contain -> cover -> 100% as one-shot actions without locking mode', () => {
  const vs = {
    ...createViewerZoomState(),
    vw: 1152,
    vh: 800,
    natW: 1920,
    natH: 1080,
    scale: 0.6,
    percent: 60,
  };
  assert.equal(computeCoverScale(1152, 800, 1920, 1080), 800 / 1080);

  // Click 1 -> 100%
  const c1 = cycleViewerZoomPreset(vs);
  assert.equal(c1.applied, 'actual');
  assert.equal(vs.scale, 1);
  assert.equal(vs.percent, 100);
  assert.equal(vs.fit, false);
  assert.equal(vs.panX, 0);
  assert.equal(vs.panY, 0);

  // Click 2 -> contain (вписать)
  const c2 = cycleViewerZoomPreset(vs);
  assert.equal(c2.applied, 'contain');
  assert.ok(Math.abs(vs.scale - 0.6) < 1e-6);
  assert.equal(vs.percent, 60);
  assert.equal(vs.fit, false);

  // Click 3 -> cover (заполнить)
  const c3 = cycleViewerZoomPreset(vs);
  assert.equal(c3.applied, 'cover');
  assert.ok(Math.abs(vs.scale - 800 / 1080) < 1e-6);
  assert.equal(vs.percent, 74);
  assert.equal(vs.fit, false);

  // Click 4 -> back to 100%
  const c4 = cycleViewerZoomPreset(vs);
  assert.equal(c4.applied, 'actual');
  assert.equal(vs.scale, 1);
  assert.equal(vs.percent, 100);
  assert.equal(vs.fit, false);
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
      viewer: { ...createViewerZoomState(), vw: 1152, vh: 800, natW: 1920, natH: 1080, scale: 0.6, percent: 60 },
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
    const zoomBtn = overlay.items.find((i) => i.id === 'mp-zoom');
    const sz = overlay.items.find((i) => i.id === 'mp-sz');
    const cp = overlay.items.find((i) => i.id === 'mp-cp');
    const media = overlay.items.find((i) => i.id === 'mp-img');

    assert.ok(closeBtn && fsBtn && dockBtn && media, `missing controls at cols=${cols}`);
    assert.equal(media.zoomable, true);
    assert.equal(fsBtn.y, 0);
    assert.equal(dockBtn.y, 0);
    assert.ok(fsBtn.text.includes('⛶'));
    assert.ok(fsBtn.x + textWidth(fsBtn.text) < closeBtn.x, `fs overlaps close at cols=${cols}`);
    assert.ok(dockBtn.x + textWidth(dockBtn.text) < fsBtn.x, `dock overlaps fs at cols=${cols}`);
    assert.ok(zoomBtn && zoomBtn.type === 'button' && zoomBtn.text === '[60%]', `zoom button missing at cols=${cols}`);
    assert.equal(zoomBtn.x, 2);
    assert.equal(zoomBtn.y, overlay.height - 1);
    assert.ok(zoomBtn.x + textWidth(zoomBtn.text) < cp.x, `zoom button overlaps copy at cols=${cols}`);
    if (sz) {
      assert.equal(sz.x, zoomBtn.x + textWidth(zoomBtn.text));
      assert.ok(sz.x + sz.width < cp.x, `size overlaps copy at cols=${cols}`);
    }

    // Clicking scale button cycles 100% -> 60% (fit) -> 74% (fill) -> 100%
    zoomBtn.onActivate();
    assert.equal(buildModalOverlay(ctx).items.find((i) => i.id === 'mp-zoom').text, '[100%]');
    buildModalOverlay(ctx).items.find((i) => i.id === 'mp-zoom').onActivate();
    assert.equal(buildModalOverlay(ctx).items.find((i) => i.id === 'mp-zoom').text, '[60%]');
    buildModalOverlay(ctx).items.find((i) => i.id === 'mp-zoom').onActivate();
    assert.equal(buildModalOverlay(ctx).items.find((i) => i.id === 'mp-zoom').text, '[74%]');
    buildModalOverlay(ctx).items.find((i) => i.id === 'mp-zoom').onActivate();
    assert.equal(buildModalOverlay(ctx).items.find((i) => i.id === 'mp-zoom').text, '[100%]');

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
    const title = items.find((i) => i.id === 'vp-title');
    const fsBtn = items.find((i) => i.id === 'vp-fullscreen');
    const media = items.find((i) => i.id === 'vp-video');
    const zoomBtn = items.find((i) => i.id === 'vp-zoom');
    const sz = items.find((i) => i.id === 'vp-sz');
    const dl = items.find((i) => i.id === 'vp-dl');
    const cp = items.find((i) => i.id === 'vp-cp');
    assert.ok(fsBtn && fsBtn.y === 1 && fsBtn.text.includes('⛶'), `pane fullscreen button missing at width=${width}`);
    assert.ok(title.x + title.width < fsBtn.x, `title overlaps fullscreen at width=${width}`);
    assert.ok(fsBtn.x + textWidth(fsBtn.text) <= width - 2 - 3, `fullscreen overlaps close reserve at width=${width}`);
    if (width >= 34) assert.equal(fsBtn.text, '[⛶ фулскрин]');
    else assert.equal(fsBtn.text, '[⛶]');
    assert.ok(media && media.type === 'video' && media.zoomable === true && media.controls === true);
    assert.ok(dl && dl.x + textWidth(dl.text) <= width - 1);
    if (cp) assert.ok(cp.x + textWidth(cp.text) < dl.x);
    if (zoomBtn) {
      assert.equal(zoomBtn.type, 'button');
      assert.equal(zoomBtn.x, 2);
      assert.equal(zoomBtn.y, 23);
      assert.equal(zoomBtn.text, '[75%]');
      assert.ok(zoomBtn.x + textWidth(zoomBtn.text) < (cp ? cp.x : dl.x));
    }
    if (sz) {
      assert.equal(sz.y, 23);
      assert.ok(sz.x + sz.width < (cp ? cp.x : dl.x));
    }
  }
});

test('audio attachments resolve by kind, MIME or extension and keep their download URL', () => {
  for (const props of [{ kind: 'audio' }, { mime: 'audio/webm', name: 'voice.webm' }, { name: 'track.MP3' }]) {
    const file = resolveArtifactMediaFile({ ...props, url: '/stream', downloadUrl: '/download' });
    assert.equal(file.kind, 'audio');
    assert.equal(file.downloadUrl, '/download');
  }
  assert.equal(resolveArtifactMediaFile({ url: '/track.flac?key=1' }).kind, 'audio');
});

test('repeat follows audio and video between pane and fullscreen without leaking to other files', async (t) => {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      return next(spec.startsWith('/app/') ? new URL('./public/' + spec.slice(5), import.meta.url).href : spec, ctx);
    },
  });
  t.after(() => hook.deregister());
  const { buildModalOverlay } = await import('./public/modules/modals.js');
  for (const kind of ['audio', 'video']) {
    for (const width of [20, 24, 34, 48, 86]) {
      const file = { kind, name: 'a long filename for the viewer', url: '/stream' };
      const pane = { paneId: 1, viewer: { ...createViewerState(), file } };
      const state = { cols: Math.max(36, width), rows: 32, sessions: [] };
      const ctx = { state, draw() {}, copyMediaFile() {}, downloadMediaFile() {} };
      const render = () => buildViewerPaneItems(ctx, pane, width, 24, 3);
      const items = render();
      const button = items.find(i => i.id === 'vp-loop');
      const title = items.find(i => i.id === 'vp-title');
      const fs = items.find(i => i.id === 'vp-fullscreen');
      assert.ok(title.x + title.width < button.x);
      assert.ok(button.x + textWidth(button.text) < fs.x);
      const player = items.find(i => i.type === kind);
      assert.equal(player.loop, false);
      assert.equal(player.controls, true);
      assert.equal(player.muted, false);
      if (kind === 'audio') assert.ok(!items.some(i => ['vp-cp', 'vp-zoom'].includes(i.id)));
      button.onActivate();
      assert.equal(render().find(i => i.type === kind).loop, true);
      assert.notEqual(render().find(i => i.id === 'vp-loop').color, button.color);
      fs.onActivate();
      const overlay = () => buildModalOverlay(ctx).items;
      assert.equal(overlay().find(i => i.type === kind).loop, true);
      overlay().find(i => i.id === 'mp-loop').onActivate();
      assert.equal(overlay().find(i => i.type === kind).loop, false);
      state.modal = { kind: 'media-preview', file };
      const modal = overlay();
      const toggle = modal.find(i => i.id === 'mp-loop');
      assert.ok(toggle.x + textWidth(toggle.text) < modal.find(i => i.id === 'mp-dock').x);
      if (kind === 'audio') assert.ok(!modal.some(i => ['mp-cp', 'mp-zoom'].includes(i.id)));
      toggle.onActivate();
      modal.find(i => i.id === 'mp-fullscreen').onActivate();
      assert.equal(overlay().find(i => i.type === kind).loop, true);
      pane.viewer = { ...createViewerState(), file: { kind: 'image', url: '/image' } };
      assert.ok(!render().some(i => i.id === 'vp-loop'));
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

test('storage pane routes clicked media and text files to unified viewer while keeping binaries in artifact-detail', () => {
  const img = { relPath: 'photo.png', name: 'photo.png', kind: 'image', size: 2048, url: '/app/api/storage/file?p=photo.png' };
  const txt = { relPath: 'notes.txt', name: 'notes.txt', kind: 'text', size: 120, url: '/app/api/storage/file?p=notes.txt' };
  const bin = { relPath: 'archive.zip', name: 'archive.zip', kind: 'file', size: 4096, url: '/app/api/storage/file?p=archive.zip' };
  assert.ok(resolveArtifactMediaFile({ ...img, source: 'cloud' }));
  assert.equal(resolveArtifactMediaFile({ ...txt, source: 'cloud' }), null);
  assert.ok(resolveArtifactTextFile({ ...txt, source: 'cloud' }));
  assert.equal(resolveArtifactTextFile({ ...img, source: 'cloud' }), null);
  assert.equal(resolveArtifactTextFile({ ...bin, source: 'cloud' }), null);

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
      treeFiles: { '.': [img, txt, bin] },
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

  openedViewer = null;
  list.items.find((i) => i.id === 'st-tfile-.-1').onActivate();
  assert.ok(openedViewer);
  assert.equal(openedViewer.file.name, 'notes.txt');
  assert.equal(isTextViewerFile(openedViewer.file), true);
  assert.equal(state.modal, null);

  list.items.find((i) => i.id === 'st-tfile-.-2').onActivate();
  assert.equal(state.modal?.kind, 'artifact-detail');
  assert.equal(state.modal?.artifact?.name, 'archive.zip');
});

test('unified viewer renders text and markdown files in modal and pane without zoom button', async (t) => {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      return next(spec.startsWith('/app/') ? new URL('./public/' + spec.slice(5), import.meta.url).href : spec, ctx);
    },
  });
  t.after(() => hook.deregister());
  const { buildModalOverlay } = await import('./public/modules/modals.js');

  const mdDoc = {
    viewerKind: 'text',
    kind: 'text',
    name: 'README.md',
    title: 'README.md',
    size: 4096,
    url: '/app/api/storage/file?p=README.md',
    downloadUrl: '/app/api/storage/file?p=README.md&download=1',
    loading: false,
    error: '',
    content: '# Заголовок\n\nПривет, **Kurisu**!',
  };
  assert.equal(isTextViewerFile(mdDoc), true);
  assert.equal(isMarkdownFile(mdDoc), true);

  let copied = '';
  let docked = null;
  const modal = { kind: 'media-preview', file: mdDoc, fullscreen: false };
  const state = { cols: 100, rows: 34, modal, sessions: [] };
  const ctx = {
    state,
    copyTextToClipboard: (s) => { copied = s; },
    downloadMediaFile() {},
    embedModalInViewerPane: (m) => { docked = m; },
    showNotice() {},
    draw() {},
  };

  const overlay = buildModalOverlay(ctx);
  assert.equal(overlay.items.find((i) => i.id === 'mp-zoom'), undefined, 'text modal must not render zoom button');
  const scroll = overlay.items.find((i) => i.id === 'mp-text-scroll');
  assert.ok(scroll && scroll.type === 'scroll' && scroll.items.length > 0);
  const fsBtn = overlay.items.find((i) => i.id === 'mp-fullscreen');
  const dockBtn = overlay.items.find((i) => i.id === 'mp-dock');
  const cpBtn = overlay.items.find((i) => i.id === 'mp-cp');
  const sz = overlay.items.find((i) => i.id === 'mp-sz');
  assert.ok(fsBtn && dockBtn && cpBtn);
  assert.equal(cpBtn.text, '[копировать md]');
  assert.ok(sz && sz.x === 2 && sz.text.includes('4.0 KB'));

  cpBtn.onActivate();
  assert.equal(copied, mdDoc.content);

  fsBtn.onActivate();
  const fsOverlay = buildModalOverlay(ctx);
  assert.equal(fsOverlay.x, 0);
  assert.equal(fsOverlay.y, 1);
  assert.equal(fsOverlay.width, 100);
  assert.equal(fsOverlay.height, 32);

  dockBtn.onActivate();
  assert.equal(docked, modal);

  // Legacy artifact-md modal kind also routes to unified viewer without zoom button
  const legacyState = {
    cols: 90,
    rows: 30,
    modal: { kind: 'artifact-md', name: 'notes.txt', title: 'notes.txt', loading: false, content: 'line 1\nline 2' },
    sessions: [],
  };
  const legacyOverlay = buildModalOverlay({ ...ctx, state: legacyState });
  assert.equal(legacyOverlay.items.find((i) => i.id === 'mp-zoom'), undefined);
  assert.ok(legacyOverlay.items.find((i) => i.id === 'mp-text-scroll'));
  assert.ok(legacyOverlay.items.find((i) => i.id === 'mp-fullscreen'));
  assert.ok(legacyOverlay.items.find((i) => i.id === 'mp-dock'));

  // Embedded viewer pane for plain text file
  const txtDoc = {
    viewerKind: 'text',
    kind: 'text',
    name: 'server.js',
    title: 'server.js',
    size: 2048,
    url: '/app/api/storage/file?p=server.js',
    downloadUrl: '/app/api/storage/file?p=server.js&download=1',
    loading: false,
    error: '',
    content: 'const x = 1;\nconsole.log(x);',
  };
  for (const width of [28, 48, 86]) {
    const pane = { paneId: 2, rightView: 'viewer', viewer: { file: txtDoc, artifact: null, zoom: createViewerZoomState(), ownedBlobUrl: '' } };
    const pItems = buildViewerPaneItems({ ...ctx, state: pane }, pane, width, 24, 3, 0);
    assert.equal(pItems.find((i) => i.id === 'vp-zoom'), undefined, `text pane must not have zoom button at width=${width}`);
    assert.ok(pItems.find((i) => i.id === 'vp-text-scroll'));
    assert.ok(pItems.find((i) => i.id === 'vp-fullscreen'), `text pane must have fullscreen button at width=${width}`);
    const dl = pItems.find((i) => i.id === 'vp-dl');
    const cp = pItems.find((i) => i.id === 'vp-cp');
    assert.ok(dl && dl.x + textWidth(dl.text) <= width - 1);
    if (cp) assert.ok(cp.x + textWidth(cp.text) < dl.x);
  }
});

test('viewer pane fullscreen opens fullscreen overlay without dock and Esc exits fullscreen in both modes', async (t) => {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      return next(spec.startsWith('/app/') ? new URL('./public/' + spec.slice(5), import.meta.url).href : spec, ctx);
    },
  });
  t.after(() => hook.deregister());
  const { buildModalOverlay } = await import('./public/modules/modals.js');

  // Empty viewer pane must not render fullscreen button
  const emptyPane = { paneId: 2, rightView: 'viewer', viewer: createViewerState() };
  const emptyItems = buildViewerPaneItems(
    { state: emptyPane, draw() {}, downloadMediaFile() {}, copyMediaFile() {} },
    emptyPane,
    48,
    24,
    3,
    0
  );
  assert.equal(emptyItems.find((i) => i.id === 'vp-fullscreen'), undefined);

  // Pane with extra menu ([···]) and fullscreen button never overlaps across widths
  const imgFile = { kind: 'image', name: 'render-preview.png', url: '/app/api/media/render.png', size: 16384 };
  const art = { id: 'a1', source: 'cloud', name: 'render-preview.png', sessionKey: 's1' };
  for (const width of [24, 34, 48, 86]) {
    const pane = {
      paneId: 2,
      rightView: 'viewer',
      viewer: { file: imgFile, artifact: art, zoom: { ...createViewerZoomState(), percent: 80 }, ownedBlobUrl: '' },
    };
    const items = buildViewerPaneItems(
      {
        state: pane,
        selectSession() {},
        openCloudLocationInStorage() {},
        draw() {},
        downloadMediaFile() {},
        copyMediaFile() {},
      },
      pane,
      width,
      24,
      3,
      0
    );
    const title = items.find((i) => i.id === 'vp-title');
    const more = items.find((i) => i.id === 'vp-more');
    const fsBtn = items.find((i) => i.id === 'vp-fullscreen');
    assert.ok(fsBtn && fsBtn.y === 1, `missing vp-fullscreen at width=${width}`);
    assert.ok(more && more.y === 1, `missing vp-more at width=${width}`);
    assert.ok(title.x + title.width < more.x, `title overlaps more at width=${width}`);
    assert.ok(more.x + textWidth(more.text) < fsBtn.x, `more overlaps fs at width=${width}`);
    assert.ok(fsBtn.x + textWidth(fsBtn.text) <= width - 2 - 3, `fs overlaps close reserve at width=${width}`);
  }

  // Activating vp-fullscreen opens fullscreen overlay bound to pane, without dock button
  const sharedState = { cols: 100, rows: 32, modal: null, sessions: [] };
  const pane = {
    paneId: 2,
    rightView: 'viewer',
    viewer: { file: imgFile, artifact: art, zoom: { ...createViewerZoomState(), scale: 1.25, fit: false, percent: 125 }, ownedBlobUrl: '' },
  };
  let draws = 0;
  let closedModal = null;
  const closeMediaModal = (m) => {
    closedModal = m;
    if (sharedState.modal === m) sharedState.modal = null;
    draws++;
  };
  const paneCtx = {
    state: sharedState,
    openViewerFullscreen: (p) => {
      sharedState.modal = {
        kind: 'media-preview',
        file: p.viewer.file,
        artifact: p.viewer.artifact,
        ownedBlobUrl: p.viewer.ownedBlobUrl || '',
        fullscreen: true,
        fromPaneId: p.paneId,
        viewer: createViewerZoomState(p.viewer.zoom),
        _viewerHandled: true,
      };
      draws++;
    },
    closeMediaModal,
    downloadMediaFile() {},
    copyMediaFile() {},
    draw: () => { draws++; },
  };
  const paneItems = buildViewerPaneItems(paneCtx, pane, 64, 24, 3, 0);
  paneItems.find((i) => i.id === 'vp-fullscreen').onActivate();
  assert.ok(sharedState.modal && sharedState.modal.fullscreen === true);
  assert.equal(sharedState.modal.fromPaneId, 2);

  const fsOverlay = buildModalOverlay(paneCtx);
  assert.equal(fsOverlay.x, 0);
  assert.equal(fsOverlay.y, 1);
  assert.equal(fsOverlay.width, 100);
  assert.equal(fsOverlay.height, 30);
  assert.equal(fsOverlay.items.find((i) => i.id === 'mp-dock'), undefined, 'pane fullscreen must hide dock button');
  const collapseBtn = fsOverlay.items.find((i) => i.id === 'mp-fullscreen');
  assert.ok(collapseBtn && collapseBtn.text.includes('❐'));

  // Clicking [❐ свернуть] closes pane fullscreen overlay back to pane
  collapseBtn.onActivate();
  assert.equal(sharedState.modal, null);
  assert.ok(closedModal);

  // Esc in pane fullscreen closes overlay back to pane
  paneItems.find((i) => i.id === 'vp-fullscreen').onActivate();
  assert.ok(sharedState.modal);
  const handledPaneEsc = exitViewerFullscreen(sharedState.modal, {
    closeMediaModal,
    setModal: (v) => { sharedState.modal = v; },
    draw: () => { draws++; },
  });
  assert.equal(handledPaneEsc, true);
  assert.equal(sharedState.modal, null);

  // Esc in regular viewer modal exits fullscreen without closing modal; second Esc is not intercepted
  const regularModal = { kind: 'media-preview', file: imgFile, fullscreen: true };
  sharedState.modal = regularModal;
  const handledModalEsc1 = exitViewerFullscreen(sharedState.modal, {
    closeMediaModal,
    setModal: (v) => { sharedState.modal = v; },
    draw: () => { draws++; },
  });
  assert.equal(handledModalEsc1, true);
  assert.equal(sharedState.modal, regularModal);
  assert.equal(regularModal.fullscreen, false);

  const handledModalEsc2 = exitViewerFullscreen(sharedState.modal, {
    closeMediaModal,
    setModal: (v) => { sharedState.modal = v; },
    draw: () => { draws++; },
  });
  assert.equal(handledModalEsc2, false);

  // Legacy artifact-md modal also exits fullscreen on Esc; non-viewer modal ignored
  const mdModal = { kind: 'artifact-md', title: 'doc.md', fullscreen: true };
  assert.equal(exitViewerFullscreen(mdModal, { draw: () => {} }), true);
  assert.equal(mdModal.fullscreen, false);
  assert.equal(exitViewerFullscreen({ kind: 'settings', fullscreen: true }, { draw: () => {} }), false);
});

