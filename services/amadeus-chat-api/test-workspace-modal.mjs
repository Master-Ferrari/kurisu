import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

function installAppResolveHook(t) {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      if (spec.startsWith('/app/')) {
        return next(new URL('./public/' + spec.slice(5), import.meta.url).href, ctx);
      }
      return next(spec, ctx);
    },
  });
  t.after(() => hook.deregister());
}

function makeWorkspaceCtx({ cols = 42, rows = 46, modal = {}, devices, workspaces, wsBrowse } = {}) {
  const defaultDevices = devices || [
    {
      number: 1,
      bindingId: 'b1',
      deviceId: 'd1',
      label: 'Pecarnya-Reremastered',
      online: true,
      folderName: 'ProjA',
      shares: [{ id: 's1', name: 'ProjA', localPath: 'C:\\Projects\\ProjA' }],
    },
    {
      number: 2,
      bindingId: 'b2',
      deviceId: 'd2',
      label: 'DESKTOP-U98VK0F',
      online: true,
      folderName: 'Kurisu',
      shares: [{ id: 's2', name: 'Kurisu', localPath: 'C:\\Users\\aaaaaaaaa\\Documents\\Kurisu' }],
    },
  ];
  const defaultWorkspaces = workspaces || [
    { id: 'ws1', number: 1, name: 'ws1', online: true },
  ];
  const session = {
    key: 'v3:agy:1:test',
    workspace: {
      mode: 'pc',
      bindingId: 'b2',
      deviceId: 'd2',
      deviceLabel: 'DESKTOP-U98VK0F',
      shareId: 's2',
      name: 'Kurisu',
      localPath: 'C:\\Users\\aaaaaaaaa\\Documents\\Kurisu',
    },
  };
  const state = {
    cols,
    rows,
    clientConnected: true,
    sessions: [session],
    workspaces: defaultWorkspaces,
    wsBrowse: wsBrowse || {},
    me: {
      devices: defaultDevices,
      pairedDevices: defaultDevices.map((d) => ({ id: d.bindingId, label: d.label })),
    },
    modal: {
      kind: 'workspace',
      sessionKey: session.key,
      ...modal,
    },
  };
  return {
    state,
    draw() {},
    showNotice() {},
    api: async () => ({}),
    getNative: () => null,
    activeSession: () => session,
    refreshMe() {},
    loadWsDirs() {},
    bindWorkspace: async () => {},
    unpairDevice: async () => {},
    updatePcStatus() {},
  };
}

function assertItemFitsHorizontally(item, modalW) {
  const rightEdge = item.x + (item.width ?? String(item.text || '').length);
  assert.ok(
    item.x >= 1 && rightEdge <= modalW - 1,
    `item ${item.id} (${item.x}..${rightEdge}) must stay inside modal inner bounds 1..${modalW - 1}`
  );
}

test('workspace modal splits horizontally (stacked) on phones/narrow screens with full-width panes', async (t) => {
  installAppResolveHook(t);
  const { buildModalOverlay } = await import('./public/modules/modals.js');

  const ctx = makeWorkspaceCtx({ cols: 42, rows: 46 });
  const overlay = buildModalOverlay(ctx, ctx.state.modal);
  assert.equal(overlay.type, 'overlay');

  const box = overlay.items.find((i) => i.id === 'ws-box');
  assert.ok(box, 'ws-box must exist');
  assert.equal(box.dividers.length, 2, 'narrow workspace modal must have 2 horizontal dividers (mid + foot)');
  const [midDivY, footDivY] = box.dividers;
  assert.ok(midDivY > 2 && midDivY < footDivY, `expected 2 < midDivY(${midDivY}) < footDivY(${footDivY})`);
  assert.equal(overlay.items.some((i) => i.id === 'ws-col-div'), false, 'narrow modal must not draw vertical split');
  assert.equal(overlay.items.some((i) => i.id === 'ws-col-join'), false, 'narrow modal must not draw vertical split join');

  const tabsScroll = overlay.items.find((i) => i.id === 'ws-tabs-scroll');
  assert.ok(tabsScroll, 'ws-tabs-scroll must exist');
  assert.equal(tabsScroll.x, 2);
  assert.ok(tabsScroll.y + tabsScroll.height <= midDivY, 'tabs scroll must end above midDivY');
  assertItemFitsHorizontally(tabsScroll, overlay.width);

  const devSt = overlay.items.find((i) => i.id === 'wsp-dev-st');
  const devFolder = overlay.items.find((i) => i.id === 'wsp-dev-folder');
  const sharesLbl = overlay.items.find((i) => i.id === 'wsp-shares-lbl');
  const sharesScroll = overlay.items.find((i) => i.id === 'wsp-shares-scroll');
  const unpairBtn = overlay.items.find((i) => i.id === 'wsp-unpair');

  for (const item of [devSt, devFolder, sharesLbl, sharesScroll, unpairBtn]) {
    assert.ok(item, 'expected PC detail item to exist');
    assert.equal(item.x, 2, `${item.id} must start at left inner margin x=2`);
    assert.ok(item.y > midDivY && item.y < footDivY, `${item.id} (y=${item.y}) must sit between midDivY(${midDivY}) and footDivY(${footDivY})`);
    assertItemFitsHorizontally(item, overlay.width);
  }
  assert.ok(devSt.y < devFolder.y && devFolder.y < sharesLbl.y);
  assert.equal(sharesScroll.y, sharesLbl.y + 1);
  assert.ok(sharesScroll.y + sharesScroll.height <= unpairBtn.y, 'shares list must not overlap unpair button');
});

