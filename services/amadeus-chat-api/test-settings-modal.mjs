import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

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

function makeCtx(overrides = {}) {
  let draws = 0;
  const state = {
    cols: 68,
    rows: 26,
    fontSize: 14,
    boxGap: 2,
    desktopVersion: '2.9.0',
    me: { username: 'kurisu' },
    modal: { kind: 'footer-settings', tab: 'appearance' },
    ...(overrides.state || {}),
  };
  return {
    state,
    get draws() { return draws; },
    draw() { draws++; },
    getNative: () => overrides.native ?? null,
    fontSizes: [10, 12, 14, 16, 18],
    activeFont: () => ({ id: 'jetbrains-mono', label: 'jetbrains' }),
    activeTheme: () => ({ id: 'amadeus', label: 'Amadeus' }),
    stepFontSize() {},
    stepBoxGap() {},
    applyFontFamily() {},
    applyTheme() {},
    copyClientLogs() {},
    openHelpModal() {},
    openPromptTemplatesModal() {},
    openMcpModal() {},
    openLegacyPluginSettings: overrides.openLegacyPluginSettings || (() => {}),
    pluginRuntime: overrides.pluginRuntime || { getSettingsTabs: () => [] },
    ...overrides,
    state,
  };
}

test('settings modal uses rising admin-style chrome tabs on compact/medium screens', async (t) => {
  installAppResolveHook(t);
  const { buildSettingsModal } = await import('./public/modules/settings-modal.js');

  const ctx = makeCtx({ state: { cols: 64, rows: 24, modal: { kind: 'footer-settings', tab: 'appearance' } } });
  const overlay = buildSettingsModal(ctx, ctx.state.modal);

  assert.equal(overlay.type, 'overlay');
  assert.equal(overlay.background, 'transparent');

  const box = overlay.items.find((i) => i.id === 'fm-box');
  assert.equal(box.y, 2);
  assert.ok(box.bg, 'modal box should fill solid background over transparent overlay');

  const closeBtn = overlay.items.find((i) => i.id === 'fm-close');
  assert.equal(closeBtn.y, 2);

  // Rising tabs sit above box at y=0,1 and join cleanly at y=2
  const tabAppTop = overlay.items.find((i) => i.id === 'fm-tab-top-appearance');
  const tabAppBtn = overlay.items.find((i) => i.id === 'fm-tab-appearance');
  const tabAppJoin = overlay.items.find((i) => i.id === 'fm-tab-join-appearance');
  const tabOtherJl = overlay.items.find((i) => i.id === 'fm-tab-jl-other');
  assert.equal(tabAppTop.y, 0);
  assert.equal(tabAppBtn.y, 1);
  assert.equal(tabAppJoin.y, 2);
  assert.ok(tabAppJoin.text.startsWith('╯') && tabAppJoin.text.endsWith('╰'));
  assert.equal(tabOtherJl.y, 2);
  assert.equal(tabOtherJl.text, '┴');

  // Appearance controls live inside fm-scroll
  const scroll = overlay.items.find((i) => i.id === 'fm-scroll');
  assert.ok(scroll.items.some((i) => i.id === 'fm-fs-minus'));
  assert.ok(scroll.items.some((i) => i.id === 'fm-ff-menu'));
  assert.ok(scroll.items.some((i) => i.id === 'fm-th-menu'));
  assert.ok(scroll.items.some((i) => i.id === 'fm-bg-plus'));
  assert.ok(!scroll.items.some((i) => i.id === 'fm-copy-logs'));

  // Clicking second tab switches to 'other'
  const tabOtherBtn = overlay.items.find((i) => i.id === 'fm-tab-other');
  tabOtherBtn.onActivate();
  assert.equal(ctx.state.modal.tab, 'other');

  const overlay2 = buildSettingsModal(ctx, ctx.state.modal);
  const scroll2 = overlay2.items.find((i) => i.id === 'fm-scroll');
  assert.ok(scroll2.items.some((i) => i.id === 'fm-splash'));
  assert.ok(scroll2.items.some((i) => i.id === 'fm-help'));
  assert.ok(scroll2.items.some((i) => i.id === 'fm-prompt-templates'));
  assert.ok(scroll2.items.some((i) => i.id === 'fm-copy-logs'));
  assert.ok(scroll2.items.some((i) => i.id === 'fm-user'));
});

