import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createChatApiServer } from './server.mjs';
import { QUESTION_SHEET_MAX_SCROLL_ROWS, QUESTION_SHEET_MAX_SHARE, buildPaneSheet } from './public/modules/pane-sheet.js';
import { PaneLayout } from './public/modules/pane-layout.js';
import {
  HEADER_CONTEXT_INTERVAL_MS,
  buildStepsDividerItems,
  createHeaderContextTracker,
  formatHeaderContext,
} from './public/modules/formatters.js';
import {
  addConsoleFavorite,
  buildConsoleFavoritesItems,
  moveConsoleFavorite,
  removeConsoleFavorite,
} from './public/modules/console-favorites.js';
import { HELP_ITEMS, latestHelpId, splitHelpItems } from './public/modules/help.js';
import { Grid, MAX_GRID_COLUMNS, MAX_GRID_ROWS, fitText, textWidth, wrapWords } from './public/framemono/grid.js';
import {
  buildMessageSelectionRegion,
  buildSelectionRowPlans,
  classifyRowSegments,
  findSelectionStartRegion,
  isPointInSelectionDragZone,
} from './public/framemono/selection.js';

const PALETTE = {
  light: '#ffb4d1',
  muted: '#9b83ad',
  foreground: '#eee2ee',
  codeBg: '#1b132e',
  codeInk: '#f3d8f0',
};

test('collapsed approval and question sheets take 1 divider row + 1 content row with expand toggle', () => {
  for (const [kind, wantLabel] of [['approval', 'разрешение'], ['question', 'вопрос']]) {
    let toggled = 0;
    const sheet = buildPaneSheet({
      kind,
      width: 60,
      height: 24,
      minTopY: 4,
      collapsed: true,
      PALETTE,
      onToggleCollapse: () => { toggled++; },
    });
    assert.ok(sheet);
    assert.equal(sheet.dividerY, 21);
    assert.equal(sheet.bodyHeight, 1);
    assert.equal(sheet.totalHeight, 2);
    assert.equal(sheet.items.length, 2);
    const title = sheet.items.find((i) => i.id === 'sheet-collapsed-title');
    const btn = sheet.items.find((i) => i.id === 'sheet-toggle');
    assert.equal(title.text, wantLabel);
    assert.equal(title.y, 22);
    assert.equal(btn.text, '[развернуть]');
    assert.equal(btn.y, 22);
    btn.onActivate();
    assert.equal(toggled, 1);
  }
});

test('approval header links to the requesting chat without deciding or collapsing', () => {
  const opened = [];
  const opts = {
    kind: 'approval', width: 84, height: 22, PALETTE, textWidth, fitText,
    prompt: { kind: 'mcp', sessionKey: 'chat-1', command: 'подключить plugins?' },
    sessionTitle: '71 фрейм моно', sessionRef: 'amadeus://chat/chat-1',
    onOpenSession: ref => opened.push(ref),
    onDecision: () => assert.fail('unexpected approval'),
    onToggleCollapse: () => assert.fail('unexpected collapse'),
  };
  const { items } = buildPaneSheet(opts);
  const link = items.find(i => i.id === 'ap-session');
  assert.equal(link.type, 'link');
  assert.equal(link.href, opts.sessionRef);
  assert.equal(link.text, '[71 фрейм моно]');
  assert.equal(link.x, 2 + textWidth('доступ к мсп · '));
  assert.equal(link.y, items.find(i => i.id === 'sheet-toggle').y);
  let prevented = false;
  link.onActivate({ preventDefault() { prevented = true; } });
  assert.ok(prevented);
  assert.deepEqual(opened, [opts.sessionRef]);

  const pc = buildPaneSheet({ ...opts, prompt: { command: 'pwd', root: 'repo' }, deviceDisplay: 'пк1' });
  const meta = pc.items.find(i => i.id === 'ap-meta');
  assert.equal(meta.text, ' · пк1 · repo');
  assert.equal(meta.x, pc.items.find(i => i.id === 'ap-session').x + textWidth(link.text));
  const current = buildPaneSheet({ ...opts, sessionTitle: '', sessionRef: '' });
  assert.ok(!current.items.some(i => i.id === 'ap-session'));

  const sessionTitle = 'длинное название 界'.repeat(5);
  for (let width = 22; width <= 80; width++) {
    const narrow = buildPaneSheet({ ...opts, width, sessionTitle });
    const target = narrow.items.find(i => i.id === 'ap-session');
    const toggle = narrow.items.find(i => i.id === 'sheet-toggle');
    assert.match(target.text, /^\[.*…\]$/);
    assert.equal(target.label, 'открыть диалог ' + sessionTitle);
    assert.ok(target.x + textWidth(target.text) < toggle.x);
  }
});

test('expanded approval sheet places divider, collapse button, command scroll, and auto-approve actions inside pane bounds', () => {
  const decisions = [];
  let collapsed = false;
  const sheet = buildPaneSheet({
    kind: 'approval',
    width: 64,
    height: 24,
    minTopY: 4,
    collapsed,
    PALETTE,
    prompt: { id: 'p1', sessionKey: 'chat-1', command: 'git status -s', root: 'C:\\repo', remote: false, onceOnly: false },
    deviceDisplay: 'пк1·PC',
    onToggleCollapse: () => { collapsed = !collapsed; },
    onDecision: (d) => decisions.push(d),
  });
  assert.ok(sheet);
  assert.ok(sheet.dividerY >= 4 && sheet.dividerY < 21);
  const toggle = sheet.items.find((i) => i.id === 'sheet-toggle');
  const once = sheet.items.find((i) => i.id === 'ap-once');
  const auto = sheet.items.find((i) => i.id === 'ap-auto');
  const deny = sheet.items.find((i) => i.id === 'ap-deny');
  const cmd = sheet.items.find((i) => i.id === 'ap-command');
  assert.equal(toggle.text, '[свернуть]');
  assert.equal(once.text, '[разрешить 1 раз]');
  assert.equal(auto.text, '[включить автоапрув]');
  assert.equal(deny.text, '[отклонить]');
  assert.ok(cmd && cmd.y === sheet.dividerY + 2);
  for (const item of sheet.items) {
    assert.ok(item.y > sheet.dividerY && item.y <= 22, `item ${item.id} y=${item.y} out of sheet bounds`);
  }
  once.onActivate();
  auto.onActivate();
  deny.onActivate();
  toggle.onActivate();
  assert.deepEqual(decisions, ['once', 'session', 'deny']);
  assert.equal(collapsed, true);

  // onceOnly fallback omits [включить автоапрув]
  const fallbackSheet = buildPaneSheet({
    kind: 'approval',
    width: 40,
    height: 20,
    minTopY: 4,
    collapsed: false,
    PALETTE,
    prompt: { id: 'p2', command: 'dir', onceOnly: true, remote: false },
    onToggleCollapse: () => {},
    onDecision: () => {},
  });
  assert.equal(fallbackSheet.items.some((i) => i.id === 'ap-auto'), false);
});

