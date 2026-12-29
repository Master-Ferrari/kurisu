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

function makeFakeFrameMono(FrameMono, Grid, cols = 60, rows = 8) {
  const fm = Object.create(FrameMono.prototype);
  fm.columns = cols;
  fm.rows = rows;
  fm.grid = new Grid(cols, rows);
  fm.palette = {
    background: '#000000',
    surface: '#111111',
    foreground: '#ffffff',
    line: '#444444',
    muted: '#888888',
    dim: '#666666',
    positive: '#ffffff',
    amber: '#ffaa00',
  };
  fm.nodes = new Map();
  fm.hovered = null;
  fm.hoveredGroup = null;
  fm.pressed = null;
  fm.focused = null;
  fm.menuId = null;
  fm.menuInfo = null;
  fm.menuHover = null;
  fm.marqueeId = null;
  fm.marqueeOffset = 0;
  fm.buttonSurface = null;
  fm.buttonColor = null;
  fm.scrollHost = null;
  fm.inputUnderlines = [];
  fm._perfRecord = () => {};
  fm.scheduleSyncSelection = () => {};
  fm.hasActiveSelection = () => false;
  fm.items = [];
  return fm;
}

function readRow(grid, y, x0 = 0, x1 = grid.columns) {
  let out = '';
  for (let x = x0; x < x1; x++) {
    const cell = grid.cells[y]?.[x];
    if (cell?.continuation) continue;
    out += cell?.glyph || ' ';
  }
  return out;
}

test('fitButtonText truncates text inside parentheses and brackets while keeping delimiters', async () => {
  const { fitButtonText, fitText, textWidth } = await import('./public/framemono/grid.js');

  const nested = '(Core CLI & Container (LAN + Multi-domain))';
  const fitted = fitButtonText(nested, 24, true);
  assert.equal(textWidth(fitted), 24);
  assert.ok(fitted.startsWith('(') && fitted.endsWith('…)'));
  assert.equal(fitted, '(Core CLI & Container …)');
  assert.equal(fitButtonText('[↑ обновить и перезапустить]', 16, true), '[↑ обновить и …]');
  assert.equal(fitButtonText('(fix bug :))', 10, true), '(fix bug…)');
  assert.equal(fitButtonText('(коротко)', 20, true), '(коротко)');
  assert.equal(fitButtonText('(abcdef)', 5, false), '(abc)');
  assert.equal(fitButtonText('(abcdef)', 3, true), '(…)');
  assert.equal(fitButtonText('(abcdef)', 2, true), '()');
  assert.equal(fitButtonText('(abcdef)', 1, true), '…');
  assert.equal(fitButtonText('(abcdef)', 0, true), '');
  assert.equal(fitButtonText('обычный текст без скобок', 10, true), fitText('обычный текст без скобок', 10, true));

  // Wide emoji inside brackets must never exceed target width.
  const wideFitted = fitButtonText('(🚀 длинный заголовок)', 10, true);
  assert.ok(wideFitted.startsWith('(') && wideFitted.endsWith('…)'));
  assert.ok(textWidth(wideFitted) <= 10);
});

