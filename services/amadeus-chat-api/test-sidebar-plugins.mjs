import assert from 'node:assert/strict';
import test from 'node:test';

import { textWidth } from './public/framemono/grid.js';
import { createPluginRuntime } from './public/modules/plugin-runtime.js';
import {
  attachPluginSidebarRows,
  layoutPluginSidebarRow,
  layoutSidebarNavigation,
  normalizeSidebarNotifications,
} from './public/modules/sidebar-navigation.js';
import { runIsolated } from './public/modules/plugin-isolated.js';

const TEST_PALETTE = {
  background: '#130e20',
  foreground: '#eee2ee',
  muted: '#9b83ad',
  dim: '#6e5882',
  green: '#8ee0a8',
  amber: '#ffd18c',
  negative: '#ff6b98',
  light: '#ffb4d1',
};

function assertRowFitsWithin(rowItems, maxWidth, label = '') {
  const occupied = new Set();
  for (const item of rowItems) {
    assert.ok(item.x >= 1, `${label} ${item.id} x=${item.x} < 1`);
    const renderedW = item.type === 'rich'
      ? item.runs.reduce((sum, r) => sum + textWidth(r.text), 0)
      : textWidth(item.text);
    assert.ok(renderedW <= item.width, `${label} ${item.id} textWidth=${renderedW} > width=${item.width}`);
    assert.ok(
      item.x + item.width <= 1 + maxWidth,
      `${label} ${item.id} end=${item.x + item.width} > limit=${1 + maxWidth}`
    );
    const spanEnd = item.fullHitWidth ? item.x + renderedW : item.x + item.width;
    for (let c = item.x; c < spanEnd; c++) {
      assert.ok(!occupied.has(c), `${label} overlap at col ${c} on ${item.id}`);
      occupied.add(c);
    }
  }
}

function rowToText(rowItems) {
  let out = '';
  let cursor = 1;
  for (const item of rowItems) {
    if (item.x > cursor) out += ' '.repeat(item.x - cursor);
    const s = item.type === 'rich'
      ? item.runs.map(r => r.text).join('')
      : item.text;
    out += s;
    cursor = item.x + textWidth(s);
  }
  return out;
}

test('single plugin sidebar button uses fullHitWidth when inactive or active without dots', () => {
  let clicked = 0;
  let secondary = 0;
  const inactive = layoutPluginSidebarRow(
    {
      pluginId: 'browser',
      text: 'браузер',
      onActivate: () => clicked++,
      onSecondaryActivate: () => secondary++,
    },
    { y: 6, maxWidth: 30, palette: TEST_PALETTE }
  );
  assert.equal(inactive.length, 1);
  assert.equal(inactive[0].id, 'plg-sb-browser-0');
  assert.equal(inactive[0].text, '[браузер]');
  assert.equal(inactive[0].label, 'браузер');
  assert.equal(inactive[0].x, 1);
  assert.equal(inactive[0].y, 6);
  assert.equal(inactive[0].width, 30);
  assert.equal(inactive[0].fullHitWidth, true);
  inactive[0].onActivate();
  inactive[0].onSecondaryActivate();
  assert.equal(clicked, 1);
  assert.equal(secondary, 1);

  const active = layoutPluginSidebarRow(
    {
      pluginId: 'browser',
      text: '[браузер]',
      active: true,
    },
    { y: 6, maxWidth: 30, palette: TEST_PALETTE }
  );
  assert.equal(active[0].text, ' браузер');
  assert.equal(active[0].bold, true);
  assert.equal(active[0].color, TEST_PALETTE.foreground);
  assert.equal(active[0].hoverColor, TEST_PALETTE.foreground);
});