test('expanded question sheet renders options, other input, collapse button, submit, and decline buttons inside pane bounds', () => {
  let submitted = 0;
  let declined = 0;
  const form = {
    id: 'q1',
    questions: [
      { question: 'какой цвет?', options: ['красный', 'синий'], multiSelect: false, allowOther: true },
    ],
    answers: [''],
    others: [''],
    otherChecked: [false],
    busy: false,
  };
  const sheet = buildPaneSheet({
    kind: 'question',
    width: 60,
    height: 26,
    minTopY: 4,
    collapsed: false,
    PALETTE,
    form,
    onToggleCollapse: () => {},
    onSubmit: () => { submitted++; },
    onDecline: () => { declined++; },
    draw: () => {},
  });
  assert.ok(sheet);
  const toggle = sheet.items.find((i) => i.id === 'sheet-toggle');
  const send = sheet.items.find((i) => i.id === 'aq-send');
  const decline = sheet.items.find((i) => i.id === 'aq-decline');
  const scroll = sheet.items.find((i) => i.id === 'aq-scroll');
  assert.equal(toggle.text, '[свернуть]');
  assert.equal(send.text, '[отправить ответ]');
  assert.equal(decline.text, '[не буду отвечать]');
  assert.equal(send.y, 24);
  assert.equal(decline.y, 24);
  const opt0 = scroll.items.find((i) => i.id === 'aq-opt-0-0');
  assert.ok(opt0);
  opt0.onActivate();
  assert.equal(form.answers[0], 'красный');
  send.onActivate();
  decline.onActivate();
  assert.equal(submitted, 1);
  assert.equal(declined, 1);
});

test('multi-select question sheet uses round (✓)/( ) checkboxes with no literal square brackets', () => {
  const form = {
    id: 'q-multi',
    questions: [
      { question: 'что выбрать?', options: ['альфа', 'бета'], multiSelect: true, allowOther: true },
    ],
    answers: [['альфа']],
    others: [''],
    otherChecked: [false],
    busy: false,
  };
  const render = () =>
    buildPaneSheet({
      kind: 'question',
      width: 60,
      height: 26,
      minTopY: 4,
      collapsed: false,
      PALETTE,
      form,
      onToggleCollapse: () => {},
      onSubmit: () => {},
      onDecline: () => {},
      draw: () => {},
    });

  const first = render();
  const scroll1 = first.items.find((i) => i.id === 'aq-scroll');
  const opt0 = scroll1.items.find((i) => i.id === 'aq-opt-0-0');
  const opt1 = scroll1.items.find((i) => i.id === 'aq-opt-0-1');
  const obtn = scroll1.items.find((i) => i.id === 'aq-obtn-0');
  assert.equal(opt0.text, '(✓) альфа');
  assert.equal(opt1.text, '( ) бета');
  assert.equal(obtn.text, '( ) другое:');
  for (const item of [opt0, opt1, obtn]) {
    assert.doesNotMatch(item.text, /\[|\]/, `checkbox ${item.id} must not use literal square brackets`);
  }

  opt0.onActivate();
  opt1.onActivate();
  obtn.onActivate();
  assert.deepEqual(form.answers[0], ['бета']);
  assert.equal(form.otherChecked[0], true);

  const second = render();
  const scroll2 = second.items.find((i) => i.id === 'aq-scroll');
  const opt0After = scroll2.items.find((i) => i.id === 'aq-opt-0-0');
  const opt1After = scroll2.items.find((i) => i.id === 'aq-opt-0-1');
  const obtnAfter = scroll2.items.find((i) => i.id === 'aq-obtn-0');
  assert.equal(opt0After.text, '( ) альфа');
  assert.equal(opt1After.text, '(✓) бета');
  assert.equal(obtnAfter.text, '(✓) другое:');
  for (const item of [opt0After, opt1After, obtnAfter]) {
    assert.doesNotMatch(item.text, /\[|\]/, `checkbox ${item.id} must not use literal square brackets`);
  }
});

test('question sheet wraps long options onto multiple lines without ellipsis and bounds height with right scrollbar', () => {
  const longOpt =
    'использовать локальную базу sqlite с автоматическими миграциями и резервным копированием перед стартом (рекомендуется)';
  const form = {
    id: 'q-wrap-scroll',
    questions: [
      {
        question: 'какое хранилище выбрать для первого запуска проекта и как настроить миграции?',
        options: [longOpt, 'оставить только память без сохранения между перезапусками'],
        multiSelect: false,
        allowOther: true,
      },
      {
        question: 'нужен ли фоновый воркер очереди?',
        options: ['да, запускать автоматически вместе с сервером', 'нет, выполнять синхронно'],
        multiSelect: false,
        allowOther: true,
      },
      {
        question: 'какие уведомления подключить?',
        options: ['telegram', 'веб-пуши в браузере', 'только лог в интерфейсе'],
        multiSelect: true,
        allowOther: true,
      },
      {
        question: 'как собирать релизные артефакты?',
        options: ['github actions по тегу', 'локальный скрипт сборки', 'вручную по запросу'],
        multiSelect: false,
        allowOther: true,
      },
    ],
    answers: ['', '', [], ''],
    others: ['', '', '', ''],
    otherChecked: [false, false, false, false],
    busy: false,
  };

  const width = 48;
  const sheet = buildPaneSheet({
    kind: 'question',
    width,
    height: 80,
    minTopY: 4,
    collapsed: false,
    PALETTE,
    textWidth,
    fitText,
    wrapWords,
    form,
    onToggleCollapse: () => {},
    onSubmit: () => {},
    onDecline: () => {},
    draw: () => {},
  });
  assert.ok(sheet);
  const scroll = sheet.items.find((i) => i.id === 'aq-scroll');
  assert.ok(scroll);
  // Right scrollbar rail sits directly on the pane's right border (width - 1)
  assert.equal(scroll.x + scroll.width - 1, width - 1);
  // Height is capped at QUESTION_SHEET_MAX_SCROLL_ROWS on tall panes, enabling scrolling
  assert.equal(scroll.height, QUESTION_SHEET_MAX_SCROLL_ROWS);
  assert.ok(scroll.contentRows > scroll.height, 'multi-question form should overflow and scroll');

  const opt0 = scroll.items.find((i) => i.id === 'aq-opt-0-0');
  const opt1 = scroll.items.find((i) => i.id === 'aq-opt-0-1');
  assert.ok(opt0 && opt1);
  assert.equal(opt0.wrap, true);
  assert.equal(opt0.ellipsis, false);
  assert.ok(opt0.height >= 3, `expected long option to wrap into >=3 rows, got ${opt0.height}`);
  assert.equal(opt1.y, opt0.y + opt0.height, 'next option must start immediately after wrapped rows');
  const renderedLines = wrapWords(opt0.text, opt0.width);
  assert.equal(renderedLines.length, opt0.height);
  assert.ok(renderedLines[0].startsWith('( ) '));
  for (let i = 1; i < renderedLines.length; i++) {
    assert.ok(renderedLines[i].startsWith('    '), `continuation line ${i} must keep hanging indent`);
  }
  const reconstructed = renderedLines.map((l, i) => (i === 0 ? l.slice(4) : l.trimStart())).join(' ');
  assert.equal(reconstructed, longOpt);
  assert.doesNotMatch(opt0.text, /…/);

  // Compact form with 2 short questions fits without hitting the cap
  const twoQForm = {
    id: 'q-two',
    questions: [
      { question: 'первый вопрос?', options: ['да', 'нет'], multiSelect: false, allowOther: true },
      { question: 'второй вопрос?', options: ['вариант а', 'вариант б'], multiSelect: false, allowOther: true },
    ],
    answers: ['', ''],
    others: ['', ''],
    otherChecked: [false, false],
    busy: false,
  };
  const twoSheet = buildPaneSheet({
    kind: 'question',
    width: 60,
    height: 60,
    minTopY: 4,
    collapsed: false,
    PALETTE,
    textWidth,
    fitText,
    wrapWords,
    form: twoQForm,
    onToggleCollapse: () => {},
    onSubmit: () => {},
    onDecline: () => {},
    draw: () => {},
  });
  const twoScroll = twoSheet.items.find((i) => i.id === 'aq-scroll');
  assert.equal(twoScroll.height, twoScroll.contentRows);
  assert.ok(twoScroll.height < QUESTION_SHEET_MAX_SCROLL_ROWS);

  // Total question sheet height stays <= 60% of shared messages+question area across typical heights
  for (const h of [18, 27, 36, 50, 80]) {
    const minTopY = 4;
    const sharedRows = h - minTopY;
    const bounded = buildPaneSheet({
      kind: 'question',
      width: 60,
      height: h,
      minTopY,
      collapsed: false,
      PALETTE,
      textWidth,
      fitText,
      wrapWords,
      form,
      onToggleCollapse: () => {},
      onSubmit: () => {},
      onDecline: () => {},
      draw: () => {},
    });
    assert.ok(bounded);
    const msgRows = bounded.dividerY - (minTopY - 1);
    assert.equal(msgRows + bounded.totalHeight, sharedRows);
    assert.ok(
      bounded.totalHeight / sharedRows <= QUESTION_SHEET_MAX_SHARE,
      `height=${h}: sheet ${bounded.totalHeight}/${sharedRows} exceeded ${QUESTION_SHEET_MAX_SHARE}`,
    );
  }
});