test('settings modal uses horizontal tab scroll without overlapping close button when many plugins overflow', async (t) => {
  installAppResolveHook(t);
  const { buildSettingsModal } = await import('./public/modules/settings-modal.js');

  const plugins = Array.from({ length: 8 }, (_, idx) => ({
    pluginId: `plg-${idx}`,
    tabId: `plugin:plg-${idx}`,
    title: `плагин номер ${idx}`,
    name: `плагин номер ${idx}`,
    description: '',
    mode: 'legacy',
    spec: null,
  }));

  const ctx = makeCtx({
    state: { cols: 48, rows: 22, modal: { kind: 'footer-settings', tab: 'appearance' } },
    pluginRuntime: { getSettingsTabs: () => plugins },
  });
  const overlay = buildSettingsModal(ctx, ctx.state.modal);
  const tabScroll = overlay.items.find((i) => i.id === 'fm-tabs-scroll');
  const closeBtn = overlay.items.find((i) => i.id === 'fm-close');
  const leftBtn = overlay.items.find((i) => i.id === 'fm-tabs-left');
  const rightBtn = overlay.items.find((i) => i.id === 'fm-tabs-right');

  assert.ok(tabScroll && tabScroll.axis === 'x');
  assert.equal(tabScroll.railPosition, 'none', 'tab strip must hide scrollbar rail so top frame border joins cleanly');
  assert.equal(tabScroll.height, 3);
  assert.equal(leftBtn, undefined, 'tab strip must not render left arrow button');
  assert.equal(rightBtn, undefined, 'tab strip must not render right arrow button');
  assert.ok(tabScroll.x + tabScroll.width <= closeBtn.x, 'tab scroll rail must not overlap (×) button');

  const activeJoin = tabScroll.items.find((i) => i.id === 'fm-tab-join-appearance');
  const otherJoin = tabScroll.items.find((i) => i.id === 'fm-tab-join-other');
  assert.ok(activeJoin && activeJoin.y === 2 && activeJoin.text.startsWith('╯') && activeJoin.text.endsWith('╰'));
  assert.ok(otherJoin && otherJoin.y === 2 && otherJoin.text.startsWith('┴') && otherJoin.text.endsWith('┴'));
  assert.ok(activeJoin.bg && otherJoin.bg, 'tab join cells must have opaque background over box top border');
});

test('settings modal switches to FrameMono wiki sidebar layout when horizontal space is wide', async (t) => {
  installAppResolveHook(t);
  const { buildSettingsModal, SETTINGS_WIDE_MIN_COLS } = await import('./public/modules/settings-modal.js');

  const ctx = makeCtx({
    state: { cols: SETTINGS_WIDE_MIN_COLS + 16, rows: 30, modal: { kind: 'footer-settings', tab: 'appearance' } },
  });
  const overlay = buildSettingsModal(ctx, ctx.state.modal);

  assert.equal(overlay.background, undefined, 'wide wiki layout fills two touching boxes cleanly');
  const navBox = overlay.items.find((i) => i.id === 'fm-nav-box');
  const bodyBox = overlay.items.find((i) => i.id === 'fm-box');
  const navScroll = overlay.items.find((i) => i.id === 'fm-nav-scroll');
  const bodyScroll = overlay.items.find((i) => i.id === 'fm-scroll');

  assert.ok(navBox && bodyBox);
  assert.equal(navBox.x, 0);
  assert.equal(bodyBox.x, navBox.width, 'nav and body boxes must touch with zero gap');
  assert.equal(navBox.height, bodyBox.height);
  assert.equal(navScroll.fixedWidth, true);
  assert.equal(bodyScroll.fixedWidth, true);
  assert.equal(bodyBox.title, 'вид');

  const curText = navScroll.items.find((i) => i.id === 'fm-nav-current');
  assert.equal(curText.text, 'вид');
  const otherBtn = navScroll.items.find((i) => i.id === 'fm-nav-tab-other');
  assert.ok(otherBtn);
  otherBtn.onActivate();
  assert.equal(ctx.state.modal.tab, 'other');

  const overlay2 = buildSettingsModal(ctx, ctx.state.modal);
  assert.equal(overlay2.items.find((i) => i.id === 'fm-box').title, 'прочее');
});