test('FrameMono thickens pressed and bold glyphs horizontally without changing font or baseline', async () => {
  const { FrameMono, Grid } = await import('./public/framemono/index.js');
  const fm = makeFakeFrameMono(FrameMono, Grid, 14, 1);
  Object.assign(fm, { cellWidth: 10, cellHeight: 18, fontSize: 15, fontFamily: 'monospace' });
  fm.items = [
    { id: 'reload', type: 'button', x: 0, y: 0, text: '[UI7!]' },
    { id: 'title', type: 'text', x: 7, y: 0, text: 'Я' },
    { id: 'plain', type: 'text', x: 9, y: 0, text: 'I' },
    { id: 'emoji', type: 'text', x: 11, y: 0, text: '🚀', bold: true },
  ];
  const fills = [];
  fm.canvas = { style: {} };
  fm.context = {
    setTransform() {}, fillRect() {},
    fillText(g, x, y, width) { fills.push({ g, x, y, width, font: this.font, alpha: this.globalAlpha }); },
    strokeText() { assert.fail('a separate outline can leave gaps in hinted letters'); },
  };
  function paint(bold) {
    fm.pressed = bold ? { id: 'reload' } : null;
    fm.items[1].bold = bold;
    fm.layoutCells();
    fm.paintCanvas();
    return fills.splice(0);
  }
  for (const dpr of [1, 1.25, 2]) {
    fm.dpr = dpr;
    const plain = paint(false);
    const bold = paint(true);
    assert.equal(plain.map(f => f.g).join(''), '(UI7!)ЯI🚀');
    for (const glyph of plain.slice(0, 7)) {
      assert.deepEqual(bold.shift(), glyph);
      const extra = bold.shift();
      assert.deepEqual(extra, { ...glyph, x: extra.x, alpha: extra.alpha });
      assert.ok(extra.alpha > 0 && extra.alpha <= glyph.alpha);
      const dx = (extra.x - glyph.x) * dpr;
      assert.ok(dx > 0 && Math.abs(dx - Math.round(dx)) < 1e-6);
    }
    assert.deepEqual(bold, plain.slice(7));
  }
});

test('FrameMono renders truncated buttons, closed menus, dropdown options, and button marquee inside parentheses', async () => {
  const { Grid, textWidth } = await import('./public/framemono/grid.js');
  const { FrameMono } = await import('./public/framemono/index.js');

  const fm = makeFakeFrameMono(FrameMono, Grid, 50, 6);
  const longBtn = {
    id: 'b1',
    type: 'button',
    x: 0,
    y: 0,
    width: 16,
    text: '[Core CLI & Container (LAN)]',
  };
  const longMenu = {
    id: 'm1',
    type: 'menu',
    x: 0,
    y: 1,
    width: 12,
    text: '[длинное меню]',
    options: [],
  };
  const plainParenText = {
    id: 't1',
    type: 'text',
    x: 0,
    y: 2,
    width: 12,
    text: '(plain note text)',
  };

  fm.items = [longBtn, longMenu, plainParenText];
  fm.layoutCells();

  const row0 = readRow(fm.grid, 0, 0, 16);
  const row1 = readRow(fm.grid, 1, 0, 12);
  const row2 = readRow(fm.grid, 2, 0, 12);
  assert.equal(row0, '(Core CLI & Co…)');
  assert.equal(row1, '(длинное м…)');
  // Plain text items must NOT get forced closing parenthesis.
  assert.equal(row2, '(plain note…');
  assert.equal(fm.actionWidth(longBtn), 16);

  // Marquee on enclosed button scrolls inner text while keeping outer parentheses fixed.
  fm.marqueeId = 'b1';
  fm.marqueeOffset = 5;
  fm.layoutCells();
  const row0Marquee = readRow(fm.grid, 0, 0, 16);
  assert.ok(row0Marquee.startsWith('(') && row0Marquee.endsWith(')'));
  assert.equal(textWidth(row0Marquee), 16);
  assert.equal(row0Marquee, '(CLI & Containe)');

  // Dropdown menu option narrower than its label keeps closing parenthesis with ellipsis.
  fm.marqueeId = null;
  fm.marqueeOffset = 0;
  fm.items = [];
  fm.menuInfo = {
    x: 0,
    y: 3,
    width: 14,
    listW: 14,
    branchX: 0,
    options: [{ text: 'очень длинный пункт меню' }],
    visibleRows: 1,
    offset: 0,
    openUp: false,
    openLeft: false,
  };
  fm.layoutCells();
  const menuRow = readRow(fm.grid, 3, 2, 14);
  assert.equal(menuRow, '(очень дли…)');
});