test('PaneLayout.nextChoice opens new panes when space exists and returns null when full', () => {
  // Desktop 2x2: opens right, then splits active pane vertically, then fills remaining slot, then null
  const desk = new PaneLayout();
  desk.fitArea(140, 50, 8);
  const c1 = desk.nextChoice();
  assert.deepEqual(c1, { axis: 'x', side: 1, target: 1 });
  const p2 = desk.add(c1);
  assert.equal(p2, 2);
  desk.active = p2;

  const c2 = desk.nextChoice();
  assert.deepEqual(c2, { axis: 'y', side: 1, target: 2 });
  const p3 = desk.add(c2);
  assert.equal(p3, 3);
  desk.active = p3;

  const c3 = desk.nextChoice();
  assert.deepEqual(c3, { axis: 'y', side: 1, target: 1 });
  const p4 = desk.add(c3);
  assert.equal(p4, 4);

  assert.equal(desk.nextChoice(), null);

  // Portrait phone (1 col x 2 rows): opens below, then null
  const phone = new PaneLayout();
  phone.fitArea(45, 50, 8);
  const pc1 = phone.nextChoice();
  assert.deepEqual(pc1, { axis: 'y', side: 1, target: 1 });
  assert.equal(phone.add(pc1), 2);
  assert.equal(phone.nextChoice(), null);

  // Small screen (1 col x 1 row): immediately null
  const tiny = new PaneLayout();
  tiny.fitArea(45, 30, 8);
  assert.equal(tiny.nextChoice(), null);
});

test('formatHeaderContext adapts to available header width and hides when space is tight', () => {
  const usage = { contextUsed: 42300, contextLimit: 200000 };

  const wide = formatHeaderContext(usage, { availWidth: 60, titleWidth: 20 });
  assert.equal(wide?.text, 'контекст: 42.3K/200.0K · 21%');
  assert.equal(wide?.pct, 21);

  const medium = formatHeaderContext(usage, { availWidth: 38, titleWidth: 20 });
  assert.equal(medium?.text, '42.3K/200.0K · 21%');

  const compact = formatHeaderContext(usage, { availWidth: 28, titleWidth: 20 });
  assert.equal(compact?.text, '42.3K · 21%');

  // Not enough space left for title -> hide completely
  assert.equal(formatHeaderContext(usage, { availWidth: 24, titleWidth: 20 }), null);

  // Without limit (e.g. empty dialog)
  const noLim = formatHeaderContext({ contextUsed: 0, contextLimit: 0 }, { availWidth: 40, titleWidth: 12 });
  assert.equal(noLim?.text, 'контекст: 0 ток.');

  // Unknown usage -> null
  assert.equal(formatHeaderContext({ contextUsed: null, contextLimit: 0 }, { availWidth: 80, titleWidth: 10 }), null);
});

test('createHeaderContextTracker holds previous value during work, updates every 3 min, and flushes on turn end', () => {
  const tracker = createHeaderContextTracker();
  const base = 1_000_000;
  const sess = { key: 's1', engineThreadId: 't1', contextUsed: 10_000, contextLimit: 200_000 };

  // Initial idle sync
  assert.equal(tracker.sync(sess, { working: false, now: base }), true);
  assert.deepEqual(tracker.get('s1'), { contextUsed: 10_000, contextLimit: 200_000 });

  // Turn starts -> backend clears contextUsed to null, header keeps previous 10K
  sess.contextUsed = null;
  assert.equal(tracker.sync(sess, { working: true, startedAt: base + 1000, now: base + 1000 }), false);
  assert.deepEqual(tracker.get('s1'), { contextUsed: 10_000, contextLimit: 200_000 });
  assert.equal(tracker.nextDueAt(['s1'], base + 1000), base + 1000 + HEADER_CONTEXT_INTERVAL_MS);

  // Live updates before 3 minutes do NOT change displayed header context
  sess.contextUsed = 35_000;
  assert.equal(tracker.sync(sess, { working: true, now: base + 1000 + 60_000 }), false);
  assert.deepEqual(tracker.get('s1'), { contextUsed: 10_000, contextLimit: 200_000 });

  // At 3 minutes of work, header refreshes to latest live value
  sess.contextUsed = 52_000;
  assert.equal(tracker.sync(sess, { working: true, now: base + 1000 + HEADER_CONTEXT_INTERVAL_MS }), true);
  assert.deepEqual(tracker.get('s1'), { contextUsed: 52_000, contextLimit: 200_000 });

  // Next update within the second 3-min window is throttled again
  sess.contextUsed = 64_000;
  assert.equal(tracker.sync(sess, { working: true, now: base + 1000 + HEADER_CONTEXT_INTERVAL_MS + 30_000 }), false);
  assert.deepEqual(tracker.get('s1'), { contextUsed: 52_000, contextLimit: 200_000 });

  // Turn finishes -> immediately flushes final context
  assert.equal(tracker.sync(sess, { working: false, force: true, now: base + 1000 + HEADER_CONTEXT_INTERVAL_MS + 40_000 }), true);
  assert.deepEqual(tracker.get('s1'), { contextUsed: 64_000, contextLimit: 200_000 });
  assert.equal(tracker.nextDueAt(['s1'], base + 500_000), null);
});

