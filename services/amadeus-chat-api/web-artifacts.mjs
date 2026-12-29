import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  MAX_PAGE_ASSETS_BYTES,
  decodePageAssetUrlPath,
  encodePageAssetUrlPath,
  isActiveHtmlLikeAsset,
  pageAssetsDelete,
  pageAssetsDeleteAll,
  pageAssetsGet,
  pageAssetsInspect,
  pageAssetsList,
  pageAssetsPut,
  pageAssetsUploadChunk,
  pageAssetsUploadFinish,
  pageAssetsUploadInit,
} from "./page-assets.mjs";
import { pageDbDelete, pageDbExecute, pageDbInspect } from "./page-db.mjs";
import {
  applySharedBatch,
  extractServerCode,
  extractSharedCode,
  loadSharedState,
  runPageRpc,
  validateServerCode,
  validateSharedCode,
} from "./page-rpc.mjs";
import { readJsonBody, sendJson } from "./routes/helpers.mjs";
import { createRateLimiter, getClientIp } from "./rate-limiter.mjs";
import { isValidOwner } from "./user-scope.mjs";

import { publicOrigin } from "./public-origin.mjs";
const DEFAULT_ORIGIN = publicOrigin();
const MAX_PAGES_PER_OWNER = 50;
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const MAX_APPROVED_USERS = 100;
const ASSET_SIG_TTL_SEC = 1800;
const DEFAULT_PAGE_API_RATE_LIMIT_PER_MIN = 180;
const PAGE_ID_RE = /^[a-z0-9]{8,32}$/;
const PAGE_SLUG_RE = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;
const USER_SLUG_RE = /^[a-z0-9_]{3,32}$/;

export const RESERVED_FIRST_SEGMENTS = new Set(
  [
    "app", "admin", "internal", "api", "auth", "health", "device", "enroll",
    "assets", "web-assets", "login", "logout", "console", "plugins", "dist",
    "downloads", "static", "help", "cdn-cgi", "snapshots", "_page-api",
    "_page-sdk", "_page-frame", "_page-assets", "favicon.ico", "robots.txt",
  ]
);

const VIEW_ACCESS_VALUES = new Set(["public", "amadeus", "approved", "owner"]);
const SQL_WRITE_VALUES = new Set(["rpc", "owner", "approved", "amadeus", "public"]);

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function makePageId() {
  return randomBytes(6).toString("hex");
}

export function normalizePageSlug(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!PAGE_SLUG_RE.test(s)) return "";
  return s;
}

export function normalizeOwnerSlug(raw, owner) {
  const s = String(raw || "").trim().replace(/^@+/, "").toLowerCase();
  if (USER_SLUG_RE.test(s) && !RESERVED_FIRST_SEGMENTS.has(s)) return s;
  const fallback = String(owner || "").trim().toLowerCase();
  return /^[a-z0-9_]{1,32}$/.test(fallback) && !RESERVED_FIRST_SEGMENTS.has(fallback)
    ? fallback
    : "";
}