test('multi-button plugin row adapts smoothly across widths via FrameMono variants, ellipsis, and overflow menu', () => {
  const rowSpec = {
    pluginId: 'obamification',
    buttons: [
      { id: 'main', text: 'обамофикация', variants: ['обамофикация', 'обама', '◈'], onActivate: () => 'main' },
      { id: 'fx', text: 'эффект', shortText: 'эфф.', icon: '✦', onActivate: () => 'fx' },
    ],
    notifications: 2,
  };

  const wide = layoutPluginSidebarRow(rowSpec, { y: 0, maxWidth: 30, palette: TEST_PALETTE });
  assert.equal(rowToText(wide), '[обамофикация] [эффект] · ● 2');
  assertRowFitsWithin(wide, 30, 'wide');

  const medium = layoutPluginSidebarRow(rowSpec, { y: 0, maxWidth: 22, palette: TEST_PALETTE });
  assert.equal(rowToText(medium), '[обама] [эффект] · ● 2');
  assert.equal(medium[0].label, 'обамофикация');
  assertRowFitsWithin(medium, 22, 'medium');

  const compact = layoutPluginSidebarRow(rowSpec, { y: 0, maxWidth: 13, palette: TEST_PALETTE });
  assert.equal(rowToText(compact), '[◈] [✦] · ● 2');
  assertRowFitsWithin(compact, 13, 'compact');

  const tiny = layoutPluginSidebarRow(rowSpec, { y: 0, maxWidth: 11, palette: TEST_PALETTE });
  assert.equal(rowToText(tiny), '[◈] [✦] ●2');
  assertRowFitsWithin(tiny, 11, 'tiny');

  // Sweep widths 7..36 to guarantee no overlap or clipping at any size.
  for (let w = 7; w <= 36; w++) {
    const items = layoutPluginSidebarRow(rowSpec, { y: 0, maxWidth: w, palette: TEST_PALETTE });
    assert.ok(items.length > 0, `empty at width ${w}`);
    assertRowFitsWithin(items, w, `sweep-${w}`);
  }
});

test('buttons without short variants truncate with ellipsis inside brackets and keep accessible label', () => {
  const rowSpec = {
    pluginId: 'demo',
    buttons: [
      { id: 'a', text: 'обамофикация', onActivate: () => 'a' },
      { id: 'b', text: 'режим', onActivate: () => 'b' },
    ],
    notifications: 2,
  };
  const items = layoutPluginSidebarRow(rowSpec, { y: 0, maxWidth: 18, palette: TEST_PALETTE });
  assertRowFitsWithin(items, 18, 'ellipsis');
  assert.match(items[0].text, /^\[.+…\]$/);
  assert.match(items[1].text, /^\[.+…\]$/);
  assert.equal(items[0].label, 'обамофикация');
  assert.equal(items[1].label, 'режим');
  assert.equal(items[2].type, 'rich');
  assert.equal(items[2].runs.map(r => r.text).join(''), ' · ● 2');
});

test('action buttons inherit standard ui-actions labels and icons, and excessive buttons fold into overflow menu', () => {
  const actionRow = layoutPluginSidebarRow(
    {
      pluginId: 'sync',
      buttons: [
        { id: 'main', text: 'заметки', shortText: 'зам.' },
        { id: 'ref', action: 'refresh', onActivate: () => 'ref' },
      ],
    },
    { y: 0, maxWidth: 14, palette: TEST_PALETTE }
  );
  assertRowFitsWithin(actionRow, 14, 'action');
  assert.equal(actionRow[1].text, '[↻]');
  assert.equal(actionRow[1].label, 'обновить');

  const calls = [];
  const manyButtons = {
    pluginId: 'many',
    buttons: ['один', 'два', 'три', 'четыре', 'пять'].map((t, i) => ({
      id: `b${i}`,
      text: t,
      icon: String(i + 1),
      onActivate: () => calls.push(t),
    })),
    notifications: true,
  };
  const narrow = layoutPluginSidebarRow(manyButtons, { y: 0, maxWidth: 11, palette: TEST_PALETTE });
  assertRowFitsWithin(narrow, 11, 'overflow');
  const menu = narrow.find(it => it.type === 'menu');
  assert.ok(menu, 'expected overflow menu at narrow width');
  assert.equal(menu.text, '[…]');
  assert.equal(menu.compact, true);
  assert.equal(menu.openUp, true);
  assert.ok(menu.options.length >= 2);
  menu.options[menu.options.length - 1].onActivate();
  assert.deepEqual(calls, ['пять']);
});

