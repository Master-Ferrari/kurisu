import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAuthModal } from './public/modules/auth-ui.js';
import { textWidth } from './public/framemono/grid.js';

function makeCloseBtn(id, w, onClose) {
  return { id, type: 'button', x: w - 4, y: 0, text: '[x]', onActivate: onClose };
}

function makeAuthCtx(modal, overrides = {}) {
  let draws = 0;
  const focused = [];
  const state = {
    cols: 100,
    rows: 34,
    modal,
    authEpoch: 0,
    ...(overrides.state || {}),
  };
  return {
    state,
    focused,
    get draws() { return draws; },
    draw() { draws++; },
    frame: { focus(id) { focused.push(id); } },
    api: overrides.api || (async () => ({ methods: { telegram: { enabled: true }, email: { enabled: false } } })),
    getNative: () => overrides.native ?? null,
    loadAuthenticatedData: overrides.loadAuthenticatedData || (async () => {}),
    showNotice: overrides.showNotice || (() => {}),
  };
}

test('auth-ui: login picker shows only 3 centered buttons with top and bottom padding', () => {
  const modal = {
    kind: 'login-code',
    authTab: '',
    configLoaded: true,
    authConfig: { methods: { telegram: { enabled: true }, email: { enabled: false } } },
  };
  const ctx = makeAuthCtx(modal, {
    native: {
      getCoreOrigin: async () => 'https://core.example.com',
      setCoreOrigin: async () => ({ targetPath: '/app/' }),
    },
  });

  const overlay = buildAuthModal(ctx, modal, makeCloseBtn);
  assert.equal(overlay.type, 'overlay');
  assert.equal(overlay.height, 5, 'box should have top border, 1 blank row, 1 button row, 1 blank row, bottom border');

  const scroll = overlay.items.find((i) => i.id === 'au-scroll');
  assert.ok(scroll);
  assert.equal(scroll.height, 3);
  assert.equal(scroll.contentRows, 3);

  const items = scroll.items;
  assert.equal(items.length, 3, 'picker should contain only the 3 auth method buttons');
  assert.deepEqual(
    items.map((i) => i.text),
    ['[2fa]', '[тг]', '[приглашение]']
  );
  assert.ok(items.every((i) => i.type === 'button' && i.y === 1), 'all 3 buttons sit on y=1 (1 row padding above and below)');

  const viewportW = overlay.width - 2;
  const firstX = items[0].x;
  const lastRight = items[items.length - 1].x + textWidth(items[items.length - 1].text);
  const rightPad = viewportW - lastRight;
  assert.ok(Math.abs(firstX - rightPad) <= 1, `buttons should be horizontally centered (left=${firstX}, right=${rightPad})`);
});

test('auth-ui: clicking a picker button opens stage 2 with minimal labels and back button', () => {
  const modal = {
    kind: 'login-code',
    authTab: '',
    configLoaded: true,
    authConfig: { methods: { telegram: { enabled: true }, email: { enabled: false } } },
  };
  const ctx = makeAuthCtx(modal);

  // Stage 1 -> click [2fa]
  const picker = buildAuthModal(ctx, modal, makeCloseBtn);
  const btn2fa = picker.items.find((i) => i.id === 'au-scroll').items.find((i) => i.id === 'au-pick-totp');
  assert.ok(btn2fa);
  btn2fa.onActivate();
  assert.equal(modal.authTab, 'totp');

  const totpOverlay = buildAuthModal(ctx, modal, makeCloseBtn);
  const totpItems = totpOverlay.items.find((i) => i.id === 'au-scroll').items;
  assert.equal(totpOverlay.items.find((i) => i.id === 'au-box').title, 'вход · 2fa');
  assert.ok(!totpItems.some((i) => i.id === 'au-tab-div'), 'stage 2 has no tab bar divider');
  const backBtn = totpItems.find((i) => i.id === 'au-totp-back');
  assert.ok(backBtn);
  backBtn.onActivate();
  assert.equal(modal.authTab, '');

  // Stage 1 -> click [тг] -> minimal label (no bot username hint)
  const picker2 = buildAuthModal(ctx, modal, makeCloseBtn);
  picker2.items.find((i) => i.id === 'au-scroll').items.find((i) => i.id === 'au-pick-tg').onActivate();
  assert.equal(modal.authTab, 'tg');
  const tgItems = buildAuthModal(ctx, modal, makeCloseBtn).items.find((i) => i.id === 'au-scroll').items;
  assert.equal(tgItems.find((i) => i.id === 'lc-lbl').text, 'ник или @username:');
  assert.ok(tgItems.find((i) => i.id === 'lc-pick-back'));
});

test('auth-ui: standalone server modal renders minimal core address form', async () => {
  const switched = [];
  const modal = {
    kind: 'auth-server',
    currentCoreOrigin: 'https://amadeus.example.com',
    serverInput: 'https://amadeus.example.com',
    coreOriginLoaded: true,
  };
  const ctx = makeAuthCtx(modal, {
    native: {
      getCoreOrigin: async () => 'https://amadeus.example.com',
      setCoreOrigin: async (raw) => {
        switched.push(raw);
        return { targetPath: '/app/' };
      },
    },
  });

  const overlay = buildAuthModal(ctx, modal, makeCloseBtn);
  assert.equal(overlay.items.find((i) => i.id === 'au-box').title, 'сервер');
  const items = overlay.items.find((i) => i.id === 'au-scroll').items;
  assert.ok(!items.some((i) => i.id === 'au-srv-cur'), 'no redundant current-core hint line');
  assert.equal(items.find((i) => i.id === 'au-srv-lbl').text, 'адрес:');
  const input = items.find((i) => i.id === 'au-server-in');
  assert.equal(input.value, 'https://amadeus.example.com');
  const saveBtn = items.find((i) => i.id === 'au-srv-save');
  await saveBtn.onActivate();
  assert.deepEqual(switched, ['https://amadeus.example.com']);
});