test('PaneLayout serialize/restore preserves multi-pane arrangement, ratios, active pane, and rejects invalid shapes', () => {
  const original = new PaneLayout();
  original.fitArea(140, 50, 8);
  const p2 = original.add({ axis: 'x', side: 1, target: 1 });
  const p3 = original.add({ axis: 'y', side: 1, target: p2 });
  original.active = p3;
  original.focusCell = 3;
  original.ratio = { x: 0.38, y: 0.62 };

  const snap = original.serialize();
  const restored = new PaneLayout();
  assert.equal(restored.restore(snap), true);
  assert.deepEqual(restored.cells, [1, 2, 1, 3]);
  assert.equal(restored.active, 3);
  assert.equal(restored.focusCell, 3);
  assert.deepEqual(restored.ratio, { x: 0.38, y: 0.62 });
  assert.equal(restored.nextId, 4);

  // Can still add a 4th pane cleanly after restore
  restored.fitArea(140, 50, 8);
  const p4 = restored.add(restored.nextChoice());
  assert.equal(p4, 4);

  // Rejects L-shaped, diagonal, wrong length, or malformed snapshots
  const invalid = new PaneLayout();
  assert.equal(invalid.restore({ cells: [1, 1, 1, 2] }), false);
  assert.equal(invalid.restore({ cells: [1, 2, 2, 1] }), false);
  assert.equal(invalid.restore({ cells: [1, 2, 3] }), false);
  assert.equal(invalid.restore({ cells: [0, 1, 1, 1] }), false);
  assert.equal(invalid.restore(null), false);
  assert.deepEqual(invalid.cells, [1, 1, 1, 1]);
});

test('console favorites add, deduplicate, reorder with arrows, remove, and render list items', () => {
  let list = [];
  assert.equal(addConsoleFavorite(list, '   ').added, false);

  const a1 = addConsoleFavorite(list, '  git status -sb  ');
  assert.equal(a1.added, true);
  list = a1.list;
  assert.equal(addConsoleFavorite(list, 'git status -sb').reason, 'duplicate');

  list = addConsoleFavorite(list, 'npm test\nnpm run build').list;
  list = addConsoleFavorite(list, 'ls -la').list;
  assert.deepEqual(list, ['git status -sb', 'npm test\nnpm run build', 'ls -la']);

  // Move middle item up, then clamp at boundaries
  const m1 = moveConsoleFavorite(list, 1, -1);
  assert.equal(m1.moved, true);
  list = m1.list;
  assert.deepEqual(list, ['npm test\nnpm run build', 'git status -sb', 'ls -la']);
  assert.equal(moveConsoleFavorite(list, 0, -1).moved, false);
  assert.equal(moveConsoleFavorite(list, 2, 1).moved, false);

  // Render list items and verify arrow visibility & callbacks
  const picked = [];
  const moved = [];
  const removed = [];
  const built = buildConsoleFavoritesItems({
    favorites: list,
    width: 40,
    activeCommand: 'git status -sb',
    hoverOnly: false,
    PALETTE: { ...PALETTE, dim: '#6e5882', background: '#130e20', activeBg: '#271a40' },
    onSelect: (cmd) => picked.push(cmd),
    onMove: (i, step) => moved.push([i, step]),
    onRemove: (i) => removed.push(i),
  });
  assert.equal(built.contentRows, 3);
  assert.equal(built.items.find((i) => i.id === 'cfav-0')?.text, '› npm test ↵ npm run build');
  assert.equal(built.items.some((i) => i.id === 'cfav-move-0-up'), false);
  assert.equal(built.items.some((i) => i.id === 'cfav-move-0-down'), true);
  assert.equal(built.items.some((i) => i.id === 'cfav-move-1-up'), true);
  assert.equal(built.items.some((i) => i.id === 'cfav-move-1-down'), true);
  assert.equal(built.items.some((i) => i.id === 'cfav-move-2-up'), true);
  assert.equal(built.items.some((i) => i.id === 'cfav-move-2-down'), false);

  built.items.find((i) => i.id === 'cfav-0').onActivate();
  built.items.find((i) => i.id === 'cfav-move-1-up').onActivate();
  built.items.find((i) => i.id === 'cfav-del-2').onActivate();
  assert.deepEqual(picked, ['npm test\nnpm run build']);
  assert.deepEqual(moved, [[1, -1]]);
  assert.deepEqual(removed, [2]);

  const rem = removeConsoleFavorite(list, 2);
  assert.equal(rem.removed, true);
  assert.deepEqual(rem.list, ['npm test\nnpm run build', 'git status -sb']);

  const empty = buildConsoleFavoritesItems({
    favorites: [],
    width: 30,
    PALETTE: { ...PALETTE, dim: '#6e5882' },
  });
  assert.equal(empty.items[0].text, 'нет сохранённых команд');
});

test('buildStepsDividerItems places crossbar with optional fold button cleanly across widths', () => {
  const toggle = { id: 'mfold-0', type: 'button', text: '[показать целиком]' };
  const wide = buildStepsDividerItems({ idx: 0, y: 20, innerW: 70, color: '#6e5882', toggle });
  assert.equal(wide.nextY, 21);
  assert.equal(wide.items.map((i) => i.text).join(''), '├─[показать целиком]────────');

  const noFold = buildStepsDividerItems({ idx: 1, y: 10, innerW: 70, color: '#6e5882' });
  assert.equal(noFold.items[0].text, '├─');
  assert.equal(noFold.items.map((i) => i.text).join(''), '├' + '─'.repeat(27));

  const narrow = buildStepsDividerItems({ idx: 2, y: 20, innerW: 26, color: '#6e5882', toggle });
  assert.equal(narrow.items.some((i) => i.id === 'mfold-0'), true);
  assert.equal(narrow.items.map((i) => i.text).join(''), '├─[показать целиком]────');
});