test('notification dots match collapsed dialog styling and support multiple tones and counts', () => {
  assert.deepEqual(normalizeSidebarNotifications(0), []);
  assert.deepEqual(normalizeSidebarNotifications(false), []);
  assert.deepEqual(normalizeSidebarNotifications(null), []);
  assert.deepEqual(normalizeSidebarNotifications({ count: 0, tone: 'amber' }), []);
  assert.equal(normalizeSidebarNotifications(15000)[0].countText, '9999+');

  const multi = layoutPluginSidebarRow(
    {
      pluginId: 'alerts',
      buttons: [{ text: 'монитор' }],
      notifications: [
        { count: 3, tone: 'green' },
        { count: 1, tone: 'amber' },
        { tone: 'negative' },
      ],
    },
    { y: 0, maxWidth: 30, palette: TEST_PALETTE }
  );
  assertRowFitsWithin(multi, 30, 'multi-dots');
  assert.equal(rowToText(multi), '[монитор] · ● 3 ● 1 ●');
  const dotItem = multi[1];
  assert.equal(dotItem.type, 'rich');
  assert.deepEqual(dotItem.runs, [
    { text: ' · ', color: TEST_PALETTE.dim },
    { text: '●', color: TEST_PALETTE.green },
    { text: ' 3', color: TEST_PALETTE.dim },
    { text: ' ', color: TEST_PALETTE.dim },
    { text: '●', color: TEST_PALETTE.amber },
    { text: ' 1', color: TEST_PALETTE.dim },
    { text: ' ', color: TEST_PALETTE.dim },
    { text: '●', color: TEST_PALETTE.negative },
  ]);
});

test('layoutSidebarNavigation places plugin rows after built-ins, counts logical rows, and clears dialog highlight when active', () => {
  const box = { id: 'box-sidebar', x: 0, y: 1, width: 34, height: 24, dividers: [2, 4, 18] };
  const dot = { id: 'sdot-d1', type: 'rich', x: 1, y: 0, width: 2, runs: [{ text: '○ ', color: TEST_PALETTE.foreground }] };
  const dialog = { id: 'sess-d1', type: 'button', x: 3, y: 0, text: 'диалог', color: TEST_PALETTE.foreground, bold: true };
  const sessions = {
    id: 'scroll-sessions', x: 1, y: 6, width: 33, height: 12,
    sessionRows: 1, contentRows: 1, items: [dot, dialog],
  };
  const builtin = [
    { id: 'btn-console', type: 'button', x: 2, y: 19, text: '[консоль]', buttonSurface: 'sidebar' },
    { id: 'btn-plugins', type: 'button', x: 2, y: 20, text: '[плагины]', buttonSurface: 'sidebar' },
  ];
  const items = [box, ...builtin, sessions];
  attachPluginSidebarRows(items, [
    {
      pluginId: 'obama',
      buttons: [
        { id: 'open', text: 'обамофикация', active: true },
        { id: 'toggle', text: 'вкл' },
      ],
      notifications: 4,
    },
  ]);

  layoutSidebarNavigation(items, TEST_PALETTE);
  const nav = items.find(it => it.id === 'scroll-sidebar-nav');
  assert.ok(nav);
  assert.equal(nav.contentRows, 3);
  assert.equal(nav.height, 3);
  // 2 built-in buttons + 2 plugin buttons + 1 rich dot item = 5 items across 3 logical rows.
  assert.equal(nav.items.length, 5);
  assert.equal(nav.items[2].y, 2);
  assert.equal(nav.items[3].y, 2);
  assert.equal(nav.items[4].y, 2);
  assert.equal(nav.items[2].text, ' обамофикация');
  assert.equal(nav.items[3].text, '[вкл]');
  assert.equal(nav.items[4].runs.map(r => r.text).join(''), ' · ● 4');

  // Active plugin button clears stale highlight in scroll-sessions.
  assert.equal(dialog.bold, false);
  assert.equal(dialog.color, TEST_PALETTE.muted);
  assert.equal(dot.runs[0].color, TEST_PALETTE.dim);
});

