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
  assert.equal(tabScroll.height, 3);
  assert.ok(leftBtn && rightBtn);
  assert.ok(tabScroll.x + tabScroll.width <= closeBtn.x, 'tab scroll rail must not overlap (×) button');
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