test('workspace modal handles unpair confirmation, ws tab, and short keyboard viewports on phones without overlap', async (t) => {
  installAppResolveHook(t);
  const { buildModalOverlay } = await import('./public/modules/modals.js');

  // Ultra-narrow unpair confirmation stacks yes/no on two rows without colliding
  const narrowCtx = makeWorkspaceCtx({
    cols: 28,
    rows: 26,
    modal: { confirmUnpairId: 'b2' },
  });
  const narrowOv = buildModalOverlay(narrowCtx, narrowCtx.state.modal);
  const [, narrowFootY] = narrowOv.items.find((i) => i.id === 'ws-box').dividers;
  const yesBtn = narrowOv.items.find((i) => i.id === 'wsp-unpair-yes');
  const noBtn = narrowOv.items.find((i) => i.id === 'wsp-unpair-no');
  assert.ok(yesBtn && noBtn);
  assert.ok(yesBtn.y < noBtn.y, 'ultra-narrow confirm buttons must stack on separate rows');
  assert.ok(noBtn.y < narrowFootY, 'cancel confirm button must stay above footer divider');

  // WS tab online on phone
  const wsCtx = makeWorkspaceCtx({
    cols: 40,
    rows: 34,
    modal: { tab: 'ws:ws1' },
    wsBrowse: {
      ws1: {
        relPath: 'sub',
        dirs: [{ name: 'alpha', relPath: 'sub/alpha' }, { name: 'beta', relPath: 'sub/beta' }],
        loading: false,
        loaded: true,
        error: '',
        newDirName: '',
      },
    },
  });
  const wsOv = buildModalOverlay(wsCtx, wsCtx.state.modal);
  const [wsMidY, wsFootY] = wsOv.items.find((i) => i.id === 'ws-box').dividers;
  const wsSt = wsOv.items.find((i) => i.id === 'wsw-st');
  const wsUp = wsOv.items.find((i) => i.id === 'wsw-up');
  const wsLbl = wsOv.items.find((i) => i.id === 'wsw-lbl');
  const wsDirs = wsOv.items.find((i) => i.id === 'wsw-dirs-scroll');
  const wsMkIn = wsOv.items.find((i) => i.id === 'wsw-mkdir-in');
  const wsMkBtn = wsOv.items.find((i) => i.id === 'wsw-mkdir-btn');
  for (const item of [wsSt, wsUp, wsLbl, wsDirs, wsMkIn, wsMkBtn]) {
    assert.ok(item, 'expected WS detail item to exist');
    assert.ok(item.y > wsMidY && item.y < wsFootY, `${item.id} must stay between midDivY and footDivY`);
    assertItemFitsHorizontally(item, wsOv.width);
  }
  assert.ok(wsDirs.y + wsDirs.height <= wsMkIn.y, 'dirs scroll must not overlap mkdir row');

  // Short viewport (e.g. mobile keyboard open)
  const shortCtx = makeWorkspaceCtx({ cols: 38, rows: 17 });
  const shortOv = buildModalOverlay(shortCtx, shortCtx.state.modal);
  const [sMidY, sFootY] = shortOv.items.find((i) => i.id === 'ws-box').dividers;
  const sTabs = shortOv.items.find((i) => i.id === 'ws-tabs-scroll');
  const sShares = shortOv.items.find((i) => i.id === 'wsp-shares-scroll');
  const sUnpair = shortOv.items.find((i) => i.id === 'wsp-unpair');
  assert.ok(sTabs.y >= 1 && sTabs.y + sTabs.height <= sMidY);
  assert.ok(sShares && sShares.height >= 1 && sShares.y + sShares.height <= sUnpair.y);
  assert.ok(sUnpair.y < sFootY);
});

test('workspace modal keeps side-by-side vertical split on wide desktop screens', async (t) => {
  installAppResolveHook(t);
  const { buildModalOverlay } = await import('./public/modules/modals.js');

  const ctx = makeWorkspaceCtx({ cols: 110, rows: 36 });
  const overlay = buildModalOverlay(ctx, ctx.state.modal);
  const box = overlay.items.find((i) => i.id === 'ws-box');
  assert.equal(box.dividers.length, 1, 'wide workspace modal must have only footer divider');
  const vline = overlay.items.find((i) => i.id === 'ws-col-div');
  const join = overlay.items.find((i) => i.id === 'ws-col-join');
  assert.ok(vline && join, 'wide modal must draw vertical divider and join');

  const tabsScroll = overlay.items.find((i) => i.id === 'ws-tabs-scroll');
  const devSt = overlay.items.find((i) => i.id === 'wsp-dev-st');
  assert.ok(tabsScroll.x + tabsScroll.width <= vline.x);
  assert.ok(devSt.x > vline.x);
  assertItemFitsHorizontally(devSt, overlay.width);
});
