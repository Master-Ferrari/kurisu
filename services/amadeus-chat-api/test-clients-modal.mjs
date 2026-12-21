import { DESKTOP_LATEST_VERSION } from './public/modules/desktop-release.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

function installAppResolveHook(t) {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const clean = spec.split('?')[0];
      if (clean.startsWith('/app/')) {
        return next(new URL('./public/' + clean.slice(5), import.meta.url).href, ctx);
      }
      if (spec !== clean) {
        return next(clean, ctx);
      }
      return next(spec, ctx);
    },
  });
  t.after(() => hook.deregister());
}

function makeCtx(overrides = {}) {
  const state = {
    cols: 100,
    rows: 40,
    platform: 'windows',
    desktopVersion: '3.10.6',
    desktopLatestVersion: DESKTOP_LATEST_VERSION,
    webLatestVersion: 999,
    selfUpdate: {},
    copiedCodeKey: '',
    me: { owner: 'u1' },
    ...(overrides.state || {}),
  };
  const rows = overrides.rows || { catalogRows: [], draftRows: [] };
  return {
    state,
    draw() {},
    showNotice() {},
    getNative: () => (overrides.native === undefined ? { selfUpdate: async () => {} } : overrides.native),
    downloadMediaFile() {},
    clientsStore: {
      state: { loading: false, catalog: [], drafts: [], official: null },
      getRows: () => rows,
      refresh() {},
    },
    copyTextToClipboard() {},
    reloadApp: overrides.reloadApp === undefined ? () => {} : overrides.reloadApp,
  };
}

function scrollById(overlay) {
  const scroll = overlay.items.find((i) => i.id === 'cli-scroll');
  assert.ok(scroll, 'cli-scroll exists');
  return Object.fromEntries(scroll.items.map((i) => [i.id, i]));
}

test('clients modal places reload UI beside self-update, highlights only update buttons, and omits update banner text', async (t) => {
  installAppResolveHook(t);
  const { buildClientsModal } = await import('./public/modules/clients-modal.js');
  const { PALETTE } = await import('./public/modules/constants.js');
  const { WEB_VERSION } = await import('./public/sdk/version.js');

  // 1. Both desktop and web UI outdated
  {
    const overlay = buildClientsModal(
      makeCtx({ state: { webLatestVersion: WEB_VERSION + 1 } }),
      {}
    );
    assert.ok(
      !overlay.items.some((i) => i.id === 'cli-reload-ui'),
      'reload UI button must not stay in modal header'
    );
    const items = scrollById(overlay);
    assert.ok(!items['cli-off-ver-status'], 'no separate update status text line');
    const titleStr = items['cli-off-title'].runs.map((r) => r.text).join('');
    assert.ok(!titleStr.includes('есть обновление'), 'title must not contain update status text');
    assert.ok(!titleStr.includes('перезапустить UI'), 'title must not contain reload status text');

    for (const id of ['cli-off-upd-ver', 'cli-off-web-upd']) {
      for (const run of items[id].runs) {
        assert.notEqual(run.color, PALETTE.amber, `${id} must not use color accent on text`);
      }
    }

    const updBtn = items['upd-auto'];
    const reloadBtn = items['cli-reload-ui'];
    assert.ok(updBtn && reloadBtn, 'both update and reload UI buttons present in card');
    assert.equal(updBtn.y, reloadBtn.y, 'reload UI placed next to update button');
    assert.equal(updBtn.color, PALETTE.green, 'desktop update button is highlighted');
    assert.equal(reloadBtn.color, PALETTE.green, 'reload UI button is highlighted when UI update exists');
    assert.equal(reloadBtn.text, '[↑ перезапуск UI]', 'reload UI button has arrow when UI update exists');
  }

  // 2. Only desktop outdated (UI up to date)
  {
    const overlay = buildClientsModal(
      makeCtx({ state: { webLatestVersion: WEB_VERSION } }),
      {}
    );
    const items = scrollById(overlay);
    assert.ok(!items['cli-off-ver-status'], 'no separate status line when desktop outdated');
    assert.equal(items['upd-auto'].color, PALETTE.green);
    assert.equal(items['cli-reload-ui'].text, '[перезапуск UI]');
    assert.equal(items['cli-reload-ui'].color, undefined);
  }

  // 3. Only web UI outdated (desktop up to date)
  {
    const overlay = buildClientsModal(
      makeCtx({ state: { desktopVersion: DESKTOP_LATEST_VERSION, desktopLatestVersion: DESKTOP_LATEST_VERSION, webLatestVersion: WEB_VERSION + 1 } }),
      {}
    );
    const items = scrollById(overlay);
    assert.ok(!items['upd-auto'], 'self-update button hidden when desktop up to date');
    assert.ok(!items['cli-off-ver-status'], 'no separate status line when UI outdated');
    assert.equal(items['cli-reload-ui'].text, '[↑ перезапуск UI]');
    assert.equal(items['cli-reload-ui'].color, PALETTE.green);
  }

  // 4. Alternative client with update: no status text, neutral version diff, bright update button
  {
    const overlay = buildClientsModal(
      makeCtx({
        state: { desktopVersion: DESKTOP_LATEST_VERSION, desktopLatestVersion: DESKTOP_LATEST_VERSION, webLatestVersion: WEB_VERSION },
        rows: {
          catalogRows: [
            {
              source: 'catalog',
              id: 'alt1',
              name: 'alt client',
              version: '1.2.0',
              installed: true,
              installedVersion: '1.1.0',
              hasUpdate: true,
              updatedAt: Date.now(),
            },
          ],
          draftRows: [],
        },
      }),
      {}
    );
    const items = scrollById(overlay);
    const lblText = items['cli-lbl-catalog:alt1'].runs.map((r) => r.text).join('');
    assert.ok(!lblText.includes('есть обновление'), 'alt client omits update status text');
    for (const run of items['cli-upd-ver-catalog:alt1'].runs) {
      assert.notEqual(run.color, PALETTE.amber, 'alt client version diff has no amber text');
    }
    assert.equal(items['cli-upd-catalog:alt1'].color, PALETTE.green, 'alt client update button is highlighted');
  }
});