test('help items split unseen updates into a new section only for returning users', () => {
  assert.equal(HELP_ITEMS.length, 17);
  const latestId = latestHelpId();
  assert.equal(latestId, 22);
  const pluginsSection = HELP_ITEMS[HELP_ITEMS.length - 1];
  assert.equal(pluginsSection.section, 'у плагинов:');
  assert.equal(pluginsSection.items.length, 5);

  // First-time user (seenId = 0): show all items cleanly without "новое" header, security notice pinned first
  const first = splitHelpItems(0);
  assert.equal(first.hasUnseen, true);
  assert.equal(first.showNewSection, false);
  assert.equal(first.newItems.length, 0);
  assert.equal(first.regularItems.length, HELP_ITEMS.length);
  assert.equal(first.regularItems[0].id, 13);
  assert.equal(first.regularItems[1].id, 9);

  // Up-to-date user: no auto-show, manual reopen shows all items with security notice pinned first
  const upToDate = splitHelpItems(latestId);
  assert.equal(upToDate.hasUnseen, false);
  assert.equal(upToDate.showNewSection, false);
  assert.equal(upToDate.regularItems.length, HELP_ITEMS.length);
  assert.equal(upToDate.regularItems[0].id, 13);
  assert.equal(upToDate.regularItems[1].id, 9);

  // Returning user with seenId = latestId - 1 sees latestId in new section, and security notice (id 13) + exe token notice (id 9) first right after it
  const withNew = splitHelpItems(latestId - 1);
  assert.equal(withNew.showNewSection, true);
  assert.deepEqual(withNew.newItems.map((i) => i.id), [latestId]);
  assert.equal(withNew.regularItems[0].id, 13);
  assert.equal(withNew.regularItems[1].id, 9);

  // Returning user when ALL entries are newer than seenId: no "новенькое" header
  const allNew = splitHelpItems(3);
  assert.equal(allNew.hasUnseen, true);
  assert.equal(allNew.showNewSection, false);
  assert.equal(allNew.newItems.length, 0);
  assert.equal(allNew.regularItems.length, HELP_ITEMS.length);

  // Returning user when a new or updated item gets a higher id
  const updatedList = [
    HELP_ITEMS[0],
    { id: latestId + 1, text: 'обновлённый пункт справки' },
    HELP_ITEMS[2],
    HELP_ITEMS[3],
  ];
  const returning = splitHelpItems(latestId, updatedList);
  assert.equal(returning.hasUnseen, true);
  assert.equal(returning.showNewSection, true);
  assert.deepEqual(returning.newItems.map((i) => i.id), [latestId + 1]);
  assert.deepEqual(returning.regularItems.map((i) => i.id), [HELP_ITEMS[0].id, HELP_ITEMS[2].id, HELP_ITEMS[3].id]);
});