test('pluginRuntime wires amadeus.sidebar with live functions, setNotifications, cleanup, and draw re-entrancy guard', async () => {
  const storageMap = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: k => storageMap.delete(k),
  };

  let draws = 0;
  const hostState = { rightView: 'chat' };
  const runtime = createPluginRuntime({
    getOwner: () => '42',
    getClientId: () => 'c1',
    getHostContext: () => ({ state: hostState, PALETTE: TEST_PALETTE }),
    api: async () => ({}),
    draw: () => { draws++; },
    showNotice: () => {},
  });

  try {
    const code = `
      export default function (amadeus) {
        let count = 2;
        amadeus.sidebar.setRow(({ width }) => ({
          buttons: [
            { id: 'main', text: 'маскот', active: amadeus.state.rightView === 'plugin:mascot' },
            { id: 'ping', text: 'w' + width, onActivate: () => { count++; amadeus.sidebar.setNotifications(count); } },
          ],
          notifications: count,
        }));
        amadeus.onDraw(() => {
          // Updating inside onDraw must not cause recursive host.draw().
          amadeus.sidebar.setNotifications(count);
        });
      }
    `;
    const ok = await runtime.applyBundleLocally(
      { id: 'mascot', name: 'маскот', code, sha256: 'abc' },
      { enabled: true, notify: false }
    );
    assert.equal(ok, true);

    const makeFrame = () => {
      const box = { id: 'box-sidebar', x: 0, y: 1, width: 34, height: 24, dividers: [2, 4, 18] };
      const sessions = { id: 'scroll-sessions', x: 1, y: 6, width: 33, height: 12, sessionRows: 1, contentRows: 1, items: [] };
      const btn = { id: 'btn-plugins', type: 'button', x: 2, y: 19, text: '[плагины]', buttonSurface: 'sidebar' };
      return [box, btn, sessions];
    };

    const drawsBefore = draws;
    const frame1 = makeFrame();
    runtime.runDrawHooks(frame1, { screen: 'main', cols: 120, rows: 30 });
    assert.equal(draws, drawsBefore, 'setNotifications inside onDraw must not re-enter host.draw()');

    layoutSidebarNavigation(frame1, TEST_PALETTE);
    const nav1 = frame1.find(it => it.id === 'scroll-sidebar-nav');
    assert.equal(nav1.contentRows, 2);
    const row1 = nav1.items.filter(it => it.y === 1);
    assert.equal(rowToText(row1), '[маскот] [w30] · ● 2');

    // Click second button and toggle active view.
    hostState.rightView = 'plugin:mascot';
    row1[1].onActivate();
    assert.ok(draws > drawsBefore, 'setNotifications outside draw should trigger host.draw()');

    const frame2 = makeFrame();
    runtime.runDrawHooks(frame2, { screen: 'main', cols: 120, rows: 30 });
    layoutSidebarNavigation(frame2, TEST_PALETTE);
    const row2 = frame2.find(it => it.id === 'scroll-sidebar-nav').items.filter(it => it.y === 1);
    assert.equal(rowToText(row2), ' маскот [w30] · ● 3');
    assert.equal(row2[0].bold, true);

    // Disabling plugin cleans up its sidebar row automatically.
    await runtime.setEnabled('mascot', false);
    const frame3 = makeFrame();
    runtime.runDrawHooks(frame3, { screen: 'main', cols: 120, rows: 30 });
    layoutSidebarNavigation(frame3, TEST_PALETTE);
    const nav3 = frame3.find(it => it.id === 'scroll-sidebar-nav');
    assert.equal(nav3.contentRows, 1);
  } finally {
    runtime.stopAll();
    globalThis.localStorage = prevStorage;
  }
});