test('settings modal renders embedded UI, declarative, and legacy plugin tabs with lifecycle hooks', async (t) => {
  installAppResolveHook(t);
  const { buildSettingsModal } = await import('./public/modules/settings-modal.js');

  let opened = 0;
  let closed = 0;
  let toggledTo = null;
  let steppedTo = null;
  let footerClicked = false;
  let legacyOpenedId = '';

  const plugins = [
    {
      pluginId: 'custom-ui',
      tabId: 'plugin:custom-ui',
      title: 'кастом',
      name: 'кастом',
      description: '',
      mode: 'embedded',
      spec: {
        onOpen() { opened++; },
        onClose() { closed++; },
        render({ width }) {
          return {
            items: [{ id: 'custom-hello', type: 'text', x: 2, y: 1, width: width - 4, text: 'привет из плагина' }],
            contentRows: 4,
            footer: [
              { id: 'reset', text: 'сброс', onActivate() {} },
              { id: 'save', text: 'сохранить', intent: 'success', onActivate() { footerClicked = true; } },
            ],
          };
        },
      },
    },
    {
      pluginId: 'decl-plg',
      tabId: 'plugin:decl-plg',
      title: 'деклар',
      name: 'деклар',
      description: '',
      mode: 'embedded',
      spec: {
        controls: [
          { type: 'heading', text: 'основное' },
          { type: 'toggle', id: 'auto', label: 'авторежим', value: false, onChange: (v) => { toggledTo = v; } },
          { type: 'stepper', id: 'lim', label: 'лимит', value: 10, min: 5, max: 20, step: 5, onChange: (v) => { steppedTo = v; } },
        ],
      },
    },
    {
      pluginId: 'legacy-plg',
      tabId: 'plugin:legacy-plg',
      title: 'старый',
      name: 'старый плагин',
      description: 'описание старого плагина',
      mode: 'legacy',
      spec: null,
    },
    {
      pluginId: 'broken-plg',
      tabId: 'plugin:broken-plg',
      title: 'сломанный',
      name: 'сломанный',
      description: '',
      mode: 'embedded',
      spec: {
        render() { throw new Error('boom'); },
      },
    },
  ];

  const ctx = makeCtx({
    state: { cols: 100, rows: 30, modal: { kind: 'footer-settings', tab: 'plugin:custom-ui' } },
    openLegacyPluginSettings: (id) => { legacyOpenedId = id; },
    pluginRuntime: { getSettingsTabs: () => plugins },
  });

  // 1. Embedded custom UI tab
  const ov1 = buildSettingsModal(ctx, ctx.state.modal);
  assert.equal(opened, 1);
  assert.equal(closed, 0);
  assert.ok(ov1.items.find((i) => i.id === 'fm-scroll').items.some((i) => i.id === 'custom-hello'));
  const saveBtn = ov1.items.find((i) => i.id === 'fm-foot-save');
  const resetBtn = ov1.items.find((i) => i.id === 'fm-foot-reset');
  const sep = ov1.items.find((i) => i.id === 'fm-foot-sep-0');
  assert.ok(saveBtn && resetBtn && sep, 'footer buttons and separator should render on bottom border');
  assert.equal(sep.x + 3, saveBtn.x);
  assert.equal(resetBtn.x + resetBtn.text.length, sep.x);
  saveBtn.onActivate();
  assert.equal(footerClicked, true);

  // 2. Switch to declarative tab -> triggers onClose on custom-ui
  ov1.items.find((i) => i.id === 'fm-nav-scroll').items.find((i) => i.id === 'fm-nav-tab-plugin:decl-plg').onActivate();
  assert.equal(closed, 1);
  assert.equal(ctx.state.modal.tab, 'plugin:decl-plg');
  const ov2 = buildSettingsModal(ctx, ctx.state.modal);
  const declItems = ov2.items.find((i) => i.id === 'fm-scroll').items;
  declItems.find((i) => i.id === 'ps-tg-auto').onActivate();
  declItems.find((i) => i.id === 'ps-st-plus-lim').onActivate();
  assert.equal(toggledTo, true);
  assert.equal(steppedTo, 15);

  // 3. Legacy plugin tab
  ctx.state.modal.tab = 'plugin:legacy-plg';
  const ov3 = buildSettingsModal(ctx, ctx.state.modal);
  const legacyItems = ov3.items.find((i) => i.id === 'fm-scroll').items;
  legacyItems.find((i) => i.id === 'fm-plugin-legacy-open').onActivate();
  assert.equal(legacyOpenedId, 'legacy-plg');

  // 4. Error boundary on broken plugin tab
  ctx.state.modal.tab = 'plugin:broken-plg';
  const ov4 = buildSettingsModal(ctx, ctx.state.modal);
  const errItems = ov4.items.find((i) => i.id === 'fm-scroll').items;
  assert.ok(errItems.some((i) => i.text.includes('boom')));

  // 5. Fallback to appearance when plugin tab disappears
  ctx.state.modal.tab = 'plugin:removed';
  const ov5 = buildSettingsModal(ctx, ctx.state.modal);
  assert.equal(ctx.state.modal.tab, 'appearance');
  assert.equal(ov5.items.find((i) => i.id === 'fm-box').title, 'вид');
});

test('plugin-runtime exposes amadeus.settings and filters getSettingsTabs to active plugins with settings', async (t) => {
  installAppResolveHook(t);
  const { createPluginRuntime } = await import('./public/modules/plugin-runtime.js');
  const prevStorage = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  let openedTabPluginId = '';
  const runtime = createPluginRuntime({
    getOwner: () => 'tester',
    getClientId: () => 'c1',
    getClientEnv: () => ({ platform: 'web', desktopVersion: '' }),
    getHostContext: () => ({ state: {}, PALETTE: {} }),
    draw() {},
    showNotice() {},
    openPluginSettingsTab: (id) => { openedTabPluginId = id; },
  });

  try {
    // Plugin with amadeus.settings.setTab
    const ok1 = await runtime.applyBundleLocally(
      {
        id: 'cfg-plg',
        name: 'настраиваемый',
        code: `export default function (amadeus) {
          amadeus.settings.setTab({
            title: 'мой конфиг',
            controls: [{ type: 'toggle', id: 'on', label: 'вкл', value: true }],
          });
          amadeus.settings.open();
        }`,
      },
      { notify: false }
    );
    assert.equal(ok1, true);
    assert.equal(openedTabPluginId, 'cfg-plg');
    assert.equal(runtime.hasSettingsTab('cfg-plg'), true);

    // Plugin without any settings
    const ok2 = await runtime.applyBundleLocally(
      {
        id: 'silent-plg',
        name: 'тихий',
        code: `export default function () {}`,
      },
      { notify: false }
    );
    assert.equal(ok2, true);
    assert.equal(runtime.hasSettingsTab('silent-plg'), false);

    // Only cfg-plg appears in getSettingsTabs
    const tabs = runtime.getSettingsTabs();
    assert.equal(tabs.length, 1);
    assert.equal(tabs[0].pluginId, 'cfg-plg');
    assert.equal(tabs[0].tabId, 'plugin:cfg-plg');
    assert.equal(tabs[0].title, 'мой конфиг');
    assert.equal(tabs[0].mode, 'embedded');

    const unified = runtime.getUnifiedList();
    assert.equal(unified.find((r) => r.id === 'cfg-plg')?.hasSettings, true);
    assert.equal(unified.find((r) => r.id === 'silent-plg')?.hasSettings, false);

    // Disabling plugin removes its tab
    await runtime.setEnabled('cfg-plg', false);
    assert.equal(runtime.getSettingsTabs().length, 0);
    assert.equal(runtime.hasSettingsTab('cfg-plg'), false);
  } finally {
    runtime.stopAll();
    globalThis.localStorage = prevStorage;
  }
});

