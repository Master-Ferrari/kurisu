import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createClientLogs } from './public/modules/client-logs.js';

test('client logs correlate preview failures without exporting private strings', () => {
  const listeners = {};
  const img = {
    matches: selector => selector === 'img[data-fm-id^="plg-thumb-"]',
    src: 'data:image/svg+xml,PRIVATE', alt: 'PRIVATE', complete: true, loading: 'lazy',
    naturalWidth: 0, naturalHeight: 0,
    getBoundingClientRect: () => ({ width: 120, height: 50, left: 1, top: 1, bottom: 51, right: 121 }),
  };
  const win = {
    addEventListener(type, handler) { listeners[type] = handler; },
    document: { querySelectorAll: () => [img] },
    navigator: { userAgent: 'PRIVATE Windows Chrome/120' },
    innerWidth: 800, innerHeight: 600,
    getComputedStyle: () => ({ visibility: 'visible', opacity: '1' }),
  };
  const logs = createClientLogs(win);
  listeners.error({ target: img });
  listeners.error({ target: win, filename: 'https://PRIVATE/app/app.js?PRIVATE', error: new TypeError('PRIVATE') });
  listeners.unhandledrejection({ reason: { name: 'PRIVATE' } });
  listeners.securitypolicyviolation({ effectiveDirective: 'img-src', blockedURI: 'data', disposition: 'enforce' });
  logs.apiFailure('/app/api/plugins?PRIVATE', 403);
  const text = logs.report('web', '3');
  assert.doesNotMatch(text, /PRIVATE/);
  const { previews, events } = JSON.parse(text);
  assert.equal(previews[0].number, events[0].number);
  assert.deepEqual(previews[0].size, [120, 50]);
  assert.deepEqual(events.map(e => e.event), ['preview-error', 'script-error', 'unhandled-rejection', 'image-csp', 'api-error']);
  for (let i = 0; i < 110; i++) listeners.online();
  listeners.load({ target: img });
  const recent = JSON.parse(logs.report('web', '3')).events;
  assert.equal(recent.length, 100);
  assert.equal(recent.at(-1).event, 'preview-load');
});

test('copy logs fits footer settings with optional desktop controls', async t => {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      return next(spec.startsWith('/app/') ? new URL('./public/' + spec.slice(5), import.meta.url).href : spec, ctx);
    },
  });
  t.after(() => hook.deregister());
  const { buildModalOverlay } = await import('./public/modules/modals.js');
  for (const cols of [28, 51, 52, 80, 96]) {
    for (const native of [null, {}, { listMcpServers() {} }]) {
      const state = { cols, rows: 14, fontSize: 14, desktopVersion: '1.0.0', modal: { kind: 'footer-settings', tab: 'other' } };
      const ctx = {
        state, getNative: () => native, fontSizes: [12, 14, 16], copyClientLogs() {},
        activeFont: () => ({ label: 'mono' }), activeTheme: () => ({ label: 'dark' }),
      };
      const scroll = buildModalOverlay(ctx).items.find(i => i.id === 'fm-scroll');
      const button = scroll.items.find(i => i.id === 'fm-copy-logs');
      assert.equal(button.onActivate, ctx.copyClientLogs);
      assert.ok(button.y < scroll.contentRows && button.x + button.text.length <= scroll.width);
      assert.ok(!scroll.items.some(i => i !== button && i.y === button.y && i.x === button.x));
    }
  }
});