test('runIsolated bridges amadeus.sidebar RPC and click callbacks cleanly', async () => {
  const prevWorker = globalThis.Worker;
  let capturedRow = null;
  let capturedDots = null;
  let cleared = 0;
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
        // Simulate isolated worker registering a sidebar row and notifications, then ready.
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              n: 1,
              op: 'sidebar-set',
              args: [{
                buttons: [
                  { key: '0', id: 'open', text: 'почта', shortText: 'пч', hasActivate: true, hasSecondaryActivate: true },
                ],
                hasNotifications: true,
                notifications: [{ count: 3, tone: 'green' }],
              }],
            },
          });
          this.onmessage?.({ data: { n: 2, op: 'sidebar-notifications', args: [5] } });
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
      id: 'mail',
      name: 'почта',
      native: { available: false },
      webview: { available: false },
      sidebar: {
        setRow(spec) { capturedRow = spec; },
        setNotifications(dots) { capturedDots = dots; },
        clearRow() { cleared++; },
      },
    };
    await runIsolated('export default () => {}', handle, cleanups);
    assert.ok(capturedRow);
    assert.equal(capturedRow.buttons.length, 1);
    assert.equal(capturedRow.buttons[0].text, 'почта');
    assert.equal(capturedDots, 5);

    // Invoking button callbacks posts sidebarAction back to the worker.
    capturedRow.buttons[0].onActivate();
    capturedRow.buttons[0].onSecondaryActivate();
    const actions = workerInstance.postedToWorker.filter(m => m.sidebarAction);
    assert.deepEqual(actions, [
      { sidebarAction: { key: '0', secondary: false } },
      { sidebarAction: { key: '0', secondary: true } },
    ]);

    for (const fn of cleanups) fn();
    assert.ok(cleared >= 1);
  } finally {
    globalThis.Worker = prevWorker;
  }
});

test('layoutPluginSidebarRow attaches row and per-button onContextMenu including overflow menu', () => {
  const calls = [];
  const rowSpec = {
    pluginId: 'radio',
    onContextMenu: () => calls.push('row'),
    buttons: [
      { id: 'play', text: 'радио', shortText: 'рд', onActivate: () => calls.push('play'), onSecondaryActivate: () => calls.push('pane') },
      { id: 'fav', text: 'избранное', shortText: 'изб', onContextMenu: () => calls.push('custom') },
    ],
  };

  const wide = layoutPluginSidebarRow(rowSpec, { y: 0, maxWidth: 30, palette: TEST_PALETTE });
  assert.equal(wide.length, 2);
  wide[0].onContextMenu();
  wide[0].onSecondaryActivate();
  wide[1].onContextMenu();
  assert.deepEqual(calls, ['row', 'pane', 'custom']);

  const manySpec = {
    pluginId: 'many',
    onContextMenu: () => calls.push('overflow-settings'),
    buttons: ['один', 'два', 'три', 'четыре', 'пять'].map((t, i) => ({
      id: `b${i}`,
      text: t,
      icon: String(i + 1),
    })),
  };
  const narrow = layoutPluginSidebarRow(manySpec, { y: 0, maxWidth: 11, palette: TEST_PALETTE });
  const menu = narrow.find(it => it.type === 'menu');
  assert.ok(menu);
  assert.equal(typeof menu.onContextMenu, 'function');
  menu.onContextMenu();
  assert.equal(calls.at(-1), 'overflow-settings');
});