test('runIsolated bridges amadeus.settings RPC and control callbacks cleanly', async () => {
  const { runIsolated } = await import('./public/modules/plugin-isolated.js');
  const prevWorker = globalThis.Worker;
  let capturedTab = null;
  let cleared = 0;
  let opened = 0;
  let workerInstance = null;

  class MockWorker {
    constructor(url) {
      this.url = url;
      this.postedToWorker = [];
      this.onmessage = null;
      this.onerror = null;
      workerInstance = this;
    }
    postMessage(msg) {
      this.postedToWorker.push(msg);
      if (msg.url) {
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              n: 1,
              op: 'settings-set',
              args: [{
                title: 'изолированный',
                controls: [{ key: 'c:0', type: 'toggle', id: 'flag', label: 'флаг', value: false, hasChange: true }],
                footer: [{ key: 'f:0', id: 'save', text: 'сохранить', hasActivate: true }],
                hasOpen: true,
                hasClose: true,
              }],
            },
          });
          this.onmessage?.({ data: { n: 2, op: 'settings-open', args: [] } });
          this.onmessage?.({ data: { ready: true } });
        });
      }
    }
    terminate() {}
  }

  globalThis.Worker = MockWorker;
  const cleanups = new Set();
  try {
    const handle = {
      id: 'iso-cfg',
      name: 'изолированный',
      native: { available: false },
      webview: { available: false },
      settings: {
        setTab(spec) { capturedTab = spec; },
        clearTab() { cleared++; },
        open() { opened++; },
      },
    };
    await runIsolated('export default () => {}', handle, cleanups);
    assert.ok(capturedTab);
    assert.equal(capturedTab.title, 'изолированный');
    assert.equal(opened, 1);

    capturedTab.onOpen();
    capturedTab.controls[0].onChange(true);
    capturedTab.footer[0].onActivate();
    capturedTab.onClose();

    const actions = workerInstance.postedToWorker.filter((m) => m.settingsAction);
    assert.deepEqual(actions, [
      { settingsAction: { kind: 'open' } },
      { settingsAction: { key: 'c:0', kind: 'onChange', value: true } },
      { settingsAction: { key: 'f:0', kind: 'onActivate' } },
      { settingsAction: { kind: 'close' } },
    ]);

    for (const fn of cleanups) fn();
    assert.ok(cleared >= 1);
  } finally {
    globalThis.Worker = prevWorker;
  }
});

test('renderPluginSettingsControls supports textarea, stepper suffix, and per-control hint', async (t) => {
  installAppResolveHook(t);
  const { renderPluginSettingsControls } = await import('./public/modules/settings-modal.js');

  let typed = '';
  const built = renderPluginSettingsControls(
    [
      { type: 'stepper', id: 'delay', label: 'задержка', value: 15, min: 5, max: 60, step: 5, suffix: 'сек', hint: 'интервал проверки' },
      { type: 'textarea', id: 'prompt', label: 'шаблон', value: 'привет', rows: 4, hint: 'можно несколько строк', onInput: (v) => { typed = v; } },
    ],
    { width: 48 }
  );

  const valItem = built.items.find((i) => i.id === 'ps-st-val-delay');
  const plusBtn = built.items.find((i) => i.id === 'ps-st-plus-delay');
  assert.equal(valItem.text, '15 сек');
  assert.ok(plusBtn.x > valItem.x + valItem.width, '[+] button should shift past suffix cleanly');
  assert.ok(built.items.some((i) => i.id === 'ps-hint-delay-0' && i.text.includes('интервал проверки')));

  const area = built.items.find((i) => i.id === 'ps-ta-prompt');
  assert.equal(area.type, 'textarea');
  assert.equal(area.height, 4);
  area.onInput('обновлено');
  assert.equal(typed, 'обновлено');
  assert.ok(built.items.some((i) => i.id === 'ps-hint-prompt-0' && i.text.includes('несколько строк')));
});