test('smart message selection excludes ASCII message borders first while keeping them selectable on border start or drag-out', () => {
  const items = [
    // Assistant message (left-aligned)
    { id: 'mh-0', type: 'text', x: 1, y: 0, width: 30, text: '╭─ @kurisu ───────────────────' },
    { id: 'm0-t-0-0', type: 'text', x: 1, y: 1, width: 2, text: '│ ' },
    { id: 'm0-b-0-0', type: 'rich', x: 3, y: 1, width: 40, runs: [{ text: 'Первая строка' }] },
    { id: 'm0-bl-1', type: 'text', x: 1, y: 2, width: 2, text: '│ ' },
    { id: 'm0-cr-2-top', type: 'text', x: 1, y: 3, width: 2, text: '│ ' },
    { id: 'm0-ch-2', type: 'text', x: 3, y: 3, width: 20, text: '╭─ js ──────────────' },
    { id: 'm0-cp-2', type: 'button', x: 23, y: 3, text: '[копировать]' },
    { id: 'm0-cl-2-0', type: 'text', x: 1, y: 4, width: 2, text: '│ ' },
    { id: 'm0-cc-2-0', type: 'rich', x: 3, y: 4, width: 30, runs: [{ text: '│ ', decoration: true }, { text: '  return 42;' }] },
    { id: 'm0-cb-r-2', type: 'text', x: 1, y: 5, width: 2, text: '│ ' },
    { id: 'm0-cb-2', type: 'text', x: 3, y: 5, width: 30, text: '╰─────────────────────────────' },
    { id: 'mst-dl-0', type: 'text', x: 1, y: 6, width: 2, text: '├─' },
    { id: 'mfold-0', type: 'button', x: 3, y: 6, text: '[свернуть]' },
    { id: 'mst-r-0-0-0', type: 'text', x: 1, y: 7, width: 2, text: '│ ' },
    { id: 'mst-0-0-0', type: 'rich', x: 3, y: 7, width: 30, runs: [{ text: '  ✓ ' }, { text: 'готово' }] },
  ];
  const assistantRegion = buildMessageSelectionRegion({
    id: 'msel-0',
    items,
    firstBodyItem: 1,
    endBodyItem: items.length,
    headerY: 0,
    bodyStartY: 1,
    footerY: 8,
    footerEndY: 9,
    alignRight: false,
    railX: 1,
    measure: textWidth,
  });

  // Prose, indented code (without inner '│ '), and step text are captured; blank row, code frame, and crossbar are excluded.
  assert.deepEqual(assistantRegion.rows, [
    { y: 1, startX: 3, endX: 16 },
    { y: 4, startX: 5, endX: 17 },
    { y: 7, startX: 3, endX: 13 },
  ]);

  // Right-aligned user message
  const userItems = [
    { id: 'm1-b-0-0', type: 'rich', x: 20, y: 12, width: 17, runs: [{ text: 'Привет, это первая' }] },
    { id: 'm1-b-1-0', type: 'rich', x: 20, y: 13, width: 17, runs: [{ text: 'строка' }] },
    { id: 'mrr-1-12', type: 'text', x: 38, y: 12, width: 2, text: ' │' },
    { id: 'mrr-1-13', type: 'text', x: 38, y: 13, width: 2, text: ' │' },
  ];
  const userRegion = buildMessageSelectionRegion({
    id: 'msel-1',
    items: userItems,
    firstBodyItem: 0,
    endBodyItem: userItems.length,
    headerY: 11,
    bodyStartY: 12,
    footerY: 14,
    footerEndY: 15,
    alignRight: true,
    railX: 39,
    measure: textWidth,
  });
  assert.deepEqual(userRegion.rows, [
    { y: 12, startX: 20, endX: 37 },
    { y: 13, startX: 20, endX: 26 },
  ]);

  // Paint onto a Grid and verify row segmentation (text vs border vs pad)
  const grid = new Grid(44, 16);
  grid.write(1, 0, '╭─ @kurisu ───────────────────');
  grid.write(1, 1, '│ ');
  grid.write(3, 1, 'Первая строка');
  grid.write(1, 2, '│ ');
  grid.write(1, 3, '│ ');
  grid.write(3, 3, '╭─ js ─────────(копировать)');
  grid.write(1, 4, '│ ');
  grid.write(3, 4, '│   return 42;');
  grid.write(1, 8, '╰─(···)─12:00──────');
  grid.write(24, 11, '──────── user ─╮');
  grid.write(20, 12, 'Привет, это перва');
  grid.write(38, 12, ' │');
  grid.write(20, 13, 'строка');
  grid.write(38, 13, ' │');
  grid.write(23, 14, '──12:01─(···)──╯');

  const regions = [assistantRegion, userRegion];
  const plans = buildSelectionRowPlans(regions, 0, 16);
  const segText = (y) =>
    classifyRowSegments(grid.cells[y], plans.get(y)).map((s) => [s.kind, s.cells.map((c) => c.glyph).join('')]);

  assert.deepEqual(segText(0), [['pad', ' '], ['border', '╭─ @kurisu ───────────────────']]);
  assert.deepEqual(segText(1), [['pad', ' '], ['border', '│ '], ['text', 'Первая строка']]);
  assert.deepEqual(segText(2), [['pad', ' '], ['border', '│']]);
  assert.deepEqual(segText(4), [['pad', ' '], ['border', '│ │ '], ['text', '  return 42;']]);
  assert.deepEqual(segText(8), [['pad', ' '], ['border', '╰─(···)─12:00──────']]);
  assert.deepEqual(segText(12), [
    ['pad', ' '.repeat(20)],
    ['text', 'Привет, это перва'],
    ['pad', ' '],
    ['border', ' │'],
  ]);
  assert.deepEqual(segText(13), [
    ['pad', ' '.repeat(20)],
    ['text', 'строка'],
    ['pad', ' '.repeat(12)],
    ['border', ' │'],
  ]);
  assert.deepEqual(segText(14), [['pad', ' '.repeat(23)], ['border', '──12:01─(···)──╯']]);

  const hasGlyphAt = (x, y) => {
    const c = grid.cells[y]?.[x];
    return Boolean(c && (c.continuation || (c.glyph ?? ' ') !== ' '));
  };

  // Start region detection: inside prose/code/blank body => text-only; on rails/headers/footers/code-frame => border mode
  assert.equal(findSelectionStartRegion(regions, 5, 1, hasGlyphAt), assistantRegion);
  assert.equal(findSelectionStartRegion(regions, 2, 1, hasGlyphAt), assistantRegion);
  assert.equal(findSelectionStartRegion(regions, 1, 1, hasGlyphAt), null); // left rail '│'
  assert.equal(findSelectionStartRegion(regions, 5, 0, hasGlyphAt), null); // header '╭─'
  assert.equal(findSelectionStartRegion(regions, 5, 8, hasGlyphAt), null); // footer '╰─'
  assert.equal(findSelectionStartRegion(regions, 5, 3, hasGlyphAt), null); // code block top frame '╭─ js'
  assert.equal(findSelectionStartRegion(regions, 3, 4, hasGlyphAt), null); // code inner rail '│'
  assert.equal(findSelectionStartRegion(regions, 5, 4, hasGlyphAt), assistantRegion); // code text
  assert.equal(findSelectionStartRegion(regions, 5, 2, hasGlyphAt), assistantRegion); // blank body line empty area

  assert.equal(findSelectionStartRegion(regions, 22, 12, hasGlyphAt), userRegion);
  assert.equal(findSelectionStartRegion(regions, 38, 12, hasGlyphAt), userRegion); // space before right rail
  assert.equal(findSelectionStartRegion(regions, 39, 12, hasGlyphAt), null); // right rail '│'
  assert.equal(findSelectionStartRegion(regions, 30, 11, hasGlyphAt), null); // user header
  assert.equal(findSelectionStartRegion(regions, 30, 14, hasGlyphAt), null); // user footer

  // Drag zone transitions: stays text-only inside message body, switches to border-inclusive on rail/header/footer/other msg
  assert.equal(isPointInSelectionDragZone(assistantRegion, 10, 4), true);
  assert.equal(isPointInSelectionDragZone(assistantRegion, 2, 1), true);
  assert.equal(isPointInSelectionDragZone(assistantRegion, 1, 1), false); // dragged onto left rail
  assert.equal(isPointInSelectionDragZone(assistantRegion, 10, 0), false); // dragged onto header
  assert.equal(isPointInSelectionDragZone(assistantRegion, 10, 8), false); // dragged onto footer
  assert.equal(isPointInSelectionDragZone(assistantRegion, 22, 12), false); // dragged into next message

  assert.equal(isPointInSelectionDragZone(userRegion, 22, 13), true);
  assert.equal(isPointInSelectionDragZone(userRegion, 5, 13), true); // empty left space of right-aligned msg
  assert.equal(isPointInSelectionDragZone(userRegion, 39, 12), false); // dragged onto right rail
  assert.equal(isPointInSelectionDragZone(userRegion, 22, 11), false); // dragged onto header
  assert.equal(isPointInSelectionDragZone(userRegion, 22, 14), false); // dragged onto footer
});

test('server serves entire frontend ES module graph including framemono modules', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-static-graph-'));
  const fakeEngine = { isAvailable: () => false, shutdownAll: () => {} };
  const inst = createChatApiServer({
    openclawConfig: {},
    openclawDir: dir,
    dbPath: path.join(dir, 'amadeus.db'),
    adminMetaPath: path.join(dir, 'admin-users.json'),
    adminTokensPath: path.join(dir, 'admin-tokens.json'),
    loginCodesPath: path.join(dir, 'login-codes.json'),
    accessRequestsPath: path.join(dir, 'access-requests.json'),
    selfChatPath: path.join(dir, 'self-chat.json'),
    projectsPath: path.join(dir, 'projects.json'),
    artifactsPath: path.join(dir, 'artifacts.json'),
    internalKey: 'k'.repeat(48),
    codexEngine: fakeEngine,
    agyEngine: fakeEngine,
    enableTelegramPoller: false,
    pilot: async () => ({ devices: [], bindings: [] }),
  });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const port = inst.server.address().port;

  try {
    const htmlRes = await fetch(`http://127.0.0.1:${port}/app/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /src="\/app\/app\.js\?v=[^"]+"/);

    const visited = new Set();
    const queue = ['/app/app.js', '/admin/admin.js'];
    const importRe = /(?:import|export)\s+(?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*\s+as\s+[\w$]+)?\s*from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

    while (queue.length) {
      const urlPath = queue.shift();
      const clean = urlPath.split('?')[0];
      if (visited.has(clean)) continue;
      visited.add(clean);

      const res = await fetch(`http://127.0.0.1:${port}${urlPath}`);
      assert.equal(res.status, 200, `expected 200 for ${urlPath}, got ${res.status}`);
      const ct = res.headers.get('content-type') || '';
      assert.match(ct, /javascript/, `expected JS content-type for ${urlPath}, got ${ct}`);
      const body = await res.text();
      for (const m of body.matchAll(importRe)) {
        const spec = m[1] || m[2];
        if (!spec) continue;
        const resolved = spec.startsWith('/')
          ? spec
          : path.posix.normalize(path.posix.join(path.posix.dirname(clean), spec));
        queue.push(resolved);
      }
    }

    assert.ok(visited.has('/app/framemono/index.js'));
    assert.ok(visited.has('/app/framemono/selection.js'));
    assert.ok(visited.has('/app/framemono/grid.js'));
    assert.ok(visited.has('/app/framemono/font-coverage.js'));

    const missingRes = await fetch(`http://127.0.0.1:${port}/app/framemono/does-not-exist.js`);
    assert.equal(missingRes.status, 404);
  } finally {
    await new Promise((r) => inst.server.close(r));
    inst.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Grid supports tall virtualized dialogs (>4000 rows) with lazy sparse row allocation', () => {
  const grid = new Grid(160, 12000);
  assert.equal(grid.cells.length, 12000);
  assert.equal(grid.cells[0], null);
  assert.equal(grid.cells[5000], null);

  grid.write(2, 5000, 'привет мир');
  grid.fillBg(0, 5001, 4, 1, '#123456');
  assert.ok(Array.isArray(grid.cells[5000]));
  assert.equal(grid.cells[5000][2].glyph, 'п');
  assert.equal(grid.cells[5001][0].bg, '#123456');
  assert.equal(grid.cells[4999], null);

  grid.erase(2, 5000);
  assert.equal(grid.cells[5000][2], null);

  grid.clearRange(5000, 5002);
  assert.equal(grid.cells[5000], null);
  assert.equal(grid.cells[5001], null);

  assert.throws(() => new Grid(0, 10), RangeError);
  assert.throws(() => new Grid(MAX_GRID_COLUMNS + 1, 10), RangeError);
  assert.throws(() => new Grid(10, MAX_GRID_ROWS + 1), RangeError);
});