test('wait-card chat links truncate inside parentheses and keep full label for button marquee', async (t) => {
  installAppResolveHook(t);
  const { Grid } = await import('./public/framemono/grid.js');
  const { FrameMono } = await import('./public/framemono/index.js');
  const { setMarkdownUiHandlers } = await import('./public/modules/markdown.js');
  const { buildMessageItems } = await import('./public/modules/messages.js');

  setMarkdownUiHandlers({
    getChatTitle: () => 'Core CLI & Container (LAN + Multi-domain)',
  });
  t.after(() => setMarkdownUiHandlers({ getChatTitle: null }));

  const messages = [
    {
      kind: 'wait',
      role: 'system',
      timestamp: Date.now(),
      wait: {
        kind: 'chat',
        targets: [
          {
            title: 'Core CLI & Container (LAN + Multi-domain)',
            ref: 'amadeus://chat/sub-1',
            done: true,
            status: 'done',
          },
        ],
      },
    },
  ];

  const makeCtx = (snapshotMode) => ({
    state: {
      activeKey: 'v3:codex:owner:w1',
      loadingHistory: false,
      loadingSessions: false,
      messages,
      queuedTurns: [],
      streamingRunId: null,
      streamingText: '',
      streamingStatus: '',
      streamingSteps: [],
      activeTools: [],
      animFrame: 0,
      me: { owner: 'owner', username: 'testuser' },
      snapshotMode,
      liveStatusBySession: {},
      messageBodyExpansion: new Map(),
    },
    draw: () => {},
    showNotice: () => {},
    getNative: () => null,
    activeSession: () => ({ key: 'v3:codex:owner:w1', source: 'codex', capabilities: {} }),
    isSelfChatActive: () => false,
    getQueueForSession: () => [],
    openChatRef: snapshotMode ? null : () => {},
  });

  const interactive = buildMessageItems(makeCtx(false), 64, 30);
  const btn = interactive.items.find((it) => it.id === 'wait-0-lnk-0');
  assert.ok(btn);
  assert.equal(btn.type, 'button');
  assert.equal(btn.text, '(Core CLI & Container (LAN + Multi-domain))');

  const fm = makeFakeFrameMono(FrameMono, Grid, 64, 4);
  fm.items = [{ ...btn, x: 0, y: 0 }];
  fm.layoutCells();
  const rendered = readRow(fm.grid, 0, 0, btn.width);
  assert.ok(rendered.startsWith('('), `expected opening paren in "${rendered}"`);
  assert.ok(rendered.endsWith('…)'), `expected ellipsis before closing paren in "${rendered}"`);

  const snapshot = buildMessageItems(makeCtx(true), 64, 30);
  const snapTxt = snapshot.items.find((it) => it.id === 'wait-0-lnk-0');
  assert.ok(snapTxt);
  assert.equal(snapTxt.type, 'text');
  assert.ok(snapTxt.text.startsWith('(') && snapTxt.text.endsWith('…)'));
});

test('text items sharing buttonGroup with a hovered button highlight like buttons', async (t) => {
  installAppResolveHook(t);
  const { FrameMono } = await import('./public/framemono/index.js');
  const { Grid } = await import('./public/framemono/grid.js');
  const fm = makeFakeFrameMono(FrameMono, Grid, 32, 3);
  const group = 'project-p1';
  fm.items = [
    { id: 'pfold-p1', type: 'button', x: 1, y: 0, width: 30, fullHitWidth: true, hoverGroup: group, buttonGroup: group, text: '[▾]', color: fm.palette.muted },
    { id: 'pgrp-p1', type: 'text', x: 5, y: 0, width: 18, buttonGroup: group, text: 'моя группа', color: fm.palette.muted, bold: true },
    { id: 'padd-p1', type: 'button', x: 24, y: 0, hoverGroup: group, text: '[+]', color: fm.palette.muted },
  ];
  fm.layoutCells();
  assert.equal(fm.grid.cells[0][5].color, fm.palette.muted);
  assert.equal(fm.grid.cells[0][5].bold, true);
  fm.hovered = 'pfold-p1';
  fm.layoutCells();
  assert.equal(fm.grid.cells[0][2].color, fm.palette.amber);
  assert.equal(fm.grid.cells[0][5].color, fm.palette.amber);
  assert.equal(fm.grid.cells[0][5].bold, true);
  assert.equal(fm.grid.cells[0][25].color, fm.palette.muted);
  fm.hovered = 'padd-p1';
  fm.layoutCells();
  assert.equal(fm.grid.cells[0][5].color, fm.palette.muted);
  assert.equal(fm.grid.cells[0][25].color, fm.palette.amber);
});