test('plugins-registry enforces unified settings policy on draft and publish without breaking dispatchers', async () => {
  const { createPluginsRegistry, validatePluginSettingsPolicy } = await import('./plugins-registry.mjs');

  const legacyCode = `export default function (amadeus) {
    amadeus.addEventListener(window, 'amadeus:open-plugin-settings', (e) => { e.preventDefault(); });
  }`;
  const unifiedCode = `export default function (amadeus) {
    amadeus.settings.setTab({ controls: [{ type: 'toggle', id: 'on', label: 'вкл', value: true }] });
  }`;
  const dispatcherCode = `export default function () {
    window.dispatchEvent(new CustomEvent('amadeus:open-plugin-settings', { detail: 'x', cancelable: true }));
  }`;
  const noSettingsCode = `export default function () {}`;

  assert.equal(validatePluginSettingsPolicy(legacyCode).ok, false);
  assert.match(validatePluginSettingsPolicy(legacyCode).error, /amadeus\.settings\.setTab/);
  assert.equal(validatePluginSettingsPolicy(unifiedCode).ok, true);
  assert.equal(validatePluginSettingsPolicy(dispatcherCode).ok, true);
  assert.equal(validatePluginSettingsPolicy(noSettingsCode).ok, true);

  const reg = createPluginsRegistry();
  const validAgentsMd = 'Мотивация: тест единого формата настроек плагинов Amadeus и проверки политики.';
  assert.throws(
    () => reg.saveDraft({ owner: '1001001', authorName: 'alice', id: 'old-cfg', name: 'старый', code: legacyCode, agentsMd: validAgentsMd }),
    /amadeus\.settings\.setTab/
  );
  assert.throws(
    () => reg.publish({ owner: '1001001', authorName: 'alice', id: 'old-cfg', name: 'старый', code: legacyCode, agentsMd: validAgentsMd }),
    /amadeus\.settings\.setTab/
  );
  const saved = reg.saveDraft({ owner: '1001001', authorName: 'alice', id: 'new-cfg', name: 'новый', code: unifiedCode, agentsMd: validAgentsMd });
  assert.equal(saved.plugin.id, 'new-cfg');
  const savedDispatcher = reg.saveDraft({ owner: '1001001', authorName: 'alice', id: 'showcase-cfg', name: 'витрина', code: dispatcherCode, agentsMd: validAgentsMd });
  assert.equal(savedDispatcher.plugin.id, 'showcase-cfg');
});

test('settings modal passes exact layout, innerX/innerW, ui helpers, and guaranteed bounds to plugin render', async (t) => {
  installAppResolveHook(t);
  const { buildSettingsModal, SETTINGS_BODY_BOUNDS } = await import('./public/modules/settings-modal.js');

  const seen = [];
  const plugin = {
    pluginId: 'tbl-plg',
    tabId: 'plugin:tbl-plg',
    title: 'таблица',
    name: 'таблица',
    description: '',
    mode: 'embedded',
    spec: {
      render(rctx) {
        seen.push(rctx);
        return {
          items: [
            { id: 't-box', type: 'box', x: rctx.innerX, y: 1, width: rctx.innerW, height: 5, dividers: [2] },
          ],
          contentRows: 7,
        };
      },
    },
  };

  for (const [cols, rows, expectedLayout] of [
    [28, 14, 'tabs'],
    [60, 24, 'tabs'],
    [84, 30, 'sidebar'],
    [140, 42, 'sidebar'],
  ]) {
    const ctx = makeCtx({
      state: { cols, rows, modal: { kind: 'footer-settings', tab: 'plugin:tbl-plg' } },
      pluginRuntime: { getSettingsTabs: () => [plugin] },
    });
    buildSettingsModal(ctx, ctx.state.modal);
    const r = seen.at(-1);
    assert.equal(r.layout, expectedLayout);
    assert.deepEqual(r.bounds, SETTINGS_BODY_BOUNDS);
    assert.ok(r.width >= SETTINGS_BODY_BOUNDS.minWidth && r.width <= SETTINGS_BODY_BOUNDS.maxWidth);
    assert.ok(r.height >= SETTINGS_BODY_BOUNDS.minHeight && r.height <= SETTINGS_BODY_BOUNDS.maxHeight);
    if (expectedLayout === 'sidebar') {
      assert.ok(r.width >= SETTINGS_BODY_BOUNDS.wideMinWidth);
    }
    assert.equal(r.innerW, r.width - r.innerX * 2);
    assert.equal(typeof r.ui.textWidth, 'function');
    assert.equal(typeof r.ui.fitText, 'function');
    assert.equal(typeof r.ui.wrapWords, 'function');
  }
});