test('FrameMono reliably clicks buttons, blocks text selection on action clicks, defers selection DOM rebuild mid-click, and preserves inactive panes', async () => {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    CSS: globalThis.CSS,
    Path2D: globalThis.Path2D,
  };

  class MockNode {
    constructor(tagName) {
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this.nodeType = this.tagName === '#TEXT' ? 3 : 1;
      this.parentNode = null;
      this.childNodes = [];
      this.style = {
        setProperty() {},
      };
      this.dataset = {};
      this.attributes = new Map();
      this.listeners = new Map();
      this.className = '';
      this._classes = new Set();
      this.classList = {
        add: (...cls) => cls.forEach((c) => this._classes.add(c)),
        remove: (...cls) => cls.forEach((c) => this._classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !this._classes.has(c) : Boolean(force);
          if (on) this._classes.add(c);
          else this._classes.delete(c);
        },
        contains: (c) => this._classes.has(c),
      };
      this.disabled = false;
      this.hidden = false;
      this.inert = false;
      this.focusCalls = [];
      this.replaceChildrenCalls = 0;
    }
    get children() {
      return this.childNodes.filter((n) => n.nodeType === 1);
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        const node = typeof n === 'string' ? document.createTextNode(n) : n;
        if (node.parentNode) node.remove();
        node.parentNode = this;
        this.childNodes.push(node);
      }
    }
    replaceChildren(...nodes) {
      this.replaceChildrenCalls++;
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.childNodes.indexOf(this);
      if (i >= 0) this.parentNode.childNodes.splice(i, 1);
      this.parentNode = null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    addEventListener(type, fn) {
      let list = this.listeners.get(type);
      if (!list) {
        list = [];
        this.listeners.set(type, list);
      }
      list.push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    }
    dispatch(type, init = {}) {
      const event = {
        type,
        target: init.target ?? this,
        button: init.button ?? 0,
        buttons: init.buttons ?? 0,
        detail: init.detail ?? 1,
        shiftKey: Boolean(init.shiftKey),
        pointerType: init.pointerType ?? 'mouse',
        pointerId: init.pointerId ?? 1,
        clientX: init.clientX ?? 0,
        clientY: init.clientY ?? 0,
        defaultPrevented: false,
        stopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
        stopImmediatePropagation() { this.stopped = true; },
      };
      let cur = this;
      while (cur) {
        if (cur.inert) break;
        const list = [...(cur.listeners.get(type) ?? [])];
        for (const fn of list) fn(event);
        if (event.stopped) break;
        cur = cur.parentNode;
      }
      return event;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: parseFloat(this.style.width) || 320, height: parseFloat(this.style.height) || 140 };
    }
    getContext() {
      return {
        font: '',
        globalAlpha: 1,
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        lineCap: 'butt',
        lineJoin: 'miter',
        textBaseline: 'middle',
        textAlign: 'left',
        setTransform() {},
        fillRect() {},
        clearRect() {},
        fillText() {},
        strokeText() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        arc() {},
        arcTo() {},
        rect() {},
        closePath() {},
        stroke() {},
        fill() {},
        save() {},
        restore() {},
        clip() {},
        measureText: () => ({ width: 8 }),
      };
    }
    focus(opts) {
      this.focusCalls.push(opts ?? null);
      document.activeElement = this;
      this.dispatch('focus');
    }
    blur() {
      if (document.activeElement === this) document.activeElement = null;
      this.dispatch('blur');
    }
    matches(sel) {
      return sel === ':focus-visible' && document.activeElement === this;
    }
    click() {
      this.dispatch('click', { target: this });
    }
  }

  const winListeners = new Map();
  let selectionState = { isCollapsed: true, rangeCount: 0, anchorNode: null, focusNode: null };
  const mockDoc = new MockNode('#DOCUMENT');
  mockDoc.head = new MockNode('head');
  mockDoc.activeElement = null;
  mockDoc.querySelector = () => ({});
  mockDoc.createElement = (tag) => new MockNode(tag);
  mockDoc.createTextNode = (data) => {
    const t = new MockNode('#text');
    t.data = String(data);
    return t;
  };
  mockDoc.createDocumentFragment = () => {
    const f = new MockNode('#fragment');
    f.nodeType = 11;
    return f;
  };
  const mockWin = {
    devicePixelRatio: 1,
    getSelection: () => selectionState,
    addEventListener(type, fn) {
      let list = winListeners.get(type);
      if (!list) { list = []; winListeners.set(type, list); }
      list.push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    dispatch(type, init = {}) {
      const event = { type, ...init, preventDefault() {}, stopImmediatePropagation() {} };
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(event);
    },
  };

  globalThis.window = mockWin;
  globalThis.document = mockDoc;
  globalThis.CSS = { supports: () => true };
  globalThis.Path2D = class { rect() {} moveTo() {} lineTo() {} closePath() {} };

  let view = null;
  try {
    const { FrameMono } = await import('./public/framemono/index.js');
    view = new FrameMono({ columns: 40, rows: 10, cellWidth: 8, cellHeight: 14, fontSize: 12 });
    let foldClicks = 0;
    let otherClicks = 0;
    let paneActivated = 0;
    let innerBtnClicks = 0;
    let muteClicks = 0;

    view.render([
      { id: 'txt-0', type: 'text', x: 1, y: 1, text: 'обычный текст' },
      { id: 'mfold-0', type: 'button', x: 2, y: 2, text: '[показать целиком]', onActivate: () => { foldClicks++; } },
      { id: 'other-0', type: 'button', x: 2, y: 3, text: '[другая]', onActivate: () => { otherClicks++; } },
      { id: 'menu-0', type: 'menu', compact: true, x: 2, y: 4, text: '[···]', options: [{ text: 'копировать', onActivate() {} }] },
      { id: 'sess-sub', type: 'button', x: 6, y: 6, width: 12, fullHitWidth: true, hoverGroup: 'sub1', text: 'подчат', onActivate() {} },
      { id: 'smute-sub', type: 'button', x: 3, y: 6, text: '[○̸]', hoverGroup: 'sub1', hoverOnly: true, onActivate: () => { muteClicks++; } },
      {
        id: 'pane-2',
        type: 'pane',
        x: 20,
        y: 5,
        width: 18,
        height: 4,
        inactive: true,
        label: 'второе окно',
        onActivate: () => { paneActivated++; },
        items: [
          { id: 'inner-btn', type: 'button', x: 1, y: 1, text: '[внутри]', onActivate: () => { innerBtnClicks++; } },
        ],
      },
    ]);

    const pt = (col, row) => ({ clientX: col * 8 + 4, clientY: row * 14 + 7 });
    const clickAt = (target, col, row, { detail = 1, shiftKey = false } = {}) => {
      const p = pt(col, row);
      target.dispatch('pointerdown', { ...p, button: 0, detail, shiftKey });
      const md = target.dispatch('mousedown', { ...p, button: 0, detail, shiftKey });
      target.dispatch('pointerup', { ...p, button: 0, detail, shiftKey });
      mockWin.dispatch('pointerup', { ...p, button: 0, detail, shiftKey });
      target.dispatch('click', { ...p, button: 0, detail, shiftKey });
      return md;
    };

    // 1. Single, double, and triple clicks on buttons and menus prevent text selection and activate reliably.
    for (const detail of [1, 2, 3]) {
      const md = clickAt(view.selection, 5, 2, { detail });
      assert.equal(md.defaultPrevented, true, `button mousedown detail=${detail} must prevent text selection`);
    }
    assert.equal(foldClicks, 3);
    assert.deepEqual(view.nodes.get('mfold-0').el.focusCalls.at(-1), { preventScroll: true });

    const menuMd = view.selection.dispatch('mousedown', { ...pt(3, 4), button: 0, detail: 2 });
    assert.equal(menuMd.defaultPrevented, true, 'menu double-click must prevent text selection');

    // Plain text and Shift+click still allow native text selection.
    const textMd = view.selection.dispatch('mousedown', { ...pt(3, 1), button: 0, detail: 1 });
    assert.equal(textMd.defaultPrevented, false);
    const shiftMd = view.selection.dispatch('mousedown', { ...pt(5, 2), button: 0, detail: 1, shiftKey: true });
    assert.equal(shiftMd.defaultPrevented, false);

    // 2. Pre-existing non-collapsed selection must NOT trap rapid button clicks.
    selectionState = { isCollapsed: false, rangeCount: 1, anchorNode: view.selection, focusNode: view.selection };
    clickAt(view.selection, 5, 2, { detail: 1 });
    clickAt(view.selection, 5, 2, { detail: 2 });
    assert.equal(foldClicks, 5);

    // Dragging from plain text onto a button with non-collapsed selection must NOT activate the button.
    view.selection.dispatch('pointerdown', { ...pt(3, 1), button: 0 });
    mockWin.dispatch('pointerup', { ...pt(5, 2), button: 0 });
    view.selection.dispatch('click', { ...pt(5, 2), button: 0 });
    assert.equal(foldClicks, 5);

    // Pressing Button A and releasing on Button B must NOT activate Button B.
    view.selection.dispatch('pointerdown', { ...pt(5, 2), button: 0 });
    mockWin.dispatch('pointerup', { ...pt(5, 3), button: 0 });
    view.selection.dispatch('click', { ...pt(5, 3), button: 0 });
    assert.equal(otherClicks, 0);

    // 3. Clicking directly on view.element (before debounced selection window catches up after scroll) works immediately.
    selectionState = { isCollapsed: true, rangeCount: 0, anchorNode: null, focusNode: null };
    view.element.dispatch('pointermove', { ...pt(5, 2) });
    assert.equal(view.element.style.cursor, 'pointer');
    clickAt(view.element, 5, 2, { detail: 1 });
    assert.equal(foldClicks, 6);

    // 4. syncSelection is deferred while pointer is held down so mousedown target is never detached mid-click.
    view.syncSelection();
    const beforeReplaces = view.selection.replaceChildrenCalls;
    view.element.dispatch('pointerdown', { ...pt(5, 2), button: 0 });
    view.grid.write(1, 1, 'изменилось!');
    view.syncSelection();
    assert.equal(view.selection.replaceChildrenCalls, beforeReplaces);
    assert.equal(view._selSyncDeferred, true);
    mockWin.dispatch('pointerup', { ...pt(5, 2), button: 0 });
    assert.equal(view._selSyncDeferred, false);

    // 5. Inactive pane keeps its FrameMono inert and routes first click to pane activation, not inner buttons.
    const paneEntry = view.nodes.get('pane-2');
    assert.equal(paneEntry.activate.hidden, false);
    assert.equal(paneEntry.view.element.inert, true);
    paneEntry.activate.dispatch('click', { target: paneEntry.activate });
    assert.equal(paneActivated, 1);
    assert.equal(innerBtnClicks, 0);

    // 6. Clicking a hoverOnly button activates it without sticking visible after pointer leaves; keyboard focus still reveals it.
    const muteItem = view.items.find((i) => i.id === 'smute-sub');
    assert.equal(view.isItemHoverVisible(muteItem), false);
    view.element.dispatch('pointermove', { ...pt(7, 6) });
    assert.equal(view.isItemHoverVisible(muteItem), true);
    view.element.dispatch('pointermove', { ...pt(4, 6) });
    clickAt(view.element, 4, 6, { detail: 1 });
    assert.equal(muteClicks, 1);
    view.element.dispatch('pointerleave');
    assert.equal(view.isItemHoverVisible(muteItem), false, 'hoverOnly button must hide when pointer leaves after click');
    // Keyboard focus (without pointer click) still shows the hoverOnly button.
    view.nodes.get('smute-sub').el.focus();
    assert.equal(view.isItemHoverVisible(muteItem), true);
    view.nodes.get('smute-sub').el.blur();
    assert.equal(view.isItemHoverVisible(muteItem), false);

    await Promise.allSettled([view.fontReady, paneEntry.view.fontReady]);
  } finally {
    view?.dispose();
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.CSS = saved.CSS;
    globalThis.Path2D = saved.Path2D;
  }
});