function parseApprovedIds(rawJson) {
  try {
    const arr = JSON.parse(rawJson || "[]");
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const item of arr) {
      const id = String(item || "").trim();
      if (isValidOwner(id) && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function injectBridgeScript(html) {
  const tag = '<script src="/_page-sdk/bridge.js"></script>';
  const headMatch = /<head(?:\s[^>]*)?>/i.exec(html);
  if (headMatch) {
    const pos = headMatch.index + headMatch[0].length;
    return html.slice(0, pos) + tag + html.slice(pos);
  }
  const htmlMatch = /<html(?:\s[^>]*)?>/i.exec(html);
  if (htmlMatch) {
    const pos = htmlMatch.index + htmlMatch[0].length;
    return html.slice(0, pos) + tag + html.slice(pos);
  }
  const doctypeMatch = /<!doctype[^>]*>/i.exec(html);
  if (doctypeMatch) {
    const pos = doctypeMatch.index + doctypeMatch[0].length;
    return html.slice(0, pos) + tag + html.slice(pos);
  }
  return tag + html;
}

const BRIDGE_JS = String.raw`(() => {
  if (window.amadeus && window.amadeus.__isPageBridge) return;
  const CHANNEL = 'amadeus-page-v1';
  let seq = 0;
  const pending = new Map();
  const listeners = new Set();

  function rpc(action, payload) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('amadeus bridge timeout'));
      }, 30000);
      pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      window.parent.postMessage({ channel: CHANNEL, id, action, payload: payload || {} }, '*');
    });
  }

  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || msg.channel !== CHANNEL) return;
    if (msg.event === 'auth-change') {
      for (const fn of listeners) { try { fn(msg.payload); } catch {} }
      return;
    }
    if (!msg.id || !pending.has(msg.id)) return;
    const entry = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error || 'ошибка запроса'));
  });

  function mountWidget(targetOrOptions) {
    let target = null;
    let opts = {};
    if (targetOrOptions && typeof targetOrOptions.appendChild === 'function') {
      target = targetOrOptions;
    } else if (targetOrOptions && typeof targetOrOptions === 'object') {
      opts = targetOrOptions;
      if (opts.container && typeof opts.container.appendChild === 'function') target = opts.container;
    }
    const floating = !target;
    const pos = opts.position || 'top-right';
    const host = document.createElement('div');
    host.className = 'amadeus-auth-widget';
    const baseStyle = [
      'font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      'font-size: 12px',
      'line-height: 1.4',
      'color: #eee2ee',
      'background: rgba(19, 14, 32, 0.92)',
      'border: 1px solid #4d3a64',
      'border-radius: 6px',
      'padding: 6px 10px',
      'display: inline-flex',
      'align-items: center',
      'gap: 8px',
      'backdrop-filter: blur(6px)',
      'box-sizing: border-box',
    ];
    if (floating) {
      baseStyle.push('position: fixed', 'z-index: 2147483000');
      baseStyle.push(pos.includes('bottom') ? 'bottom: 12px' : 'top: 12px');
      baseStyle.push(pos.includes('left') ? 'left: 12px' : 'right: 12px');
    }
    host.style.cssText = baseStyle.join(';');

    const label = document.createElement('span');
    label.style.cssText = 'color: #c7b4d9;';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.style.cssText = [
      'font: inherit',
      'color: #ffb4d1',
      'background: transparent',
      'border: 1px solid #6e5882',
      'border-radius: 4px',
      'padding: 2px 8px',
      'cursor: pointer',
    ].join(';');
    host.append(label, btn);

    let current = null;
    function render(user) {
      current = user || null;
      if (current && current.loggedIn) {
        const name = current.username ? '@' + current.username : 'id:' + current.userId;
        const tag = current.isOwner ? ' · владелец' : current.isApproved ? ' · одобрен' : '';
        label.textContent = name + tag;
        btn.textContent = 'выйти';
      } else {
        label.textContent = 'Amadeus';
        btn.textContent = opts.loginLabel || 'войти';
      }
    }

    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        if (current && current.loggedIn) {
          const u = await api.auth.logout();
          render(u);
        } else {
          const u = await api.auth.login();
          if (u) render(u);
        }
      } finally {
        btn.disabled = false;
      }
    });

    const unsub = api.auth.onChange(render);
    render(null);
    api.auth.getUser().then(render).catch(() => {});

    const mount = () => {
      (target || document.body).appendChild(host);
    };
    if (target || document.body) mount();
    else document.addEventListener('DOMContentLoaded', mount, { once: true });

    return {
      element: host,
      destroy() {
        unsub();
        host.remove();
      },
    };
  }

  function makeActionRng(seedStr, actionId) {
    const input = String(seedStr || '') + ':' + String(actionId || '');
    let h = 2166136261 >>> 0;
    for (let i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    let a = h >>> 0;
    return function rand() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function transformShared(code) {
    let out = String(code || '');
    out = out.replace(/(^|[\n;])[ \t]*export[ \t]+async[ \t]+function[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)[ \t]*\(/g, '$1exports.$2 = async function $2(');
    out = out.replace(/(^|[\n;])[ \t]*export[ \t]+function[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)[ \t]*\(/g, '$1exports.$2 = function $2(');
    out = out.replace(/(^|[\n;])[ \t]*export[ \t]+(?:const|let|var)[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)[ \t]*=/g, '$1const $2 = exports.$2 =');
    return out;
  }

  function loadClientSharedModule() {
    const scripts = [...document.querySelectorAll('script[type="application/amadeus-shared"]')];
    const combined = scripts.map((s) => s.textContent || '').join('\n;\n').trim();
    const exportsObj = Object.create(null);
    const rpcError = (message, status = 400) => {
      const err = new Error(String(message || 'ошибка запроса'));
      err.status = status;
      err.isRpcError = true;
      return err;
    };
    if (combined) {
      const fn = new Function('exports', 'shared', 'rpc', 'rpcError', '"use strict";\n' + transformShared(combined));
      fn(exportsObj, exportsObj, exportsObj, rpcError);
    }
    return exportsObj;
  }

  function createSyncClient(options = {}) {
    const flushIntervalMs = Math.max(150, Number(options.flushIntervalMs ?? 1200));
    const maxBatchSize = Math.max(1, Math.min(32, Math.floor(Number(options.maxBatchSize ?? 20))));
    const pollIntervalMs = Math.max(0, Number(options.pollIntervalMs ?? 0));

    const mod = loadClientSharedModule();
    let confirmedState = mod.initialState !== undefined
      ? JSON.parse(JSON.stringify(typeof mod.initialState === 'function' ? mod.initialState() : mod.initialState))
      : {};
    let viewState = JSON.parse(JSON.stringify(confirmedState));
    let confirmedRev = 0;
    let syncSeed = '';
    let clockOffsetMs = 0;
    let lastLocalTs = 0;
    let currentUser = { loggedIn: false, userId: null, username: null, isOwner: false, isApproved: false };
    let pending = [];
    let flushing = false;
    let flushAgain = false;
    let flushTimer = null;
    let pollTimer = null;
    let lastError = '';
    let destroyed = false;

    const stateListeners = new Set();
    const rejectListeners = new Set();

    function getMeta() {
      return {
        rev: confirmedRev,
        pendingCount: pending.length,
        syncing: flushing,
        lastError,
        syncSeed,
        serverNow: Date.now() + clockOffsetMs,
      };
    }

    function emitState() {
      const meta = getMeta();
      const snap = JSON.parse(JSON.stringify(viewState));
      for (const cb of stateListeners) { try { cb(snap, meta); } catch {} }
    }

    function emitReject(ack) {
      lastError = ack?.error || 'действие отклонено сервером';
      for (const cb of rejectListeners) { try { cb(ack); } catch {} }
    }

    function applyLocalAction(baseState, item) {
      const fn = mod[item.fn];
      if (typeof fn !== 'function') throw new Error('shared-функция "' + item.fn + '" не найдена');
      const copy = JSON.parse(JSON.stringify(baseState));
      const ctx = Object.freeze({
        user: Object.freeze({ ...currentUser }),
        now: item.clientNow,
        rand: makeActionRng(syncSeed, item.id),
      });
      const next = fn(copy, JSON.parse(JSON.stringify(item.args ?? {})), ctx);
      if (next && typeof next.then === 'function') {
        throw new Error('для 0мс prediction shared-редьюсер должен быть синхронным (без async)');
      }
      if (next === undefined) throw new Error('shared-функция должна вернуть новый state');
      return JSON.parse(JSON.stringify(next));
    }

    function rebasePending() {
      let cur = JSON.parse(JSON.stringify(confirmedState));
      const kept = [];
      for (const item of pending) {
        try {
          cur = applyLocalAction(cur, item);
          kept.push(item);
        } catch (err) {
          emitReject({ id: item.id, fn: item.fn, ok: false, error: err?.message || 'отклонено при rebase' });
        }
      }
      pending = kept;
      viewState = cur;
    }

    function scheduleFlush(immediate = false) {
      if (destroyed) return;
      if (immediate) {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        void flush();
        return;
      }
      if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = null;
          void flush();
        }, flushIntervalMs);
      }
    }

    async function flush() {
      if (destroyed || !pending.length) return getMeta();
      if (flushing) { flushAgain = true; return getMeta(); }
      flushing = true;
      lastError = '';
      emitState();
      const batch = pending.slice(0, maxBatchSize);
      try {
        const res = await rpc('sync.push', { baseRev: confirmedRev, actions: batch });
        confirmedState = res.state ?? confirmedState;
        confirmedRev = Number(res.rev ?? confirmedRev);
        if (res.syncSeed) syncSeed = res.syncSeed;
        if (res.serverNow) clockOffsetMs = Number(res.serverNow) - Date.now();
        const ackMap = new Map((res.acks || []).map((a) => [a.id, a]));
        pending = pending.filter((item) => !ackMap.has(item.id));
        for (const ack of res.acks || []) {
          if (ack && !ack.ok) emitReject(ack);
        }
        rebasePending();
      } catch (err) {
        lastError = err?.message || 'ошибка синхронизации';
      } finally {
        flushing = false;
        emitState();
        if (!destroyed && (flushAgain || pending.length)) {
          flushAgain = false;
          scheduleFlush(false);
        }
      }
      return getMeta();
    }

    async function pull() {
      const res = await rpc('sync.get');
      confirmedState = res.state ?? confirmedState;
      confirmedRev = Number(res.rev ?? confirmedRev);
      if (res.syncSeed) syncSeed = res.syncSeed;
      if (res.serverNow) clockOffsetMs = Number(res.serverNow) - Date.now();
      rebasePending();
      emitState();
      return JSON.parse(JSON.stringify(viewState));
    }

    const unsubAuth = api.auth.onChange((u) => {
      if (u) currentUser = u;
    });

    async function init() {
      try {
        const u = await api.auth.getUser();
        if (u) currentUser = u;
      } catch {}
      const state = await pull();
      if (pollIntervalMs >= 1000 && !pollTimer && !destroyed) {
        pollTimer = setInterval(() => {
          if (!flushing && !pending.length) void pull().catch(() => {});
        }, pollIntervalMs);
      }
      return state;
    }

    function makeId() {
      if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      return 'act_' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
    }

    function dispatch(fn, args = {}) {
      const nowEst = Date.now() + clockOffsetMs;
      const clientNow = Math.max(lastLocalTs, Math.floor(nowEst));
      lastLocalTs = clientNow;
      const item = { id: makeId(), fn: String(fn || ''), args: args ?? {}, clientNow };
      const next = applyLocalAction(viewState, item);
      viewState = next;
      pending.push(item);
      lastError = '';
      emitState();
      scheduleFlush(pending.length >= maxBatchSize);
      return { id: item.id, state: JSON.parse(JSON.stringify(viewState)) };
    }

    return {
      init,
      pull,
      flush,
      dispatch,
      getState: () => JSON.parse(JSON.stringify(viewState)),
      getMeta,
      onState(cb) {
        if (typeof cb !== 'function') return () => {};
        stateListeners.add(cb);
        return () => stateListeners.delete(cb);
      },
      onReject(cb) {
        if (typeof cb !== 'function') return () => {};
        rejectListeners.add(cb);
        return () => rejectListeners.delete(cb);
      },
      destroy() {
        destroyed = true;
        unsubAuth();
        if (flushTimer) clearTimeout(flushTimer);
        if (pollTimer) clearInterval(pollTimer);
      },
    };
  }

  const api = {
    __isPageBridge: true,
    auth: {
      getUser: () => rpc('auth.me'),
      me: () => rpc('auth.me'),
      login: () => rpc('auth.login'),
      logout: () => rpc('auth.logout'),
      onChange(fn) {
        if (typeof fn !== 'function') return () => {};
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      mountWidget,
    },
    db: {
      query: (sql, params = []) => rpc('db.query', { sql, params }),
      exec: (sql, params = []) => rpc('db.query', { sql, params }),
      batch: (statements) => rpc('db.batch', { statements }),
      usage: () => rpc('db.usage'),
    },
    rpc: (fn, args = {}) => rpc('rpc.call', { fn, args }),
    call: (fn, args = {}) => rpc('rpc.call', { fn, args }),
    sync: {
      create: createSyncClient,
      get: () => rpc('sync.get'),
      push: (actions, baseRev = 0) => rpc('sync.push', { baseRev, actions }),
    },
    assets: {
      list: () => rpc('assets.list'),
      url: (assetPath) => rpc('assets.url', { path: assetPath }),
      async fetch(assetPath, init) {
        const u = await rpc('assets.url', { path: assetPath });
        return fetch(u, init);
      },
    },
  };

  window.amadeus = api;
  window.amadeusPage = api;
})();
`;

const SHELL_JS = `(() => {
  const CHANNEL = 'amadeus-page-v1';
  const pageId = document.querySelector('meta[name="amadeus-page-id"]')?.content || '';
  const pagePath = document.querySelector('meta[name="amadeus-page-path"]')?.content || location.pathname;
  const frame = document.getElementById('amadeus-page-frame');
  const modal = document.getElementById('amadeus-auth-modal');
  const statusEl = document.getElementById('am-status');
  const ssoBtn = document.getElementById('am-sso');
  const closeBtn = document.getElementById('am-close');

  const tabTotp = document.getElementById('am-tab-totp');
  const tabTg = document.getElementById('am-tab-tg');
  const tabEmail = document.getElementById('am-tab-email');
  const paneTotp = document.getElementById('am-pane-totp');
  const paneTg = document.getElementById('am-pane-tg');
  const paneEmail = document.getElementById('am-pane-email');

  const totpHandle = document.getElementById('am-totp-handle');
  const totpCode = document.getElementById('am-totp-code');
  const totpSubmit = document.getElementById('am-totp-submit');
  const totpRecToggle = document.getElementById('am-totp-rec');

  const tgHint = document.getElementById('am-tg-hint');
  const tgTarget = document.getElementById('am-tg-target');
  const tgSend = document.getElementById('am-tg-send');
  const tgCodeWrap = document.getElementById('am-tg-code-wrap');
  const tgCode = document.getElementById('am-tg-code');
  const tgVerify = document.getElementById('am-tg-verify');

  const emailTarget = document.getElementById('am-email-target');
  const emailSend = document.getElementById('am-email-send');
  const emailCodeWrap = document.getElementById('am-email-code-wrap');
  const emailCode = document.getElementById('am-email-code');
  const emailVerify = document.getElementById('am-email-verify');

  let loginResolver = null;
  let activeMethod = 'totp';
  let useRecovery = false;
  let emailChallengeId = '';
  let botUsername = '';
  let configLoaded = false;

  async function apiJson(url, opts = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: opts.body ? { 'Content-Type': 'application/json' } : {},
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data.error || ('http ' + res.status)).toLowerCase());
    return data;
  }

  function setStatus(text, isErr) {
    if (!statusEl) return;
    statusEl.textContent = text ? String(text).toLowerCase() : '';
    statusEl.style.color = isErr ? '#ff6b98' : '#9b83ad';
  }

  function setMethod(method) {
    activeMethod = method;
    setStatus('');
    if (tabTotp) tabTotp.classList.toggle('is-active', method === 'totp');
    if (tabTg) tabTg.classList.toggle('is-active', method === 'tg');
    if (tabEmail) tabEmail.classList.toggle('is-active', method === 'email');
    if (paneTotp) paneTotp.hidden = method !== 'totp';
    if (paneTg) paneTg.hidden = method !== 'tg';
    if (paneEmail) paneEmail.hidden = method !== 'email';
    if (method === 'totp' && totpHandle) totpHandle.focus();
    if (method === 'tg' && tgTarget) tgTarget.focus();
    if (method === 'email' && emailTarget) emailTarget.focus();
  }

  async function ensureAuthConfig() {
    if (configLoaded) return;
    configLoaded = true;
    try {
      const cfg = await apiJson('/_page-api/auth/config');
      const methods = cfg?.methods || {};
      const totpOn = methods.totp?.enabled !== false;
      const tgOn = Boolean(methods.telegram?.enabled);
      const emailOn = Boolean(methods.email?.enabled);
      botUsername = String(methods.telegram?.botUsername || '').trim().replace(/^@+/, '').toLowerCase();
      if (tabTotp) tabTotp.hidden = !totpOn;
      if (tabTg) tabTg.hidden = !tgOn;
      if (tabEmail) tabEmail.hidden = !emailOn;
      if (tgHint) {
        tgHint.textContent = botUsername ? ('код от бота @' + botUsername) : 'код из telegram';
      }
      if (!totpOn && tgOn) setMethod('tg');
      else if (!totpOn && emailOn) setMethod('email');
    } catch {}
  }

  function openLoginModal() {
    return new Promise((resolve) => {
      if (loginResolver) loginResolver(null);
      loginResolver = resolve;
      setStatus('');
      if (tgCodeWrap) tgCodeWrap.hidden = true;
      if (tgCode) tgCode.value = '';
      if (emailCodeWrap) emailCodeWrap.hidden = true;
      if (emailCode) emailCode.value = '';
      if (totpCode) totpCode.value = '';
      if (modal) modal.hidden = false;
      void ensureAuthConfig();
      setMethod(activeMethod);
    });
  }

  function finishLogin(user) {
    if (modal) modal.hidden = true;
    const r = loginResolver;
    loginResolver = null;
    if (user && frame && frame.contentWindow) {
      frame.contentWindow.postMessage({ channel: CHANNEL, event: 'auth-change', payload: user }, '*');
    }
    if (r) r(user);
  }

  async function completePageLogin() {
    const user = await apiJson('/_page-api/' + encodeURIComponent(pageId) + '/me');
    finishLogin(user);
  }

  if (tabTotp) tabTotp.addEventListener('click', () => setMethod('totp'));
  if (tabTg) tabTg.addEventListener('click', () => setMethod('tg'));
  if (tabEmail) tabEmail.addEventListener('click', () => setMethod('email'));

  if (closeBtn) closeBtn.addEventListener('click', () => finishLogin(null));
  if (ssoBtn) {
    ssoBtn.addEventListener('click', () => {
      location.href = '/app/page-sso?next=' + encodeURIComponent(pagePath);
    });
  }

  if (totpRecToggle) {
    totpRecToggle.addEventListener('click', () => {
      useRecovery = !useRecovery;
      if (totpCode) {
        totpCode.value = '';
        totpCode.placeholder = useRecovery ? 'XXXX-XXXX-XXXX' : 'код 2fa';
        totpCode.focus();
      }
      totpRecToggle.textContent = useRecovery ? 'ввести код 2fa' : 'резервный код';
      setStatus('');
    });
  }

  async function submitTotp() {
    const handle = (totpHandle?.value || '').trim();
    const code = (totpCode?.value || '').trim();
    if (!handle) { setStatus('введите ник', true); totpHandle?.focus(); return; }
    if (!code) { setStatus(useRecovery ? 'введите резервный код' : 'введите код 2fa', true); totpCode?.focus(); return; }
    if (totpSubmit) totpSubmit.disabled = true;
    setStatus('проверка…');
    try {
      const endpoint = useRecovery ? '/_page-api/auth/login-recovery' : '/_page-api/auth/login-totp';
      await apiJson(endpoint, {
        method: 'POST',
        body: JSON.stringify({ handle, code, scope: 'page' }),
      });
      await completePageLogin();
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      if (totpSubmit) totpSubmit.disabled = false;
    }
  }
  if (totpSubmit) totpSubmit.addEventListener('click', submitTotp);
  if (totpHandle) totpHandle.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); totpCode?.focus(); } });
  if (totpCode) totpCode.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void submitTotp(); } });

  async function requestTg() {
    const target = (tgTarget?.value || '').trim();
    if (!target) { setStatus('введите ник или @username', true); tgTarget?.focus(); return; }
    if (tgSend) tgSend.disabled = true;
    setStatus('отправка кода в telegram…');
    try {
      const res = await apiJson('/_page-api/auth/request-code', {
        method: 'POST',
        body: JSON.stringify({ target }),
      });
      const fallbackMsg = botUsername ? ('код отправлен в telegram (@' + botUsername + ')') : 'код отправлен в telegram';
      setStatus(res.message || fallbackMsg);
      if (tgCodeWrap) tgCodeWrap.hidden = false;
      if (tgCode) tgCode.focus();
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      if (tgSend) tgSend.disabled = false;
    }
  }

  async function verifyTg() {
    const target = (tgTarget?.value || '').trim();
    const code = (tgCode?.value || '').trim();
    if (!code) { setStatus('введите код из telegram', true); tgCode?.focus(); return; }
    if (tgVerify) tgVerify.disabled = true;
    setStatus('проверка кода…');
    try {
      await apiJson('/_page-api/auth/verify-code', {
        method: 'POST',
        body: JSON.stringify({ target, code }),
      });
      await completePageLogin();
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      if (tgVerify) tgVerify.disabled = false;
    }
  }
  if (tgSend) tgSend.addEventListener('click', requestTg);
  if (tgVerify) tgVerify.addEventListener('click', verifyTg);
  if (tgTarget) tgTarget.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void requestTg(); } });
  if (tgCode) tgCode.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void verifyTg(); } });

  async function requestEmail() {
    const target = (emailTarget?.value || '').trim();
    if (!target) { setStatus('введите почту или ник', true); emailTarget?.focus(); return; }
    if (emailSend) emailSend.disabled = true;
    setStatus('отправка письма…');
    try {
      const res = await apiJson('/_page-api/auth/email/request-code', {
        method: 'POST',
        body: JSON.stringify({ target, scope: 'page' }),
      });
      emailChallengeId = res.challengeId || '';
      setStatus(res.message || ('код отправлен на ' + (res.maskedEmail || 'почту')));
      if (emailCodeWrap) emailCodeWrap.hidden = false;
      if (emailCode) emailCode.focus();
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      if (emailSend) emailSend.disabled = false;
    }
  }

  async function verifyEmail() {
    const code = (emailCode?.value || '').trim();
    if (!code) { setStatus('введите код из письма', true); emailCode?.focus(); return; }
    if (emailVerify) emailVerify.disabled = true;
    setStatus('проверка кода…');
    try {
      await apiJson('/_page-api/auth/email/verify-code', {
        method: 'POST',
        body: JSON.stringify({ challengeId: emailChallengeId, code, scope: 'page' }),
      });
      await completePageLogin();
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      if (emailVerify) emailVerify.disabled = false;
    }
  }
  if (emailSend) emailSend.addEventListener('click', requestEmail);
  if (emailVerify) emailVerify.addEventListener('click', verifyEmail);
  if (emailTarget) emailTarget.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void requestEmail(); } });
  if (emailCode) emailCode.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void verifyEmail(); } });

  window.addEventListener('message', async (ev) => {
    if (!frame || ev.source !== frame.contentWindow) return;
    const msg = ev.data;
    if (!msg || msg.channel !== CHANNEL || !msg.id) return;
    const reply = (ok, payload) => {
      if (!frame.contentWindow) return;
      frame.contentWindow.postMessage(
        ok ? { channel: CHANNEL, id: msg.id, ok: true, result: payload }
           : { channel: CHANNEL, id: msg.id, ok: false, error: payload },
        '*'
      );
    };
    try {
      const p = msg.payload || {};
      const base = '/_page-api/' + encodeURIComponent(pageId);
      if (msg.action === 'auth.me') {
        reply(true, await apiJson(base + '/me'));
      } else if (msg.action === 'auth.login') {
        reply(true, await openLoginModal());
      } else if (msg.action === 'auth.logout') {
        await apiJson('/_page-api/auth/logout', { method: 'POST', body: '{}' });
        const user = await apiJson(base + '/me');
        frame.contentWindow.postMessage({ channel: CHANNEL, event: 'auth-change', payload: user }, '*');
        reply(true, user);
      } else if (msg.action === 'db.query') {
        reply(true, await apiJson(base + '/sql', {
          method: 'POST',
          body: JSON.stringify({ sql: p.sql, params: p.params || [] }),
        }));
      } else if (msg.action === 'db.batch') {
        reply(true, await apiJson(base + '/batch', {
          method: 'POST',
          body: JSON.stringify({ statements: p.statements || [] }),
        }));
      } else if (msg.action === 'db.usage') {
        reply(true, await apiJson(base + '/usage'));
      } else if (msg.action === 'rpc.call') {
        const res = await apiJson(base + '/rpc', {
          method: 'POST',
          body: JSON.stringify({ fn: p.fn, args: p.args ?? {} }),
        });
        reply(true, res.result);
      } else if (msg.action === 'sync.get') {
        reply(true, await apiJson(base + '/sync'));
      } else if (msg.action === 'sync.push') {
        reply(true, await apiJson(base + '/sync', {
          method: 'POST',
          body: JSON.stringify({ baseRev: p.baseRev ?? 0, actions: p.actions || [] }),
        }));
      } else if (msg.action === 'assets.list') {
        const res = await apiJson(base + '/assets');
        const list = Array.isArray(res.assets) ? res.assets : [];
        reply(true, list.map((a) => ({
          ...a,
          url: a.url && a.url.startsWith('/') ? location.origin + a.url : a.url,
        })));
      } else if (msg.action === 'assets.url') {
        const res = await apiJson(base + '/assets', {
          method: 'POST',
          body: JSON.stringify({ path: p.path }),
        });
        const u = res.url && res.url.startsWith('/') ? location.origin + res.url : res.url;
        reply(true, u);
      } else {
        reply(false, 'неизвестное действие');
      }
    } catch (err) {
      reply(false, err?.message || 'ошибка запроса');
    }
  });
})();
`;

function renderShellHtml({ pageId, title, pagePath }) {
  const safeTitle = escapeHtml(title || pagePath);
  const safeId = escapeHtml(pageId);
  const safePath = escapeHtml(pagePath);
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="amadeus-page-id" content="${safeId}">
<meta name="amadeus-page-path" content="${safePath}">
<title>${safeTitle} · Amadeus</title>
<style>
  html,body{margin:0;padding:0;height:100%;background:#130e20;overflow:hidden}
  #amadeus-page-frame{display:block;border:0;width:100%;height:100dvh;background:#fff}
  #amadeus-auth-modal{position:fixed;inset:0;z-index:9999;background:rgba(12,8,22,.78);display:flex;align-items:center;justify-content:center;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#eee2ee}
  #amadeus-auth-modal[hidden],.am-pane[hidden],.am-row[hidden],.am-btn[hidden]{display:none}
  .am-card{width:min(390px,92vw);background:#1b132e;border:1px solid #594473;border-radius:8px;padding:18px;box-sizing:border-box}
  .am-title{font-size:14px;font-weight:700;margin:0 0 6px}
  .am-sub{font-size:12px;color:#9b83ad;margin:0 0 14px}
  .am-tabs{display:flex;gap:6px;margin:8px 0 10px;flex-wrap:wrap}
  .am-tab{flex:1;min-width:64px;text-align:center;padding:6px 10px}
  .am-tab.is-active{border-color:#8ee0a8;color:#8ee0a8}
  .am-hint{font-size:11px;color:#9b83ad;margin:4px 0}
  .am-row{display:flex;gap:8px;margin:8px 0}
  .am-input{flex:1;min-width:0;font:inherit;font-size:13px;padding:8px 10px;border-radius:5px;border:1px solid #594473;background:#130e20;color:#eee2ee}
  .am-btn{font:inherit;font-size:12px;padding:8px 12px;border-radius:5px;border:1px solid #6e5882;background:#261b40;color:#eee2ee;cursor:pointer}
  .am-btn:hover{border-color:#8ee0a8;color:#8ee0a8}
  .am-btn-primary{width:100%;border-color:#8ee0a8;color:#8ee0a8}
  .am-link{background:none;border:0;padding:2px 0;color:#9b83ad;font:inherit;font-size:11px;cursor:pointer;text-decoration:underline}
  .am-link:hover{color:#8ee0a8}
  .am-sep{text-align:center;font-size:11px;color:#6e5882;margin:10px 0}
  .am-status{font-size:12px;min-height:18px;margin-top:8px;color:#9b83ad}
  .am-foot{display:flex;justify-content:flex-end;margin-top:10px}
</style>
</head>
<body>
<iframe id="amadeus-page-frame" title="${safeTitle}" sandbox="allow-scripts allow-downloads allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-pointer-lock" referrerpolicy="no-referrer" src="/_page-frame/${safeId}"></iframe>
<div id="amadeus-auth-modal" hidden>
  <div class="am-card">
    <p class="am-title">вход в Amadeus</p>
    <p class="am-sub">${safePath}</p>
    <button id="am-sso" type="button" class="am-btn am-btn-primary">войти через открытый Amadeus</button>
    <div class="am-sep">или другой способ входа</div>
    <div class="am-tabs">
      <button id="am-tab-totp" type="button" class="am-btn am-tab is-active">2fa</button>
      <button id="am-tab-tg" type="button" class="am-btn am-tab" hidden>тг</button>
      <button id="am-tab-email" type="button" class="am-btn am-tab" hidden>почта</button>
    </div>
    <div id="am-pane-totp" class="am-pane">
      <div class="am-row">
        <input id="am-totp-handle" class="am-input" placeholder="ник" autocomplete="username">
      </div>
      <div class="am-row">
        <input id="am-totp-code" class="am-input" placeholder="код 2fa" autocomplete="one-time-code">
        <button id="am-totp-submit" type="button" class="am-btn">войти</button>
      </div>
      <button id="am-totp-rec" type="button" class="am-link">резервный код</button>
    </div>
    <div id="am-pane-tg" class="am-pane" hidden>
      <div id="am-tg-hint" class="am-hint">код из telegram</div>
      <div class="am-row">
        <input id="am-tg-target" class="am-input" placeholder="ник или @username" autocomplete="username">
        <button id="am-tg-send" type="button" class="am-btn">код</button>
      </div>
      <div id="am-tg-code-wrap" class="am-row" hidden>
        <input id="am-tg-code" class="am-input" placeholder="XXXX-XXXX" autocomplete="one-time-code">
        <button id="am-tg-verify" type="button" class="am-btn">войти</button>
      </div>
    </div>
    <div id="am-pane-email" class="am-pane" hidden>
      <div class="am-row">
        <input id="am-email-target" class="am-input" placeholder="почта или ник" autocomplete="username">
        <button id="am-email-send" type="button" class="am-btn">код</button>
      </div>
      <div id="am-email-code-wrap" class="am-row" hidden>
        <input id="am-email-code" class="am-input" placeholder="XXXX-XXXX" autocomplete="one-time-code">
        <button id="am-email-verify" type="button" class="am-btn">войти</button>
      </div>
    </div>
    <div id="am-status" class="am-status"></div>
    <div class="am-foot"><button id="am-close" type="button" class="am-btn">закрыть</button></div>
  </div>
</div>
<script src="/_page-sdk/shell.js"></script>
</body>
</html>`;
}

function renderGateHtml({ pagePath, viewAccess, viewer }) {
  const safePath = escapeHtml(pagePath);
  const neutralTitle = escapeHtml(
    String(pagePath || "").trim().replace(/^\/+/, "@").toLowerCase() || "amadeus pages"
  );
  const viewerLabel = viewer?.loggedIn
    ? escapeHtml(viewer.username ? "@" + String(viewer.username).toLowerCase() : `id:${viewer.userId}`)
    : "";
  const accessText =
    viewAccess === "owner"
      ? "страница доступна только владельцу"
      : viewAccess === "approved"
        ? "страница доступна одобренным пользователям Amadeus"
        : "страница доступна пользователям Amadeus";
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${neutralTitle} · вход · Amadeus</title>
<style>
  html,body{margin:0;height:100%;background:#130e20;color:#eee2ee;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;display:flex;align-items:center;justify-content:center}
  .card{width:min(400px,92vw);background:#1b132e;border:1px solid #594473;border-radius:8px;padding:20px;box-sizing:border-box}
  h1{font-size:15px;margin:0 0 6px}
  p{font-size:12px;color:#9b83ad;margin:0 0 12px;line-height:1.5}
  .tabs{display:flex;gap:6px;margin:8px 0 10px;flex-wrap:wrap}
  .tab{flex:1;min-width:64px;text-align:center;padding:6px 10px}
  .tab.is-active{border-color:#8ee0a8;color:#8ee0a8}
  .pane[hidden],.row[hidden],button[hidden]{display:none}
  .hint{font-size:11px;color:#9b83ad;margin:4px 0}
  .row{display:flex;gap:8px;margin:8px 0}
  input{flex:1;min-width:0;font:inherit;font-size:13px;padding:8px 10px;border-radius:5px;border:1px solid #594473;background:#130e20;color:#eee2ee}
  button{font:inherit;font-size:12px;padding:8px 12px;border-radius:5px;border:1px solid #6e5882;background:#261b40;color:#eee2ee;cursor:pointer}
  button:hover{border-color:#8ee0a8;color:#8ee0a8}
  .primary{width:100%;border-color:#8ee0a8;color:#8ee0a8}
  .link-btn{background:none;border:0;padding:2px 0;color:#9b83ad;font:inherit;font-size:11px;cursor:pointer;text-decoration:underline}
  .link-btn:hover{color:#8ee0a8}
  .sep{text-align:center;font-size:11px;color:#6e5882;margin:10px 0}
  .status{font-size:12px;min-height:18px;margin-top:8px;color:#9b83ad}
  .warn{color:#ffb4d1}
</style>
</head>
<body>
<div class="card">
  <h1>${safePath}</h1>
  <p>${escapeHtml(accessText)}</p>
  ${
    viewer?.loggedIn
      ? `<p class="warn">вы вошли как ${viewerLabel}, но у этого аккаунта нет доступа.</p>
         <button id="gate-logout" type="button" class="primary">выйти и войти под другим аккаунтом</button>`
      : `<button id="gate-sso" type="button" class="primary">войти через Amadeus</button>
         <div class="sep">или другой способ входа</div>
         <div class="tabs">
           <button id="gate-tab-totp" type="button" class="tab is-active">2fa</button>
           <button id="gate-tab-tg" type="button" class="tab" hidden>тг</button>
           <button id="gate-tab-email" type="button" class="tab" hidden>почта</button>
         </div>
         <div id="gate-pane-totp" class="pane">
           <div class="row">
             <input id="gate-totp-handle" placeholder="ник" autocomplete="username">
           </div>
           <div class="row">
             <input id="gate-totp-code" placeholder="код 2fa" autocomplete="one-time-code">
             <button id="gate-totp-submit" type="button">войти</button>
           </div>
           <button id="gate-totp-rec" type="button" class="link-btn">резервный код</button>
         </div>
         <div id="gate-pane-tg" class="pane" hidden>
           <div id="gate-tg-hint" class="hint">код из telegram</div>
           <div class="row">
             <input id="gate-tg-target" placeholder="ник или @username" autocomplete="username">
             <button id="gate-tg-send" type="button">код</button>
           </div>
           <div id="gate-tg-code-wrap" class="row" hidden>
             <input id="gate-tg-code" placeholder="XXXX-XXXX" autocomplete="one-time-code">
             <button id="gate-tg-verify" type="button">войти</button>
           </div>
         </div>
         <div id="gate-pane-email" class="pane" hidden>
           <div class="row">
             <input id="gate-email-target" placeholder="почта или ник" autocomplete="username">
             <button id="gate-email-send" type="button">код</button>
           </div>
           <div id="gate-email-code-wrap" class="row" hidden>
             <input id="gate-email-code" placeholder="XXXX-XXXX" autocomplete="one-time-code">
             <button id="gate-email-verify" type="button">войти</button>
           </div>
         </div>`
  }
  <div id="gate-status" class="status"></div>
</div>
<script>
(() => {
  const nextPath = ${JSON.stringify(pagePath)};
  const st = document.getElementById('gate-status');
  const show = (t, err) => {
    if (!st) return;
    st.textContent = t ? String(t).toLowerCase() : '';
    st.style.color = err ? '#ff6b98' : '#9b83ad';
  };
  async function reqJson(method, url, body) {
    const opts = { method, credentials: 'same-origin' };
    if (body !== undefined) {
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = JSON.stringify(body || {});
    }
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data.error || ('http ' + res.status)).toLowerCase());
    return data;
  }
  const post = (url, body) => reqJson('POST', url, body || {});

  const logoutBtn = document.getElementById('gate-logout');
  if (logoutBtn) {
    logoutBtn.onclick = async () => {
      await post('/_page-api/auth/logout');
      location.reload();
    };
  }
  const ssoBtn = document.getElementById('gate-sso');
  if (ssoBtn) {
    ssoBtn.onclick = () => { location.href = '/app/page-sso?next=' + encodeURIComponent(nextPath); };
  }

  const tabTotp = document.getElementById('gate-tab-totp');
  const tabTg = document.getElementById('gate-tab-tg');
  const tabEmail = document.getElementById('gate-tab-email');
  const paneTotp = document.getElementById('gate-pane-totp');
  const paneTg = document.getElementById('gate-pane-tg');
  const paneEmail = document.getElementById('gate-pane-email');
  if (!tabTotp) return;

  let useRecovery = false;
  let emailChallengeId = '';
  let botUsername = '';

  function setMethod(m) {
    show('');
    tabTotp.classList.toggle('is-active', m === 'totp');
    tabTg.classList.toggle('is-active', m === 'tg');
    tabEmail.classList.toggle('is-active', m === 'email');
    paneTotp.hidden = m !== 'totp';
    paneTg.hidden = m !== 'tg';
    paneEmail.hidden = m !== 'email';
  }
  tabTotp.onclick = () => setMethod('totp');
  tabTg.onclick = () => setMethod('tg');
  tabEmail.onclick = () => setMethod('email');

  reqJson('GET', '/_page-api/auth/config').then((cfg) => {
    const methods = cfg?.methods || {};
    const totpOn = methods.totp?.enabled !== false;
    const tgOn = Boolean(methods.telegram?.enabled);
    const emailOn = Boolean(methods.email?.enabled);
    botUsername = String(methods.telegram?.botUsername || '').trim().replace(/^@+/, '').toLowerCase();
    tabTotp.hidden = !totpOn;
    tabTg.hidden = !tgOn;
    tabEmail.hidden = !emailOn;
    const tgHint = document.getElementById('gate-tg-hint');
    if (tgHint) tgHint.textContent = botUsername ? ('код от бота @' + botUsername) : 'код из telegram';
    if (!totpOn && tgOn) setMethod('tg');
    else if (!totpOn && emailOn) setMethod('email');
  }).catch(() => {});

  const totpHandle = document.getElementById('gate-totp-handle');
  const totpCode = document.getElementById('gate-totp-code');
  const totpSubmit = document.getElementById('gate-totp-submit');
  const totpRec = document.getElementById('gate-totp-rec');

  totpRec.onclick = () => {
    useRecovery = !useRecovery;
    totpCode.value = '';
    totpCode.placeholder = useRecovery ? 'XXXX-XXXX-XXXX' : 'код 2fa';
    totpRec.textContent = useRecovery ? 'ввести код 2fa' : 'резервный код';
    show('');
    totpCode.focus();
  };

  const submitTotp = async () => {
    const handle = totpHandle.value.trim();
    const code = totpCode.value.trim();
    if (!handle) return show('введите ник', true);
    if (!code) return show(useRecovery ? 'введите резервный код' : 'введите код 2fa', true);
    totpSubmit.disabled = true;
    show('проверка…');
    try {
      const ep = useRecovery ? '/_page-api/auth/login-recovery' : '/_page-api/auth/login-totp';
      await post(ep, { handle, code, scope: 'page' });
      location.reload();
    } catch (e) {
      show(e.message, true);
      totpSubmit.disabled = false;
    }
  };
  totpSubmit.onclick = submitTotp;
  totpHandle.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); totpCode.focus(); } };
  totpCode.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); void submitTotp(); } };

  const tgTarget = document.getElementById('gate-tg-target');
  const tgSend = document.getElementById('gate-tg-send');
  const tgCodeWrap = document.getElementById('gate-tg-code-wrap');
  const tgCode = document.getElementById('gate-tg-code');
  const tgVerify = document.getElementById('gate-tg-verify');

  const sendTg = async () => {
    const target = tgTarget.value.trim();
    if (!target) return show('введите ник или @username', true);
    tgSend.disabled = true;
    show('отправка кода…');
    try {
      const r = await post('/_page-api/auth/request-code', { target });
      const fb = botUsername ? ('код отправлен в telegram (@' + botUsername + ')') : 'код отправлен в telegram';
      show(r.message || fb);
      tgCodeWrap.hidden = false;
      tgCode.focus();
    } catch (e) { show(e.message, true); }
    finally { tgSend.disabled = false; }
  };
  const verifyTg = async () => {
    const target = tgTarget.value.trim();
    const code = tgCode.value.trim();
    if (!code) return show('введите код из telegram', true);
    tgVerify.disabled = true;
    show('проверка кода…');
    try {
      await post('/_page-api/auth/verify-code', { target, code });
      location.reload();
    } catch (e) { show(e.message, true); tgVerify.disabled = false; }
  };
  tgSend.onclick = sendTg;
  tgVerify.onclick = verifyTg;
  tgTarget.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); void sendTg(); } };
  tgCode.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); void verifyTg(); } };

  const emailTarget = document.getElementById('gate-email-target');
  const emailSend = document.getElementById('gate-email-send');
  const emailCodeWrap = document.getElementById('gate-email-code-wrap');
  const emailCode = document.getElementById('gate-email-code');
  const emailVerify = document.getElementById('gate-email-verify');

  const sendEmail = async () => {
    const target = emailTarget.value.trim();
    if (!target) return show('введите почту или ник', true);
    emailSend.disabled = true;
    show('отправка письма…');
    try {
      const r = await post('/_page-api/auth/email/request-code', { target, scope: 'page' });
      emailChallengeId = r.challengeId || '';
      show(r.message || ('код отправлен на ' + (r.maskedEmail || 'почту')));
      emailCodeWrap.hidden = false;
      emailCode.focus();
    } catch (e) { show(e.message, true); }
    finally { emailSend.disabled = false; }
  };
  const verifyEmail = async () => {
    const code = emailCode.value.trim();
    if (!code) return show('введите код из письма', true);
    emailVerify.disabled = true;
    show('проверка кода…');
    try {
      await post('/_page-api/auth/email/verify-code', { challengeId: emailChallengeId, code, scope: 'page' });
      location.reload();
    } catch (e) { show(e.message, true); emailVerify.disabled = false; }
  };
  emailSend.onclick = sendEmail;
  emailVerify.onclick = verifyEmail;
  emailTarget.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); void sendEmail(); } };
  emailCode.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); void verifyEmail(); } };
})();
</script>
</body>
</html>`;
}

export function createWebArtifacts(
  db,
  {
    pagesDbRoot = null,
    pagesAssetsRoot = null,
    assetSignSecret = null,
    maxPageAssetsBytes = MAX_PAGE_ASSETS_BYTES,
    pageApiRateLimitPerMin = DEFAULT_PAGE_API_RATE_LIMIT_PER_MIN,
    origin = DEFAULT_ORIGIN,
    resolveOwnerUsername = async (owner) => String(owner || ""),
    lookupUsernameOwner = () => null,
    resolveTargetIdentity = null,
    eventBus = null,
    clock = Date.now,
  } = {}
) {
  const signKey = assetSignSecret ? Buffer.from(assetSignSecret) : randomBytes(32);
  const pageApiLimiter = createRateLimiter({ maxEntries: 10_000, clock });

  function signAssetToken(pageId, assetPath, expSec) {
    return createHmac("sha256", signKey)
      .update(`${pageId}\n${assetPath}\n${expSec}`)
      .digest("base64url")
      .slice(0, 32);
  }

  function verifyAssetToken(pageId, assetPath, expRaw, sigRaw) {
    const expSec = Number(expRaw);
    const sig = String(sigRaw || "");
    if (!Number.isFinite(expSec) || expSec < Math.floor(clock() / 1000) || !sig || sig.length !== 32) {
      return false;
    }
    const expected = signAssetToken(pageId, assetPath, Math.floor(expSec));
    try {
      return timingSafeEqual(Buffer.from(sig, "utf8"), Buffer.from(expected, "utf8"));
    } catch {
      return false;
    }
  }

  function buildAssetPathUrl(row, asset, { signed = false } = {}) {
    const encoded = encodePageAssetUrlPath(asset.path);
    const params = new URLSearchParams();
    if (asset.sha256) params.set("v", String(asset.sha256).slice(0, 16));
    if (signed && (row.view_access || "public") !== "public") {
      const exp = Math.floor(clock() / 1000) + ASSET_SIG_TTL_SEC;
      params.set("exp", String(exp));
      params.set("sig", signAssetToken(row.id, asset.path, exp));
    }
    const qs = params.toString();
    return `/_page-assets/${row.id}/${encoded}${qs ? `?${qs}` : ""}`;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS web_pages (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      owner_slug TEXT NOT NULL DEFAULT '',
      slug TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      html TEXT NOT NULL,
      published INTEGER NOT NULL DEFAULT 1,
      view_access TEXT NOT NULL DEFAULT 'public',
      sql_enabled INTEGER NOT NULL DEFAULT 0,
      sql_write_access TEXT NOT NULL DEFAULT 'owner',
      approved_users_json TEXT NOT NULL DEFAULT '[]',
      rpc_functions_json TEXT NOT NULL DEFAULT '[]',
      shared_functions_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner, slug)
    );
    CREATE INDEX IF NOT EXISTS web_pages_owner_idx ON web_pages(owner, updated_at DESC);
    CREATE INDEX IF NOT EXISTS web_pages_owner_slug_idx ON web_pages(owner_slug, slug);
  `);
  try {
    db.exec("ALTER TABLE web_pages ADD COLUMN rpc_functions_json TEXT NOT NULL DEFAULT '[]'");
  } catch {}
  try {
    db.exec("ALTER TABLE web_pages ADD COLUMN shared_functions_json TEXT NOT NULL DEFAULT '[]'");
  } catch {}

  // One-time migration from legacy web_artifacts table if present and web_pages is empty.
  try {
    const hasLegacy = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_artifacts'")
      .get();
    const currentCount = db.prepare("SELECT count(*) AS n FROM web_pages").get().n;
    if (hasLegacy && currentCount === 0) {
      const legacyRows = db
        .prepare("SELECT slug, owner, draft, live, live_id, updated FROM web_artifacts")
        .all();
      const insertLegacy = db.prepare(
        `INSERT OR IGNORE INTO web_pages
          (id, owner, owner_slug, slug, title, html, published, view_access, sql_enabled, sql_write_access, approved_users_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'public', 0, 'owner', '[]', ?, ?)`
      );
      for (const row of legacyRows) {
        const slug = normalizePageSlug(row.slug);
        if (!slug || !isValidOwner(row.owner)) continue;
        let html = "";
        try {
          const bundle = JSON.parse(row.live || row.draft || "{}");
          html = String(bundle?.["index.html"]?.content || "");
        } catch {}
        if (!html.trim()) continue;
        const ts = Number(row.updated) || clock();
        insertLegacy.run(
          makePageId(),
          row.owner,
          "",
          slug,
          slug,
          html,
          row.live_id ? 1 : 0,
          ts,
          ts
        );
      }
    }
  } catch {}

  const BASE_FIELDS =
    "id, owner, owner_slug, slug, title, length(CAST(html AS BLOB)) AS html_bytes, published, view_access, sql_enabled, sql_write_access, approved_users_json, rpc_functions_json, shared_functions_json, created_at, updated_at";

  async function getOwnerSlug(owner) {
    const resolved = await Promise.resolve(resolveOwnerUsername(owner)).catch(() => "");
    const slug = normalizeOwnerSlug(resolved, owner);
    if (slug) {
      try {
        db.prepare("UPDATE web_pages SET owner_slug = ? WHERE owner = ? AND owner_slug != ?").run(
          slug,
          owner,
          slug
        );
      } catch {}
    }
    return slug || String(owner);
  }

  async function resolveOwnerBySlug(rawSeg) {
    const seg = String(rawSeg || "").trim().toLowerCase();
    if (!seg || RESERVED_FIRST_SEGMENTS.has(seg)) return null;
    const fromDb = lookupUsernameOwner ? lookupUsernameOwner(seg) : null;
    if (fromDb && isValidOwner(fromDb)) return String(fromDb);
    const cached = db
      .prepare("SELECT owner FROM web_pages WHERE owner_slug = ? LIMIT 1")
      .get(seg);
    if (cached?.owner) return String(cached.owner);
    if (resolveTargetIdentity && USER_SLUG_RE.test(seg)) {
      try {
        const info = await resolveTargetIdentity("@" + seg);
        if (info?.id && isValidOwner(info.id)) return String(info.id);
      } catch {}
    }
    if (isValidOwner(seg)) {
      const direct = db
        .prepare("SELECT owner FROM web_pages WHERE owner = ? LIMIT 1")
        .get(seg);
      if (direct?.owner) return String(direct.owner);
    }
    return null;
  }

  async function resolveApprovedList(rawList) {
    if (!Array.isArray(rawList)) fail(400, "список пользователей должен быть массивом");
    if (rawList.length > MAX_APPROVED_USERS) {
      fail(400, `максимум ${MAX_APPROVED_USERS} одобренных пользователей`);
    }
    const ids = [];
    const seen = new Set();
    for (const item of rawList) {
      const id = await resolveSingleUser(item);
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return ids;
  }

  async function resolveSingleUser(rawTarget) {
    const raw = String(rawTarget || "").trim();
    if (!raw) fail(400, "укажите @username или telegram id");
    if (isValidOwner(raw)) return raw;
    const clean = raw.replace(/^https?:\/\/t\.me\//i, "").replace(/^t\.me\//i, "").replace(/^@+/, "");
    const fromLookup = lookupUsernameOwner ? lookupUsernameOwner(clean) : null;
    if (fromLookup && isValidOwner(fromLookup)) return String(fromLookup);
    if (resolveTargetIdentity) {
      const info = await resolveTargetIdentity(raw);
      if (info?.id && isValidOwner(info.id)) return String(info.id);
    }
    fail(404, `пользователь ${raw} не найден в Amadeus (нужен @username или числовой telegram id)`);
  }

  async function formatApprovedUsers(ids) {
    return Promise.all(
      ids.map(async (id) => {
        const resolved = await Promise.resolve(resolveOwnerUsername(id)).catch(() => "");
        const handle = String(resolved || "").trim();
        return {
          id,
          username: handle && handle !== id ? (handle.startsWith("@") ? handle : `@${handle}`) : "",
        };
      })
    );
  }

  async function describeRow(row, { includeHtml = false } = {}) {
    const ownerSlug = await getOwnerSlug(row.owner);
    const approvedIds = parseApprovedIds(row.approved_users_json);
    const [approvedUsers, dbInfo, assetsInfo] = await Promise.all([
      formatApprovedUsers(approvedIds),
      pagesDbRoot ? pageDbInspect(pagesDbRoot, row.owner, row.id) : { bytes: 0, revision: "0" },
      pagesAssetsRoot
        ? pageAssetsInspect(pagesAssetsRoot, row.owner, row.id, { maxTotalBytes: maxPageAssetsBytes })
        : { count: 0, bytes: 0, limit: maxPageAssetsBytes },
    ]);
    const pathUrl = `/${ownerSlug}/${row.slug}`;
    let rpcFunctions = [];
    try {
      const parsed = JSON.parse(row.rpc_functions_json || "[]");
      if (Array.isArray(parsed)) rpcFunctions = parsed.map(String);
    } catch {}
    let sharedFunctions = [];
    try {
      const parsed = JSON.parse(row.shared_functions_json || "[]");
      if (Array.isArray(parsed)) sharedFunctions = parsed.map(String);
    } catch {}
    return {
      id: row.id,
      owner: row.owner,
      ownerSlug,
      slug: row.slug,
      title: row.title || row.slug,
      path: pathUrl,
      url: `${origin}${pathUrl}`,
      published: Boolean(row.published),
      viewAccess: row.view_access || "public",
      sqlEnabled: Boolean(row.sql_enabled),
      sqlWriteAccess: row.sql_write_access || "owner",
      hasServerRpc: rpcFunctions.length > 0,
      rpcFunctions,
      hasSharedSync: sharedFunctions.length > 0,
      sharedFunctions,
      approvedUserIds: approvedIds,
      approvedUsers,
      htmlBytes: Number(row.html_bytes ?? Buffer.byteLength(String(row.html || ""), "utf8")),
      dbBytes: Number(dbInfo.bytes || 0),
      assetCount: Number(assetsInfo.count || 0),
      assetBytes: Number(assetsInfo.bytes || 0),
      assetLimitBytes: Number(assetsInfo.limit || maxPageAssetsBytes),
      createdAt: Number(row.created_at || 0),
      updatedAt: Number(row.updated_at || 0),
      ...(includeHtml ? { html: String(row.html || "") } : {}),
    };
  }

  function validateHtml(html) {
    if (typeof html !== "string" || !html.trim()) {
      fail(400, "нужен непустой однофайловый html");
    }
    if (Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) {
      fail(413, "размер html превышает 4 МиБ");
    }
    const { hasServer, code } = extractServerCode(html);
    const { functions: rpcFunctions } = hasServer ? validateServerCode(code) : { functions: [] };
    const { hasShared, code: sharedCode } = extractSharedCode(html);
    const { functions: sharedFunctions } = hasShared ? validateSharedCode(sharedCode) : { functions: [] };
    return { html, hasServer, rpcFunctions, hasShared, sharedFunctions };
  }

  function validateViewAccess(raw) {
    const v = String(raw || "public").trim().toLowerCase();
    if (!VIEW_ACCESS_VALUES.has(v)) {
      fail(400, "viewAccess должен быть public, amadeus, approved или owner");
    }
    return v;
  }

  function validateSqlWriteAccess(raw) {
    const v = String(raw || "owner").trim().toLowerCase();
    if (!SQL_WRITE_VALUES.has(v)) {
      fail(400, "sqlWriteAccess должен быть rpc, owner, approved, amadeus или public");
    }
    return v;
  }

  function emitUpdate(owner, action, id = "") {
    try {
      eventBus?.broadcast?.(owner, "web-pages", { action, id });
    } catch {}
  }

  function getRowByOwner(owner, { id, slug } = {}) {
    if (id) {
      if (!PAGE_ID_RE.test(String(id))) fail(400, "неверный id страницы");
      return db
        .prepare(`SELECT ${BASE_FIELDS}, html FROM web_pages WHERE id = ? AND owner = ?`)
        .get(String(id), owner);
    }
    if (slug) {
      const cleanSlug = normalizePageSlug(slug);
      if (!cleanSlug) fail(400, "неверный адрес страницы");
      return db
        .prepare(`SELECT ${BASE_FIELDS}, html FROM web_pages WHERE slug = ? AND owner = ?`)
        .get(cleanSlug, owner);
    }
    return null;
  }

  async function manage(owner, body = {}) {
    const op = String(body?.operation || "").trim().toLowerCase();
    if (!isValidOwner(owner)) fail(401, "требуется авторизация");

    if (op === "list") {
      const ownerSlug = await getOwnerSlug(owner);
      const rows = db
        .prepare(`SELECT ${BASE_FIELDS} FROM web_pages WHERE owner = ? ORDER BY published DESC, updated_at DESC`)
        .all(owner);
      const pages = await Promise.all(rows.map((r) => describeRow(r)));
      return { ok: true, ownerSlug, origin, pages };
    }

    if (op === "read") {
      const row = getRowByOwner(owner, { id: body.id, slug: body.slug });
      if (!row) fail(404, "страница не найдена");
      return { ok: true, page: await describeRow(row, { includeHtml: true }) };
    }

    if (op === "publish" || op === "create") {
      // If id is supplied, update existing page and publish (unless published === false).
      if (body.id) {
        return manage(owner, {
          ...body,
          operation: "update",
          published: body.published === undefined ? true : Boolean(body.published),
        });
      }
      const slug = normalizePageSlug(body.slug);
      if (!slug) {
        fail(400, "укажите адрес страницы (1–64 символа: a-z, 0-9, дефис или подчёркивание)");
      }
      const count = db.prepare("SELECT count(*) AS n FROM web_pages WHERE owner = ?").get(owner).n;
      if (count >= MAX_PAGES_PER_OWNER) {
        fail(409, `достигнут лимит в ${MAX_PAGES_PER_OWNER} страниц`);
      }
      const existing = db
        .prepare("SELECT id FROM web_pages WHERE owner = ? AND slug = ?")
        .get(owner, slug);
      if (existing) {
        fail(409, `адрес /${slug} уже занят (id: ${existing.id}); используйте update с этим id или другой адрес`);
      }
      const { html, hasServer, rpcFunctions, hasShared, sharedFunctions } = validateHtml(body.html);
      const title = String(body.title || slug).trim().slice(0, 120) || slug;
      const published = body.published === undefined ? 1 : body.published ? 1 : 0;
      const viewAccess = validateViewAccess(body.viewAccess);
      const sqlEnabled = body.sqlEnabled !== undefined ? (body.sqlEnabled ? 1 : 0) : hasShared ? 1 : 0;
      const sqlWriteAccess = validateSqlWriteAccess(
        body.sqlWriteAccess !== undefined ? body.sqlWriteAccess : (hasServer || hasShared) ? "rpc" : "owner"
      );
      const approvedIds =
        body.approvedUsers !== undefined ? await resolveApprovedList(body.approvedUsers) : [];
      const ownerSlug = await getOwnerSlug(owner);
      const now = clock();
      const id = makePageId();
      db.prepare(
        `INSERT INTO web_pages
          (id, owner, owner_slug, slug, title, html, published, view_access, sql_enabled, sql_write_access, approved_users_json, rpc_functions_json, shared_functions_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        owner,
        ownerSlug,
        slug,
        title,
        html,
        published,
        viewAccess,
        sqlEnabled,
        sqlWriteAccess,
        JSON.stringify(approvedIds),
        JSON.stringify(rpcFunctions),
        JSON.stringify(sharedFunctions),
        now,
        now
      );
      emitUpdate(owner, "publish", id);
      const row = getRowByOwner(owner, { id });
      return { ok: true, page: await describeRow(row) };
    }

    if (op === "update") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      let nextSlug = row.slug;
      if (body.slug !== undefined) {
        const cleanSlug = normalizePageSlug(body.slug);
        if (!cleanSlug) {
          fail(400, "неверный адрес страницы (a-z, 0-9, дефис или подчёркивание, до 64 символов)");
        }
        if (cleanSlug !== row.slug) {
          const dup = db
            .prepare("SELECT id FROM web_pages WHERE owner = ? AND slug = ? AND id != ?")
            .get(owner, cleanSlug, row.id);
          if (dup) fail(409, `адрес /${cleanSlug} уже занят другой страницей`);
          nextSlug = cleanSlug;
        }
      }
      const nextTitle =
        body.title !== undefined
          ? String(body.title || nextSlug).trim().slice(0, 120) || nextSlug
          : row.title;
      const parsedHtml = body.html !== undefined ? validateHtml(body.html) : null;
      const nextHtml = parsedHtml ? parsedHtml.html : row.html;
      const nextRpcJson = parsedHtml
        ? JSON.stringify(parsedHtml.rpcFunctions)
        : row.rpc_functions_json || "[]";
      const nextSharedJson = parsedHtml
        ? JSON.stringify(parsedHtml.sharedFunctions)
        : row.shared_functions_json || "[]";
      const nextPublished =
        body.published !== undefined ? (body.published ? 1 : 0) : row.published;
      const nextViewAccess =
        body.viewAccess !== undefined ? validateViewAccess(body.viewAccess) : row.view_access;
      const nextSqlEnabled =
        body.sqlEnabled !== undefined
          ? (body.sqlEnabled ? 1 : 0)
          : parsedHtml?.hasShared
            ? 1
            : row.sql_enabled;
      const nextSqlWrite =
        body.sqlWriteAccess !== undefined
          ? validateSqlWriteAccess(body.sqlWriteAccess)
          : parsedHtml &&
              (parsedHtml.hasServer || parsedHtml.hasShared) &&
              (row.sql_write_access || "owner") === "owner"
            ? "rpc"
            : row.sql_write_access;
      const nextApprovedJson =
        body.approvedUsers !== undefined
          ? JSON.stringify(await resolveApprovedList(body.approvedUsers))
          : row.approved_users_json;
      const ownerSlug = await getOwnerSlug(owner);
      const now = clock();
      db.prepare(
        `UPDATE web_pages
         SET owner_slug = ?, slug = ?, title = ?, html = ?, published = ?,
             view_access = ?, sql_enabled = ?, sql_write_access = ?,
             approved_users_json = ?, rpc_functions_json = ?, shared_functions_json = ?, updated_at = ?
         WHERE id = ? AND owner = ?`
      ).run(
        ownerSlug,
        nextSlug,
        nextTitle,
        nextHtml,
        nextPublished,
        nextViewAccess,
        nextSqlEnabled,
        nextSqlWrite,
        nextApprovedJson,
        nextRpcJson,
        nextSharedJson,
        now,
        row.id,
        owner
      );
      emitUpdate(owner, "update", row.id);
      const updated = getRowByOwner(owner, { id: row.id });
      return { ok: true, page: await describeRow(updated) };
    }

    if (op === "unpublish") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      db.prepare("UPDATE web_pages SET published = 0, updated_at = ? WHERE id = ? AND owner = ?").run(
        clock(),
        row.id,
        owner
      );
      emitUpdate(owner, "unpublish", row.id);
      const updated = getRowByOwner(owner, { id: row.id });
      return { ok: true, page: await describeRow(updated) };
    }

    if (op === "add_approved") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      const uid = await resolveSingleUser(body.target);
      const list = parseApprovedIds(row.approved_users_json);
      if (!list.includes(uid)) {
        if (list.length >= MAX_APPROVED_USERS) {
          fail(400, `максимум ${MAX_APPROVED_USERS} одобренных пользователей`);
        }
        list.push(uid);
        db.prepare(
          "UPDATE web_pages SET approved_users_json = ?, updated_at = ? WHERE id = ? AND owner = ?"
        ).run(JSON.stringify(list), clock(), row.id, owner);
        emitUpdate(owner, "update", row.id);
      }
      const updated = getRowByOwner(owner, { id: row.id });
      return { ok: true, page: await describeRow(updated) };
    }

    if (op === "remove_approved") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      const targetId = String(body.userId || "").trim();
      const list = parseApprovedIds(row.approved_users_json).filter((u) => u !== targetId);
      db.prepare(
        "UPDATE web_pages SET approved_users_json = ?, updated_at = ? WHERE id = ? AND owner = ?"
      ).run(JSON.stringify(list), clock(), row.id, owner);
      emitUpdate(owner, "update", row.id);
      const updated = getRowByOwner(owner, { id: row.id });
      return { ok: true, page: await describeRow(updated) };
    }

    if (op === "delete") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      db.prepare("DELETE FROM web_pages WHERE id = ? AND owner = ?").run(row.id, owner);
      if (pagesDbRoot) await pageDbDelete(pagesDbRoot, owner, row.id);
      if (pagesAssetsRoot) await pageAssetsDeleteAll(pagesAssetsRoot, owner, row.id);
      emitUpdate(owner, "delete", row.id);
      return { ok: true, id: row.id };
    }

    if (op === "assets_list") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      if (!pagesAssetsRoot) fail(503, "хранилище файлов страницы не настроено");
      const listed = await pageAssetsList(pagesAssetsRoot, owner, row.id, {
        maxTotalBytes: maxPageAssetsBytes,
      });
      return {
        ok: true,
        id: row.id,
        ...listed,
        assets: listed.assets.map((a) => ({
          ...a,
          url: `${origin}${buildAssetPathUrl(row, a, { signed: false })}`,
        })),
      };
    }

    if (op === "asset_put") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      if (!pagesAssetsRoot) fail(503, "хранилище файлов страницы не настроено");
      const rawB64 = String(body.contentBase64 || "").replace(/\s+/g, "");
      if (!rawB64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(rawB64) || rawB64.length % 4 !== 0) {
        fail(400, "некорректный base64 в contentBase64");
      }
      const bytes = Buffer.from(rawB64, "base64");
      const saved = await pageAssetsPut(pagesAssetsRoot, {
        owner,
        pageId: row.id,
        assetPath: body.path,
        bytes,
        mime: body.mime,
        now: clock(),
        maxTotalBytes: maxPageAssetsBytes,
      });
      emitUpdate(owner, "update", row.id);
      return {
        ok: true,
        id: row.id,
        asset: {
          ...saved.asset,
          url: `${origin}${buildAssetPathUrl(row, saved.asset, { signed: false })}`,
        },
        usage: saved.usage,
      };
    }

    if (op === "asset_upload_init") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      if (!pagesAssetsRoot) fail(503, "хранилище файлов страницы не настроено");
      const init = await pageAssetsUploadInit(pagesAssetsRoot, {
        owner,
        pageId: row.id,
        assetPath: body.path,
        mime: body.mime,
        totalBytes: body.totalBytes,
        now: clock(),
        maxTotalBytes: maxPageAssetsBytes,
      });
      return { ok: true, id: row.id, ...init };
    }

    if (op === "asset_upload_chunk") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      if (!pagesAssetsRoot) fail(503, "хранилище файлов страницы не настроено");
      const rawB64 = String(body.dataBase64 || "").replace(/\s+/g, "");
      if (!rawB64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(rawB64) || rawB64.length % 4 !== 0) {
        fail(400, "некорректный base64 в dataBase64");
      }
      const bytes = Buffer.from(rawB64, "base64");
      const progress = await pageAssetsUploadChunk(pagesAssetsRoot, {
        owner,
        pageId: row.id,
        uploadId: body.uploadId,
        offset: body.offset,
        bytes,
        maxTotalBytes: maxPageAssetsBytes,
      });
      return { ok: true, id: row.id, ...progress };
    }

    if (op === "asset_upload_finish") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      if (!pagesAssetsRoot) fail(503, "хранилище файлов страницы не настроено");
      const saved = await pageAssetsUploadFinish(pagesAssetsRoot, {
        owner,
        pageId: row.id,
        uploadId: body.uploadId,
        sha256: body.sha256,
        now: clock(),
        maxTotalBytes: maxPageAssetsBytes,
      });
      emitUpdate(owner, "update", row.id);
      return {
        ok: true,
        id: row.id,
        asset: {
          ...saved.asset,
          url: `${origin}${buildAssetPathUrl(row, saved.asset, { signed: false })}`,
        },
        usage: saved.usage,
      };
    }

    if (op === "asset_delete") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      if (!pagesAssetsRoot) fail(503, "хранилище файлов страницы не настроено");
      const removed = await pageAssetsDelete(pagesAssetsRoot, owner, row.id, body.path, {
        maxTotalBytes: maxPageAssetsBytes,
      });
      if (removed.deleted) emitUpdate(owner, "update", row.id);
      return { ok: true, id: row.id, ...removed };
    }

    if (op === "sql") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      if (!pagesDbRoot) fail(503, "хранилище sqlite не настроено");
      if (!row.sql_enabled) {
        db.prepare("UPDATE web_pages SET sql_enabled = 1, updated_at = ? WHERE id = ? AND owner = ?").run(
          clock(),
          row.id,
          owner
        );
      }
      const ownerSlug = await getOwnerSlug(owner);
      const isBatch = Array.isArray(body.statements);
      const result = await pageDbExecute(pagesDbRoot, {
        owner,
        pageId: row.id,
        mode: "ddl",
        action: isBatch ? "batch" : "query",
        sql: body.sql,
        params: body.params || [],
        statements: body.statements,
        user: { id: owner, username: ownerSlug, isOwner: true, isApproved: true },
      });
      return { ok: true, id: row.id, ...result };
    }

    if (op === "rpc") {
      const row = getRowByOwner(owner, { id: body.id });
      if (!row) fail(404, "страница с таким id не найдена");
      const { hasServer, code } = extractServerCode(row.html);
      if (!hasServer) fail(404, "на этой странице нет блока <script type=\"application/amadeus-server\">");
      const ownerSlug = await getOwnerSlug(owner);
      const rpcRes = await runPageRpc({
        code,
        fn: body.fn,
        args: body.args ?? {},
        page: row,
        user: {
          loggedIn: true,
          userId: owner,
          username: ownerSlug,
          isOwner: true,
          isApproved: true,
        },
        pagesDbRoot,
        sqlEnabled: Boolean(row.sql_enabled),
        now: clock(),
      });
      return { ok: true, id: row.id, ...rpcRes };
    }

    fail(400, "неизвестная операция");
  }

  async function evaluateAccess(row, viewerId) {
    const validViewer = viewerId && isValidOwner(viewerId) ? String(viewerId) : null;
    const isOwner = Boolean(validViewer && validViewer === row.owner);
    const approvedIds = parseApprovedIds(row.approved_users_json);
    const isApproved = isOwner || Boolean(validViewer && approvedIds.includes(validViewer));
    const isAmadeus = Boolean(validViewer);

    const viewAccess = row.view_access || "public";
    const canView =
      viewAccess === "public"
        ? true
        : viewAccess === "amadeus"
          ? isAmadeus
          : viewAccess === "approved"
            ? isApproved
            : isOwner;

    let sqlMode = null;
    if (row.sql_enabled && canView) {
      const writeAccess = row.sql_write_access || "owner";
      if (writeAccess === "rpc") sqlMode = "rpc";
      else if (isOwner) sqlMode = "ddl";
      else if (writeAccess === "public") sqlMode = "dml";
      else if (writeAccess === "amadeus" && isAmadeus) sqlMode = "dml";
      else if (writeAccess === "approved" && isApproved) sqlMode = "dml";
      else sqlMode = "ro";
    }

    let username = null;
    if (validViewer) {
      const resolved = await Promise.resolve(resolveOwnerUsername(validViewer)).catch(() => "");
      const clean = String(resolved || "").trim().replace(/^@+/, "").toLowerCase();
      username = clean && clean !== validViewer ? clean : null;
    }

    return {
      loggedIn: isAmadeus,
      userId: validViewer,
      username,
      isOwner,
      isApproved,
      canView,
      canWriteDb: sqlMode === "ddl" || sqlMode === "dml",
      rpcOnlyDb: sqlMode === "rpc",
      sqlMode,
      viewAccess,
      sqlEnabled: Boolean(row.sql_enabled),
      sqlWriteAccess: row.sql_write_access || "owner",
    };
  }

  async function api(req, res, owner) {
    if (
      req.method !== "POST" ||
      !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")
    ) {
      fail(403, "запрос отклонён");
    }
    const body = (await readJsonBody(req, MAX_HTML_BYTES + 256 * 1024)) || {};
    sendJson(res, 200, await manage(owner, body));
  }

  async function uploadAssetHttp(req, res, owner, urlObj = null) {
    if (req.method !== "POST") fail(405, "метод не поддерживается");
    if (!isValidOwner(owner)) fail(401, "требуется авторизация");
    if (!pagesAssetsRoot) fail(503, "хранилище файлов страницы не настроено");
    const parsedUrl = urlObj || new URL(req.url || "/app/api/web-artifacts/assets/upload", "http://127.0.0.1");
    const id = String(parsedUrl.searchParams.get("id") || "").trim();
    const assetPath = String(parsedUrl.searchParams.get("path") || "").trim();
    const mime = String(parsedUrl.searchParams.get("mime") || req.headers["content-type"] || "").trim();
    const row = getRowByOwner(owner, { id });
    if (!row) fail(404, "страница с таким id не найдена");
    const bytes = await new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let settled = false;
      const doneErr = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      req.on("data", (chunk) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxPageAssetsBytes) {
          doneErr(
            Object.assign(
              new Error(`размер файла превышает лимит страницы (${Math.round(maxPageAssetsBytes / (1024 * 1024))} МиБ)`),
              { status: 413 }
            )
          );
          req.resume?.();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks, total));
      });
      req.on("error", doneErr);
    });
    const saved = await pageAssetsPut(pagesAssetsRoot, {
      owner,
      pageId: row.id,
      assetPath,
      bytes,
      mime,
      now: clock(),
      maxTotalBytes: maxPageAssetsBytes,
    });
    emitUpdate(owner, "update", row.id);
    sendJson(res, 200, {
      ok: true,
      id: row.id,
      asset: {
        ...saved.asset,
        url: `${origin}${buildAssetPathUrl(row, saved.asset, { signed: false })}`,
      },
      usage: saved.usage,
    });
  }

  function parseByteRange(rangeHeader, totalSize) {
    if (typeof rangeHeader !== "string" || !rangeHeader.trim()) return null;
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (!match) return { invalid: true };
    const [, rawStart, rawEnd] = match;
    if (rawStart === "" && rawEnd === "") return { invalid: true };
    if (totalSize <= 0) return { invalid: true };
    let start;
    let end;
    if (rawStart === "") {
      const suffix = Number(rawEnd);
      if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
      start = Math.max(0, totalSize - suffix);
      end = totalSize - 1;
    } else {
      start = Number(rawStart);
      end = rawEnd === "" ? totalSize - 1 : Number(rawEnd);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
        return { invalid: true };
      }
      end = Math.min(end, totalSize - 1);
    }
    return { start, end };
  }

  async function sendAssetBinary(req, res, asset, { immutable = false } = {}) {
    const totalSize = Number(asset.size || 0);
    const etag = asset.sha256 ? `"${asset.sha256}"` : "";
    const isTopDoc = String(req.headers["sec-fetch-dest"] || "").toLowerCase() === "document";
    const safeDownloadName = path.basename(asset.path || "file").replace(/["\\\r\n]/g, "_");
    const headers = {
      "Content-Type": asset.mime || "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, ETag, X-Amadeus-SHA256",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": immutable ? "private, max-age=31536000, immutable" : "private, no-cache",
      ...(etag ? { ETag: etag, "X-Amadeus-SHA256": asset.sha256 } : {}),
      ...(isTopDoc && isActiveHtmlLikeAsset(asset.path, asset.mime)
        ? { "Content-Disposition": `attachment; filename="${safeDownloadName}"` }
        : {}),
    };

    if (etag && req.headers["if-none-match"] === etag && !req.headers.range) {
      res.writeHead(304, headers);
      res.end();
      return;
    }

    const parsedRange = parseByteRange(req.headers.range, totalSize);
    if (parsedRange?.invalid) {
      res.writeHead(416, { ...headers, "Content-Range": `bytes */${totalSize}` });
      res.end();
      return;
    }

    const isPartial = Boolean(parsedRange);
    const start = isPartial ? parsedRange.start : 0;
    const end = isPartial ? parsedRange.end : Math.max(0, totalSize - 1);
    const length = totalSize === 0 ? 0 : end - start + 1;

    res.writeHead(isPartial ? 206 : 200, {
      ...headers,
      "Content-Length": String(length),
      ...(isPartial ? { "Content-Range": `bytes ${start}-${end}/${totalSize}` } : {}),
    });

    if (String(req.method || "GET").toUpperCase() === "HEAD" || length === 0) {
      res.end();
      return;
    }

    if (typeof res.on === "function" && typeof res.write === "function") {
      const stream = fs.createReadStream(asset.filePath, isPartial ? { start, end } : undefined);
      stream.on("error", () => {
        try {
          res.destroy?.();
        } catch {}
      });
      stream.pipe(res);
      return;
    }

    // Fallback for lightweight unit-test mock response objects without Writable stream API
    const fh = await fsp.open(asset.filePath, "r");
    try {
      const buf = Buffer.alloc(length);
      let pos = 0;
      while (pos < length) {
        const { bytesRead } = await fh.read(buf, pos, length - pos, start + pos);
        if (!bytesRead) break;
        pos += bytesRead;
      }
      res.end(pos === length ? buf : buf.subarray(0, pos));
    } finally {
      await fh.close().catch(() => {});
    }
  }

  function extractPageUser(req) {
    const raw = String(req.headers["x-amadeus-page-user"] || "").trim();
    return isValidOwner(raw) ? raw : null;
  }

  async function serve(req, res, pathname, urlObj = null) {
    const method = String(req.method || "GET").toUpperCase();
    const baseHeaders = {
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
    };

    // 1. Page SDK static assets
    if (["GET", "HEAD"].includes(method) && pathname === "/_page-sdk/bridge.js") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "text/javascript; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(method === "HEAD" ? undefined : BRIDGE_JS);
      return true;
    }
    if (["GET", "HEAD"].includes(method) && pathname === "/_page-sdk/shell.js") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "text/javascript; charset=utf-8",
      });
      res.end(method === "HEAD" ? undefined : SHELL_JS);
      return true;
    }

    // 1b. Static page assets: /_page-assets/<pageId>/<relPath...>
    const assetMatch = /^\/_page-assets\/([a-z0-9]{8,32})\/(.+)$/.exec(pathname);
    if (assetMatch) {
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "Range, If-None-Match",
          "Access-Control-Max-Age": "600",
        });
        res.end();
        return true;
      }
      if (!["GET", "HEAD"].includes(method)) {
        res.writeHead(405, baseHeaders).end();
        return true;
      }
      if (!pagesAssetsRoot) {
        res.writeHead(404, baseHeaders).end();
        return true;
      }
      const [, pageId, encodedTail] = assetMatch;
      const relPath = decodePageAssetUrlPath(encodedTail);
      if (!relPath) {
        res.writeHead(404, baseHeaders).end();
        return true;
      }
      const row = db
        .prepare(`SELECT ${BASE_FIELDS} FROM web_pages WHERE id = ? AND published = 1`)
        .get(pageId);
      if (!row) {
        res.writeHead(404, baseHeaders).end();
        return true;
      }
      const parsedUrl = urlObj || new URL(req.url || pathname, "http://127.0.0.1");
      if ((row.view_access || "public") !== "public") {
        const sigOk = verifyAssetToken(
          pageId,
          relPath,
          parsedUrl.searchParams.get("exp"),
          parsedUrl.searchParams.get("sig")
        );
        if (!sigOk) {
          const access = await evaluateAccess(row, extractPageUser(req));
          if (!access.canView) {
            res.writeHead(403, { ...baseHeaders, "Access-Control-Allow-Origin": "*" }).end();
            return true;
          }
        }
      }
      const asset = await pageAssetsGet(pagesAssetsRoot, row.owner, row.id, relPath);
      if (!asset) {
        res.writeHead(404, { ...baseHeaders, "Access-Control-Allow-Origin": "*" }).end();
        return true;
      }
      const vParam = String(parsedUrl.searchParams.get("v") || "").trim();
      const immutable = Boolean(
        vParam && asset.sha256 && (vParam === asset.sha256 || vParam === asset.sha256.slice(0, 16))
      );
      await sendAssetBinary(req, res, asset, { immutable });
      return true;
    }

    // 2. Page runtime API: /_page-api/<pageId>/(me|sql|batch|usage|rpc|sync|assets)
    const apiMatch = /^\/_page-api\/([a-z0-9]{8,32})\/(me|sql|batch|usage|rpc|sync|assets)$/.exec(pathname);
    if (apiMatch) {
      const [, pageId, endpoint] = apiMatch;
      if (
        pageApiRateLimitPerMin > 0 &&
        (endpoint === "sql" || endpoint === "batch" || endpoint === "rpc" || endpoint === "sync")
      ) {
        const clientIp = getClientIp(req);
        const rl = pageApiLimiter.consume(`${clientIp}:${pageId}`, {
          limit: pageApiRateLimitPerMin,
          windowMs: 60_000,
        });
        if (!rl.allowed) {
          res.writeHead(429, {
            ...baseHeaders,
            "Content-Type": "application/json; charset=utf-8",
            "Retry-After": String(rl.retryAfterSec),
          });
          res.end(JSON.stringify({ error: "слишком много запросов к странице, повторите позже" }));
          return true;
        }
      }
      const selectCols = endpoint === "rpc" || endpoint === "sync" ? `${BASE_FIELDS}, html` : BASE_FIELDS;
      const row = db
        .prepare(`SELECT ${selectCols} FROM web_pages WHERE id = ? AND published = 1`)
        .get(pageId);
      if (!row) {
        sendJson(res, 404, { error: "страница не найдена" });
        return true;
      }
      const viewerId = extractPageUser(req);
      const access = await evaluateAccess(row, viewerId);

      if (endpoint === "me" && method === "GET") {
        if (!access.canView) {
          sendJson(res, 200, {
            loggedIn: access.loggedIn,
            userId: access.userId,
            username: access.username,
            isOwner: false,
            isApproved: false,
            canView: false,
            viewAccess: access.viewAccess,
          });
          return true;
        }
        sendJson(res, 200, access);
        return true;
      }
      if (!access.canView) {
        sendJson(res, 403, { error: "нет доступа к странице" });
        return true;
      }

      if (endpoint === "assets") {
        if (!pagesAssetsRoot) {
          sendJson(res, 503, { error: "хранилище файлов страницы не настроено" });
          return true;
        }
        if (method === "GET") {
          const listed = await pageAssetsList(pagesAssetsRoot, row.owner, row.id, {
            maxTotalBytes: maxPageAssetsBytes,
          });
          sendJson(res, 200, {
            ok: true,
            ...listed,
            assets: listed.assets.map((a) => ({
              ...a,
              url: buildAssetPathUrl(row, a, { signed: true }),
            })),
          });
          return true;
        }
        if (method === "POST") {
          if (
            !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "") ||
            req.headers["sec-fetch-site"] === "cross-site"
          ) {
            sendJson(res, 403, { error: "запрос отклонён" });
            return true;
          }
          const body = (await readJsonBody(req, 32 * 1024)) || {};
          const asset = await pageAssetsGet(pagesAssetsRoot, row.owner, row.id, body.path);
          if (!asset) {
            sendJson(res, 404, { error: "файл страницы не найден" });
            return true;
          }
          sendJson(res, 200, {
            ok: true,
            path: asset.path,
            size: asset.size,
            mime: asset.mime,
            sha256: asset.sha256,
            updatedAt: asset.updatedAt,
            url: buildAssetPathUrl(row, asset, { signed: true }),
          });
          return true;
        }
        sendJson(res, 405, { error: "метод не поддерживается" });
        return true;
      }

      if (endpoint === "sync") {
        const { hasShared, code } = extractSharedCode(row.html);
        if (!hasShared) {
          sendJson(res, 404, { error: "на этой странице нет блока <script type=\"application/amadeus-shared\">" });
          return true;
        }
        if (!row.sql_enabled) {
          sendJson(res, 403, { error: "sqlite отключён для этой страницы" });
          return true;
        }
        if (method === "GET") {
          const stateRes = await loadSharedState({
            code,
            page: row,
            pagesDbRoot,
            now: clock(),
          });
          sendJson(res, 200, stateRes);
          return true;
        }
        if (method === "POST") {
          if (
            !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "") ||
            req.headers["sec-fetch-site"] === "cross-site"
          ) {
            sendJson(res, 403, { error: "запрос отклонён" });
            return true;
          }
          const body = (await readJsonBody(req, 256 * 1024)) || {};
          const syncRes = await applySharedBatch({
            code,
            actions: body.actions || [],
            page: row,
            user: access,
            pagesDbRoot,
            now: clock(),
          });
          sendJson(res, 200, syncRes);
          return true;
        }
        sendJson(res, 405, { error: "метод не поддерживается" });
        return true;
      }

      if (endpoint === "rpc" && method === "POST") {
        if (
          !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "") ||
          req.headers["sec-fetch-site"] === "cross-site"
        ) {
          sendJson(res, 403, { error: "запрос отклонён" });
          return true;
        }
        const { hasServer, code } = extractServerCode(row.html);
        if (!hasServer) {
          sendJson(res, 404, { error: "на этой странице нет серверного блока amadeus-server" });
          return true;
        }
        const body = (await readJsonBody(req, 192 * 1024)) || {};
        const rpcRes = await runPageRpc({
          code,
          fn: body.fn,
          args: body.args ?? {},
          page: row,
          user: access,
          pagesDbRoot,
          sqlEnabled: Boolean(row.sql_enabled),
          now: clock(),
        });
        sendJson(res, 200, rpcRes);
        return true;
      }

      if (!row.sql_enabled) {
        sendJson(res, 403, { error: "sqlite отключён для этой страницы" });
        return true;
      }
      if (!pagesDbRoot) {
        sendJson(res, 503, { error: "хранилище sqlite не настроено" });
        return true;
      }

      if (endpoint === "usage" && method === "GET") {
        const { usage } = await pageDbExecute(pagesDbRoot, {
          owner: row.owner,
          pageId: row.id,
          mode: "ro",
          action: "usage",
        });
        sendJson(res, 200, {
          ...usage,
          enabled: true,
          canWrite: access.canWriteDb,
          rpcOnly: access.sqlMode === "rpc",
          mode: access.sqlMode,
        });
        return true;
      }

      if ((endpoint === "sql" || endpoint === "batch") && method === "POST") {
        if (
          !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "") ||
          req.headers["sec-fetch-site"] === "cross-site"
        ) {
          sendJson(res, 403, { error: "запрос отклонён" });
          return true;
        }
        if (access.sqlMode === "rpc") {
          sendJson(res, 403, { error: "прямой sql с клиента отключён — используйте amadeus.rpc" });
          return true;
        }
        const body = (await readJsonBody(req, 512 * 1024)) || {};
        const result = await pageDbExecute(pagesDbRoot, {
          owner: row.owner,
          pageId: row.id,
          mode: access.sqlMode || "ro",
          action: endpoint === "batch" ? "batch" : "query",
          sql: body.sql,
          params: body.params || [],
          statements: body.statements,
          user: {
            id: access.userId,
            username: access.username,
            isOwner: access.isOwner,
            isApproved: access.isApproved,
          },
        });
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }
      sendJson(res, 405, { error: "метод не поддерживается" });
      return true;
    }

    // 3. Sandboxed iframe document: /_page-frame/<pageId>
    const frameMatch = /^\/_page-frame\/([a-z0-9]{8,32})$/.exec(pathname);
    if (frameMatch && ["GET", "HEAD"].includes(method)) {
      const pageId = frameMatch[1];
      if (req.headers["sec-fetch-dest"] && req.headers["sec-fetch-dest"] !== "iframe") {
        res.writeHead(404, baseHeaders).end();
        return true;
      }
      if (req.headers["service-worker"] || req.headers["sec-fetch-dest"] === "serviceworker") {
        res.writeHead(404, baseHeaders).end();
        return true;
      }
      const row = db
        .prepare(`SELECT ${BASE_FIELDS}, html FROM web_pages WHERE id = ? AND published = 1`)
        .get(pageId);
      if (!row) {
        res.writeHead(404, baseHeaders).end();
        return true;
      }
      const access = await evaluateAccess(row, extractPageUser(req));
      if (!access.canView) {
        res.writeHead(403, baseHeaders).end();
        return true;
      }
      const { strippedHtml } = extractServerCode(String(row.html || ""));
      const html = injectBridgeScript(strippedHtml);
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "sandbox allow-scripts allow-downloads allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-pointer-lock; frame-ancestors 'self'",
      });
      res.end(method === "HEAD" ? undefined : html);
      return true;
    }

    // 4. Public/gated page URL: /<username>/<pagename>
    if (!["GET", "HEAD"].includes(method)) return false;
    const pageMatch = /^\/([a-zA-Z0-9_]{3,32})\/([a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?)\/?$/.exec(
      pathname
    );
    if (!pageMatch) return false;
    const [, rawUserSeg, pageSlug] = pageMatch;
    if (RESERVED_FIRST_SEGMENTS.has(rawUserSeg.toLowerCase())) return false;

    const pageOwner = await resolveOwnerBySlug(rawUserSeg);
    if (!pageOwner) {
      res.writeHead(404, baseHeaders).end();
      return true;
    }
    const row = db
      .prepare(`SELECT ${BASE_FIELDS} FROM web_pages WHERE owner = ? AND slug = ? AND published = 1`)
      .get(pageOwner, pageSlug);
    if (!row) {
      res.writeHead(404, baseHeaders).end();
      return true;
    }
    if (req.headers["service-worker"] || req.headers["sec-fetch-dest"] === "serviceworker") {
      res.writeHead(404, baseHeaders).end();
      return true;
    }

    const viewer = await evaluateAccess(row, extractPageUser(req));
    const canonicalUser = await getOwnerSlug(row.owner);
    const pagePath = `/${canonicalUser}/${row.slug}`;

    if (!viewer.canView) {
      const gateHtml = renderGateHtml({
        pagePath,
        viewAccess: row.view_access,
        viewer,
      });
      res.writeHead(viewer.loggedIn ? 403 : 200, {
        ...baseHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      });
      res.end(method === "HEAD" ? undefined : gateHtml);
      return true;
    }

    const shellHtml = renderShellHtml({
      pageId: row.id,
      title: row.title || row.slug,
      pagePath,
    });
    res.writeHead(200, {
      ...baseHeaders,
      "Content-Type": "text/html; charset=utf-8",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'",
    });
    res.end(method === "HEAD" ? undefined : shellHtml);
    return true;
  }

  return { api, manage, serve, uploadAssetHttp };
}