test('sanitizeIsolatedFrameItems allows full FrameMono table primitives and strips unsafe items', async () => {
  const { sanitizeIsolatedFrameItems } = await import('./public/modules/plugin-isolated.js');
  const events = [];
  const dispatch = (key, kind, val) => events.push({ key, kind, val });

  const sanitized = sanitizeIsolatedFrameItems(
    [
      { key: 'i:0', id: 'tbl', type: 'box', x: 2, y: 1, width: 40, height: 6, dividers: [2], color: '#452e5c' },
      { key: 'i:1', id: 'r1', type: 'rich', x: 4, y: 2, width: 30, runs: [{ text: 'ключ', color: '#ffd18c' }, { text: ' · ок', color: '#8ee0a8' }] },
      { key: 'i:2', id: 'btn', type: 'button', x: 4, y: 4, text: '[применить]', intent: 'success', hasActivate: true },
      { key: 'i:3', id: 'mnu', type: 'menu', x: 18, y: 4, text: '[режим]', options: [{ key: 'm:3:0', text: 'авто', selected: true, hasActivate: true }] },
      { key: 'i:4', id: 'in1', type: 'input', x: 4, y: 5, width: 20, value: 'a', hasInput: true, hasSubmit: true },
      { key: 'i:5', id: 'ok-lnk', type: 'link', x: 4, y: 6, text: '[сайт]', href: 'https://example.org' },
      { key: 'i:6', id: 'bad-lnk', type: 'link', x: 4, y: 7, text: '[xss]', href: 'javascript:alert(1)' },
      { key: 'i:7', id: 'bad-if', type: 'iframe', x: 0, y: 0, width: 10, height: 10, src: 'https://evil.test' },
      { key: 'i:8', id: 'bad-ov', type: 'overlay', x: 0, y: 0, width: 10, height: 10, items: [] },
    ],
    dispatch
  );

  assert.deepEqual(sanitized.map((it) => it.id), ['tbl', 'r1', 'btn', 'mnu', 'in1', 'ok-lnk']);
  sanitized.find((i) => i.id === 'btn').onActivate();
  sanitized.find((i) => i.id === 'mnu').options[0].onActivate();
  sanitized.find((i) => i.id === 'in1').onInput('abc');
  sanitized.find((i) => i.id === 'in1').onSubmit('abc');
  assert.deepEqual(events, [
    { key: 'i:2', kind: 'onActivate', val: undefined },
    { key: 'm:3:0', kind: 'onActivate', val: undefined },
    { key: 'i:4', kind: 'onInput', val: 'abc' },
    { key: 'i:4', kind: 'onSubmit', val: 'abc' },
  ]);
});

test('runIsolated bridges full FrameMono render(ctx) with viewport bounds, deduped renders, and resize', async () => {
  const { runIsolated } = await import('./public/modules/plugin-isolated.js');
  const prevWorker = globalThis.Worker;
  let capturedTab = null;
  let redraws = 0;
  let closed = 0;
  let workerInstance = null;

  class MockWorker {
    constructor(url) {
      this.url = url;
      this.postedToWorker = [];
      this.onmessage = null;
      this.onerror = null;
      workerInstance = this;
    }
    postMessage(msg) {
      this.postedToWorker.push(msg);
      if (msg.url) {
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              n: 1,
              op: 'settings-set',
              args: [{ mode: 'render', title: 'таблица', footer: [{ key: 'f:0', id: 'save', text: 'сохранить', hasActivate: true }], hasOpen: true, hasClose: true }],
            },
          });
          this.onmessage?.({ data: { ready: true } });
        });
      } else if (msg.settingsRender) {
        const r = msg.settingsRender;
        this.onmessage?.({
          data: {
            settingsFrame: {
              items: [
                { key: 'i:0', id: 'tbl', type: 'box', x: r.innerX, y: 1, width: r.innerW, height: 5, dividers: [2] },
                { key: 'i:1', id: 'act', type: 'button', x: r.innerX + 2, y: 3, text: '[жми]', hasActivate: true },
              ],
              contentRows: 7,
            },
          },
        });
      }
    }
    terminate() {}
  }

  globalThis.Worker = MockWorker;
  const cleanups = new Set();
  try {
    const handle = {
      id: 'iso-table',
      name: 'таблица',
      native: { available: false },
      webview: { available: false },
      settings: {
        setTab(spec) { capturedTab = spec; },
        clearTab() {},
        redraw() { redraws++; },
        open() {},
        close() { closed++; },
      },
    };
    await runIsolated('export default () => {}', handle, cleanups);
    assert.ok(capturedTab && typeof capturedTab.render === 'function');

    const ctx1 = {
      width: 58,
      height: 18,
      innerX: 2,
      innerW: 54,
      layout: 'sidebar',
      bounds: { minWidth: 22, maxWidth: 66, wideMinWidth: 54, minHeight: 5, maxHeight: 24 },
      palette: { background: '#130e20', foreground: '#eee2ee', amber: '#ffd18c', line: '#452e5c' },
    };
    const res1 = capturedTab.render(ctx1);
    assert.equal(res1.items.length, 2);
    assert.equal(res1.items[0].width, 54);
    assert.equal(res1.footer.length, 1);
    assert.equal(redraws, 1);

    // Calling render again with identical viewport must NOT re-post settingsRender (no loop!)
    capturedTab.render(ctx1);
    const renderCalls1 = workerInstance.postedToWorker.filter((m) => m.settingsRender);
    assert.equal(renderCalls1.length, 1);

    // Resizing viewport posts a fresh settingsRender and updates table width
    const res2 = capturedTab.render({ ...ctx1, width: 34, innerW: 30, layout: 'tabs' });
    assert.equal(res2.items[0].width, 30);
    assert.equal(workerInstance.postedToWorker.filter((m) => m.settingsRender).length, 2);

    // Clicking rendered button forwards settingsAction back to worker
    res2.items[1].onActivate();
    assert.ok(workerInstance.postedToWorker.some((m) => m.settingsAction?.key === 'i:1' && m.settingsAction?.kind === 'onActivate'));

    // settings-close RPC reaches handle.settings.close
    workerInstance.onmessage({ data: { n: 99, op: 'settings-close', args: [] } });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(closed, 1);

    for (const fn of cleanups) fn();
  } finally {
    globalThis.Worker = prevWorker;
  }
});