test('pluginRuntime wires right-click on modern and legacy sidebar plugin buttons to plugin settings', async () => {
  const storageMap = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: k => storageMap.delete(k),
  };

  const opened = [];
  const hostState = { rightView: 'chat' };
  const runtime = createPluginRuntime({
    getOwner: () => '42',
    getClientId: () => 'c1',
    getHostContext: () => ({ state: hostState, PALETTE: TEST_PALETTE }),
    api: async () => ({}),
    draw: () => {},
    showNotice: () => {},
    openPluginSettings: (id) => opened.push(id),
  });

  try {
    const withSettingsCode = `
      export default function (amadeus) {
        amadeus.settings.setTab({ title: 'радио', controls: [{ type: 'text', text: 'ок' }] });
        amadeus.sidebar.setRow({
          buttons: [
            { id: 'main', text: 'радио', onActivate: () => {} },
            { id: 'mute', text: 'звук', onActivate: () => {} },
          ],
        });
      }
    `;
    const withoutSettingsCode = `
      export default function (amadeus) {
        amadeus.sidebar.setRow({ text: 'прицел', onActivate: () => {} });
      }
    `;
    const legacyOnDrawCode = `
      export default function (amadeus) {
        const fakeWin = { addEventListener() {}, removeEventListener() {} };
        amadeus.addEventListener(fakeWin, 'amadeus:open-plugin-settings', () => {});
        amadeus.onDraw((items) => {
          items.push({ id: 'legacy-docked', type: 'button', x: 2, y: 20, text: '[лего]', buttonSurface: 'sidebar' });
          items.push({ id: 'non-sidebar', type: 'button', x: 50, y: 10, text: '[чат]' });
          const sess = items.find(it => it.id === 'scroll-sessions');
          sess.items.push({ id: 'legacy-appended', type: 'button', x: 1, y: sess.sessionRows, text: '[низ]', buttonSurface: 'sidebar' });
        });
      }
    `;

    assert.equal(
      await runtime.applyBundleLocally({ id: 'radio-ui', name: 'радио', code: withSettingsCode, sha256: 's1' }, { enabled: true, notify: false }),
      true
    );
    assert.equal(
      await runtime.applyBundleLocally({ id: 'scope-ui', name: 'прицел', code: withoutSettingsCode, sha256: 's2' }, { enabled: true, notify: false }),
      true
    );
    assert.equal(
      await runtime.applyBundleLocally({ id: 'legacy-ui', name: 'лего', code: legacyOnDrawCode, sha256: 's3' }, { enabled: true, notify: false }),
      true
    );

    const box = { id: 'box-sidebar', x: 0, y: 1, width: 34, height: 24, dividers: [2, 4, 18] };
    const sessions = { id: 'scroll-sessions', x: 1, y: 6, width: 33, height: 12, sessionRows: 1, contentRows: 1, items: [] };
    const builtin = { id: 'btn-plugins', type: 'button', x: 2, y: 19, text: '[плагины]', buttonSurface: 'sidebar' };
    const frame = [box, builtin, sessions];

    runtime.runDrawHooks(frame, { screen: 'main', cols: 120, rows: 30 });
    layoutSidebarNavigation(frame, TEST_PALETTE);

    const nav = frame.find(it => it.id === 'scroll-sidebar-nav');
    assert.ok(nav);

    const radioMain = nav.items.find(it => it.id === 'plg-sb-radio-ui-main');
    const radioMute = nav.items.find(it => it.id === 'plg-sb-radio-ui-mute');
    const scopeBtn = nav.items.find(it => it.id === 'plg-sb-scope-ui-0');
    const legacyDocked = nav.items.find(it => it.id === 'legacy-docked');
    const legacyAppended = nav.items.find(it => it.id === 'legacy-appended');
    const nonSidebar = frame.find(it => it.id === 'non-sidebar');

    assert.equal(typeof radioMain?.onContextMenu, 'function');
    assert.equal(typeof radioMute?.onContextMenu, 'function');
    assert.equal(scopeBtn?.onContextMenu, undefined);
    assert.equal(typeof legacyDocked?.onContextMenu, 'function');
    assert.equal(typeof legacyAppended?.onContextMenu, 'function');
    assert.equal(nonSidebar?.onContextMenu, undefined);

    radioMain.onContextMenu();
    radioMute.onContextMenu();
    legacyDocked.onContextMenu();
    legacyAppended.onContextMenu();
    assert.deepEqual(opened, ['radio-ui', 'radio-ui', 'legacy-ui', 'legacy-ui']);
  } finally {
    runtime.stopAll();
    globalThis.localStorage = prevStorage;
  }
});

