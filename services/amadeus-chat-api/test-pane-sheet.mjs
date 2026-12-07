import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPaneSheet } from './public/modules/pane-sheet.js';
import { PaneLayout } from './public/modules/pane-layout.js';

const PALETTE = {
  positive: '#ffb4d1',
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