test('settings modal includes dedicated mcp tab with built-in/local/other-pc sections and 2x2 manual-add modal', async (t) => {
  installAppResolveHook(t);
  const { buildSettingsModal } = await import('./public/modules/settings-modal.js');
  const { buildMcpModal, MCP_AGENT_PROMPT } = await import('./public/modules/mcp-modal.js');

  let copied = '';
  let openedFile = 0;
  const devices = [
    { bindingId: '11111111-1111-1111-1111-111111111111', deviceId: 'dev-1', number: 1, label: 'DESKTOP-MAIN', online: true, mcpOnline: true, mcps: [{ name: 'blender', transport: 'stdio' }] },
    { bindingId: '22222222-2222-2222-2222-222222222222', deviceId: 'dev-2', number: 2, label: 'LAPTOP-WORK', online: false, mcpOnline: false, mcps: [{ name: 'cinema4d', transport: 'http' }] },
  ];
  const ctx = makeCtx({
    native: {
      listMcpServers: () => [],
      saveMcpServer: async () => [],
      importMcpJson: async () => [],
      openMcpConfigFile: async () => { openedFile++; },
    },
    copyTextToClipboard: (txt) => { copied = txt; },
    showNotice() {},
    state: {
      cols: 90,
      rows: 30,
      clientConnected: true,
      pcMount: {
        connected: true,
        bindingId: '11111111-1111-1111-1111-111111111111',
        deviceId: 'dev-1',
        deviceLabel: 'DESKTOP-MAIN',
      },
      localMcps: [{ name: 'blender', transport: 'stdio', enabled: true, command: 'uvx', args: ['blender-mcp'] }],
      me: { owner: '1', username: 'kurisu', devices, pairedDevices: devices.map((d) => ({ id: d.bindingId, label: d.label })), mcpDescriptions: {} },
      modal: { kind: 'footer-settings', tab: 'other' },
    },
  });

  // 1. "прочее" must no longer contain the old [подключенные мсп] button
  const otherOv = buildSettingsModal(ctx, ctx.state.modal);
  const otherScroll = otherOv.items.find((i) => i.id === 'fm-scroll');
  assert.equal(otherScroll.items.some((i) => i.id === 'fm-mcp'), false);

  // 2. Nav has dedicated "мсп" tab and switching opens it
  const navScroll = otherOv.items.find((i) => i.id === 'fm-nav-scroll');
  const mcpTabBtn = navScroll.items.find((i) => i.id === 'fm-nav-tab-mcp');
  assert.ok(mcpTabBtn);
  assert.equal(mcpTabBtn.text, '[мсп]');
  mcpTabBtn.onActivate();
  assert.equal(ctx.state.modal.tab, 'mcp');

  const mcpOv = buildSettingsModal(ctx, ctx.state.modal);
  assert.equal(mcpOv.items.find((i) => i.id === 'fm-box').title, 'мсп');
  const mcpScroll = mcpOv.items.find((i) => i.id === 'fm-scroll');
  const headings = mcpScroll.items.filter((i) => i.id.endsWith('-heading') || i.id.startsWith('mcp-dev-heading-'));
  assert.deepEqual(
    headings.map((h) => h.text.replace(/─/g, '').trim()),
    ['локальные мсп на пк1', 'локальные мсп на пк2', 'штатные мсп Amadeus', 'мсп плагинов']
  );
  for (const h of headings) {
    assert.match(h.text, /^─ [^─]+ ─*$/, `heading must have spaces around title: ${h.text}`);
  }

  // All 4 штатные MCPs (plugins, clients, pages, mcp) are rendered with (запретить) and without "для этого чата"
  for (const name of ['plugins', 'clients', 'pages', 'mcp']) {
    const line = mcpScroll.items.find((i) => i.id === `mcp-builtin-${name}`);
    assert.ok(line, `missing builtin ${name}`);
    assert.equal(line.text, `• ${name}`);
    const btn = mcpScroll.items.find((i) => i.id === `mcp-builtin-toggle-${name}`);
    assert.equal(btn?.text, '[запретить]');
  }
  // Other user device's MCP is shown too
  assert.ok(mcpScroll.items.some((i) => i.id === 'mcp-dev-name-22222222-2222-2222-2222-222222222222-cinema4d'));

  // Footer contains ONLY (ручное добавление)
  const footerBtns = mcpOv.items.filter((i) => i.type === 'button' && i.id.startsWith('fm-foot-'));
  assert.equal(footerBtns.length, 1);
  assert.equal(footerBtns[0].text, '[ручное добавление]');

  // 3. Clicking (ручное добавление) opens compact 2x2 modal without extra vertical padding
  footerBtns[0].onActivate();
  assert.equal(ctx.state.modal.kind, 'mcp-add-menu');
  const addOv = buildMcpModal(ctx, ctx.state.modal);
  assert.equal(addOv.height, 4, '2x2 modal must have zero extra vertical padding (top border + 2 rows + bottom border)');
  const bFields = addOv.items.find((i) => i.id === 'mcp-add-fields');
  const bJson = addOv.items.find((i) => i.id === 'mcp-add-json');
  const bFile = addOv.items.find((i) => i.id === 'mcp-add-file');
  const bPrompt = addOv.items.find((i) => i.id === 'mcp-add-prompt');
  assert.equal(bFields.text, '[раздельные поля]');
  assert.equal(bJson.text, '[вставить json]');
  assert.equal(bFile.text, '[найти полный mcp.json]');
  assert.equal(bPrompt.text, '[скопировать промпт для агента]');
  assert.equal(bFields.y, 1);
  assert.equal(bJson.y, 1);
  assert.equal(bFile.y, 2);
  assert.equal(bPrompt.y, 2);
  assert.equal(bFields.x, bFile.x, 'column 1 buttons must align');
  assert.equal(bJson.x, bPrompt.x, 'column 2 buttons must align');
  assert.ok(bJson.x > bFile.x + bFile.text.length, 'columns must not overlap');

  // Prompt copy button copies MCP_AGENT_PROMPT and returns to settings mcp tab
  bPrompt.onActivate();
  assert.equal(copied, MCP_AGENT_PROMPT);
  assert.equal(ctx.state.modal.kind, 'footer-settings');
  assert.equal(ctx.state.modal.tab, 'mcp');

  // File button opens mcp.json
  footerBtns[0].onActivate();
  const addOv2 = buildMcpModal(ctx, ctx.state.modal);
  await addOv2.items.find((i) => i.id === 'mcp-add-file').onActivate();
  assert.equal(openedFile, 1);

  // 4. Phone / web client (no native API) can still configure remote online PC via admin bridge
  const remoteApiCalls = [];
  const phoneCtx = makeCtx({
    native: null,
    showNotice() {},
    api: async (url, init) => {
      const body = JSON.parse(init.body);
      remoteApiCalls.push({ url, body });
      if (body.op === 'save') return { ok: true, servers: [body.config], mcpDescriptions: {} };
      if (body.op === 'export_json') return { ok: true, json: '{"mcpServers":{}}' };
      return { ok: true };
    },
    state: {
      cols: 60,
      rows: 26,
      clientConnected: true,
      me: {
        owner: '1',
        username: 'kurisu',
        devices: [
          {
            bindingId: '11111111-1111-1111-1111-111111111111',
            deviceId: 'dev-1',
            number: 1,
            label: 'DESKTOP-MAIN',
            online: true,
            mcpOnline: true,
            adminBridgeOnline: true,
            mcps: [{ name: 'blender', transport: 'stdio' }],
          },
        ],
        pairedDevices: [{ id: '11111111-1111-1111-1111-111111111111', label: 'DESKTOP-MAIN' }],
        mcpDescriptions: {},
        disabledBuiltinMcps: [],
      },
      modal: { kind: 'footer-settings', tab: 'mcp' },
    },
  });
  const phoneOv = buildSettingsModal(phoneCtx, phoneCtx.state.modal);
  const phoneScroll = phoneOv.items.find((i) => i.id === 'fm-scroll');
  assert.ok(phoneScroll.items.some((i) => i.id === 'mcp-dev-tst-11111111-1111-1111-1111-111111111111-blender'));
  assert.ok(phoneScroll.items.some((i) => i.id === 'mcp-dev-edt-11111111-1111-1111-1111-111111111111-blender'));
  assert.ok(phoneScroll.items.some((i) => i.id === 'mcp-dev-del-11111111-1111-1111-1111-111111111111-blender'));
  phoneOv.items.find((i) => i.id === 'fm-foot-mcp-manual-add').onActivate();
  const phoneAdd = buildMcpModal(phoneCtx, phoneCtx.state.modal);
  assert.equal(phoneAdd.items.find((i) => i.id === 'mcp-add-fields').disabled, false);
  assert.equal(phoneAdd.items.find((i) => i.id === 'mcp-add-json').disabled, false);
  assert.equal(phoneAdd.items.find((i) => i.id === 'mcp-add-file').disabled, false);
  phoneAdd.items.find((i) => i.id === 'mcp-add-fields').onActivate();
  const formOv = buildMcpModal(phoneCtx, phoneCtx.state.modal);
  const formItems = formOv.items.flatMap((i) => i.items || [i]);
  formItems.find((i) => i.id === 'mcpf-name').onInput('github');
  formItems.find((i) => i.id === 'mcpf-cmd').onInput('npx');
  await formItems.find((i) => i.id === 'mcpf-save').onActivate();
  assert.equal(remoteApiCalls[0].url, '/app/api/mcp-admin/manage');
  assert.equal(remoteApiCalls[0].body.op, 'save');
  assert.equal(remoteApiCalls[0].body.config.name, 'github');
});
