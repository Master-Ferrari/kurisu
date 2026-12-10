import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import {
  MAX_PLUGIN_STORAGE_BYTES,
  PLUGIN_STARTER_TEMPLATES,
  comparePluginSemver,
  sanitizePluginFrameItems,
  utf8ByteLength,
  validatePluginSource,
} from './plugin-rules.js';

const INDEX_STORAGE_KEY = 'amadeus.devicePluginsIndex.v1';
const CODE_FALLBACK_PREFIX = 'amadeus.devicePluginCode.v1.';
const KV_STORAGE_PREFIX = 'amadeus.pluginData.v1.';
const IDB_NAME = 'amadeus_device_plugins_v1';
const IDB_STORE = 'bundles';

function openBundlesDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPutCode(id, code) {
  const db = await openBundlesDb();
  if (db) {
    const ok = await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put({ id, code });
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
    db.close?.();
    if (ok) {
      try { localStorage.removeItem(CODE_FALLBACK_PREFIX + id); } catch {}
      return true;
    }
  }
  try {
    localStorage.setItem(CODE_FALLBACK_PREFIX + id, code);
    return true;
  } catch {
    return false;
  }
}

async function idbGetCode(id) {
  const db = await openBundlesDb();
  if (db) {
    const found = await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(id);
        req.onsuccess = () => resolve(req.result?.code ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    db.close?.();
    if (typeof found === 'string') return found;
  }
  try {
    return localStorage.getItem(CODE_FALLBACK_PREFIX + id);
  } catch {
    return null;
  }
}

async function idbDeleteCode(id) {
  try { localStorage.removeItem(CODE_FALLBACK_PREFIX + id); } catch {}
  const db = await openBundlesDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
  db.close?.();
}

function readIndexFromStorage() {
  try {
    const raw = localStorage.getItem(INDEX_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => x && typeof x.id === 'string' && x.manifest) : [];
  } catch {
    return [];
  }
}

function writeIndexToStorage(list) {
  try {
    localStorage.setItem(INDEX_STORAGE_KEY, JSON.stringify(list));
  } catch {}
}

export function rewritePluginImports(code, origin = '') {
  const base = String(origin || (typeof window !== 'undefined' ? window.location.origin : '')).replace(/\/+$/, '');
  if (!base) return String(code ?? '');
  return String(code ?? '')
    .replace(/(\bfrom\s*['"])(\/app\/[^'"]+)(['"])/g, `$1${base}$2$3`)
    .replace(/(\bimport\s*\(\s*['"])(\/app\/[^'"]+)(['"]\s*\))/g, `$1${base}$2$3`);
}

function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function importEsModuleSource(code, id, version) {
  const rewritten =
    rewritePluginImports(code) + `\n//# sourceURL=amadeus-plugin://${id}@${version || '0.0.0'}.mjs\n`;
  if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const blob = new Blob([rewritten], { type: 'text/javascript' });
    const url = URL.createObjectURL(blob);
    try {
      return await import(/* @vite-ignore */ url);
    } catch (blobErr) {
      // Fallback to data URL in case a WebView blocks blob: module imports
      try {
        const dataUrl = `data:text/javascript;base64,${encodeBase64Utf8(rewritten)}`;
        return await import(/* @vite-ignore */ dataUrl);
      } catch {
        throw blobErr;
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const dataUrl = `data:text/javascript;base64,${encodeBase64Utf8(rewritten)}`;
  return import(/* @vite-ignore */ dataUrl);
}

function createPluginKvStorage(pluginId) {
  const storageKey = KV_STORAGE_PREFIX + pluginId;
  let cache = null;

  function loadMap() {
    if (cache) return cache;
    try {
      const raw = localStorage.getItem(storageKey);
      const parsed = raw ? JSON.parse(raw) : {};
      cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      cache = {};
    }
    return cache;
  }

  function flushMap(next) {
    const serialized = JSON.stringify(next);
    if (utf8ByteLength(serialized) > MAX_PLUGIN_STORAGE_BYTES) {
      throw new Error('превышен лимит локального хранилища плагина 512 КБ');
    }
    cache = next;
    try {
      localStorage.setItem(storageKey, serialized);
    } catch {
      throw new Error('не удалось сохранить данные в локальное хранилище устройства');
    }
  }

  return {
    get(key, fallback = null) {
      const map = loadMap();
      const k = String(key ?? '');
      return Object.hasOwn(map, k) ? map[k] : fallback;
    },
    set(key, value) {
      const map = { ...loadMap(), [String(key ?? '')]: value };
      flushMap(map);
      return value;
    },
    remove(key) {
      const map = { ...loadMap() };
      delete map[String(key ?? '')];
      flushMap(map);
    },
    clear() {
      cache = {};
      try { localStorage.removeItem(storageKey); } catch {}
    },
    keys() {
      return Object.keys(loadMap());
    },
    usedBytes() {
      try {
        return utf8ByteLength(localStorage.getItem(storageKey) || '');
      } catch {
        return 0;
      }
    },
  };
}

export function createPluginRuntime(host) {
  // host provides: { api, draw, showNotice, getState, getActiveTheme, getActiveFont,
  //                  openPluginPane, openPluginModal, closePluginModal,
  //                  getActiveChatSnapshot, insertIntoComposer, sendToSelfChat, copyText, isSfxEnabled }
  /** @type {Map<string, object>} id -> installed metadata */
  const installed = new Map();
  /** @type {Map<string, object>} id -> live runtime instance record */
  const live = new Map();

  const state = {
    tab: 'catalog', // 'catalog' | 'installed' | 'studio' | 'rules'
    searchQuery: '',
    catalog: [],
    catalogLoading: false,
    catalogError: '',
    installingId: '',
    publishing: false,
    validating: false,
    studioCode: PLUGIN_STARTER_TEMPLATES.framemono,
    studioValidation: null,
    studioNotice: '',
  };

  let audioCtx = null;
  let redrawRaf = null;

  function scheduleRedraw() {
    if (redrawRaf !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      redrawRaf = requestAnimationFrame(() => {
        redrawRaf = null;
        host.draw();
      });
    } else {
      host.draw();
    }
  }

  function playBeep({ freq = 660, durationMs = 110, type = 'sine' } = {}) {
    if (!host.isSfxEnabled?.()) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = ['sine', 'triangle', 'square', 'sawtooth'].includes(type) ? type : 'sine';
      osc.frequency.value = Math.max(120, Math.min(2400, Number(freq) || 660));
      const now = audioCtx.currentTime;
      const dur = Math.max(0.03, Math.min(0.8, (Number(durationMs) || 110) / 1000));
      gain.gain.setValueAtTime(0.055, now);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + dur);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + dur);
    } catch {}
  }

  function persistInstalledIndex() {
    const arr = [...installed.values()].map((item) => ({
      id: item.id,
      manifest: item.manifest,
      version: item.version,
      authorName: item.authorName || 'локально',
      sha256: item.sha256 || '',
      sizeBytes: item.sizeBytes || 0,
      installedAt: item.installedAt || Date.now(),
      updatedAt: item.updatedAt || Date.now(),
      enabled: item.enabled !== false,
      pinSidebar: Boolean(item.pinSidebar),
      isLocalDraft: Boolean(item.isLocalDraft),
    }));
    writeIndexToStorage(arr);
  }

  function disposeLivePlugin(id) {
    const rec = live.get(id);
    if (!rec) return;
    live.delete(id);
    for (const timerId of rec.intervals) clearInterval(timerId);
    for (const timerId of rec.timeouts) clearTimeout(timerId);
    rec.intervals.clear();
    rec.timeouts.clear();
    for (const fn of rec.disposers) {
      try { fn(); } catch {}
    }
    rec.disposers.clear();
    try {
      rec.instance?.unmount?.();
    } catch {}
  }

  function recordRuntimeError(id, err) {
    const msg = String(err?.message || err || 'неизвестная ошибка');
    const rec = live.get(id);
    if (rec) rec.error = msg;
    else {
      live.set(id, {
        id,
        status: 'error',
        error: msg,
        instance: null,
        intervals: new Set(),
        timeouts: new Set(),
        disposers: new Set(),
        kv: createPluginKvStorage(id),
        localState: {},
      });
    }
    scheduleRedraw();
  }

  function makeErrorBoundary(id, fn) {
    return (...args) => {
      try {
        const out = fn(...args);
        if (out && typeof out.then === 'function') {
          return out.catch((err) => recordRuntimeError(id, err));
        }
        return out;
      } catch (err) {
        recordRuntimeError(id, err);
        return undefined;
      }
    };
  }

  async function activatePlugin(id) {
    const meta = installed.get(id);
    if (!meta || meta.enabled === false) {
      disposeLivePlugin(id);
      return false;
    }
    disposeLivePlugin(id);

    const kv = createPluginKvStorage(id);
    const rec = {
      id,
      status: 'loading',
      error: '',
      instance: null,
      intervals: new Set(),
      timeouts: new Set(),
      disposers: new Set(),
      kv,
      localState: {},
    };
    live.set(id, rec);

    const code = await idbGetCode(id);
    if (typeof code !== 'string' || !code.trim()) {
      rec.status = 'error';
      rec.error = 'код модуля не найден в локальном хранилище устройства';
      scheduleRedraw();
      return false;
    }

    const sdk = Object.freeze({
      id,
      manifest: meta.manifest,
      palette: PALETTE,
      getTheme: () => host.getActiveTheme?.() || null,
      ui: Object.freeze({
        textWidth,
        fitText,
        wrapWords,
      }),
      storage: kv,
      get state() {
        return rec.localState;
      },
      setState(patch) {
        if (patch && typeof patch === 'object') {
          rec.localState = { ...rec.localState, ...patch };
          scheduleRedraw();
        }
        return rec.localState;
      },
      redraw: () => scheduleRedraw(),
      notify: (text) => host.showNotice?.(String(text ?? '').slice(0, 140)),
      beep: (opts) => playBeep(opts),
      openPane: ({ newPane = false } = {}) => host.openPluginPane?.(id, { newPane }),
      openModal: (data = {}) => host.openPluginModal?.(id, data),
      closeModal: () => host.closePluginModal?.(id),
      setInterval(fn, ms) {
        if (typeof fn !== 'function') return null;
        const safe = makeErrorBoundary(id, fn);
        const t = setInterval(safe, Math.max(16, Number(ms) || 1000));
        rec.intervals.add(t);
        return t;
      },
      clearInterval(t) {
        rec.intervals.delete(t);
        clearInterval(t);
      },
      setTimeout(fn, ms) {
        if (typeof fn !== 'function') return null;
        const safe = makeErrorBoundary(id, () => {
          rec.timeouts.delete(t);
          fn();
        });
        const t = setTimeout(safe, Math.max(0, Number(ms) || 0));
        rec.timeouts.add(t);
        return t;
      },
      clearTimeout(t) {
        rec.timeouts.delete(t);
        clearTimeout(t);
      },
      onDispose(fn) {
        if (typeof fn === 'function') rec.disposers.add(fn);
      },
      chat: Object.freeze({
        getActiveSession: () => host.getActiveChatSnapshot?.()?.session || null,
        getMessages: () => host.getActiveChatSnapshot?.()?.messages || [],
        insertIntoComposer: (text, opts) => host.insertIntoComposer?.(String(text ?? ''), opts),
        sendToSelfChat: (text) => host.sendToSelfChat?.(String(text ?? '')),
        copyText: (text) => host.copyText?.(String(text ?? '')),
      }),
    });

    try {
      const mod = await importEsModuleSource(code, id, meta.version);
      if (live.get(id) !== rec) return false;
      const entry = mod?.default;
      const instance = typeof entry === 'function' ? await entry(sdk) : entry;
      if (!instance || typeof instance !== 'object') {
        throw new Error('export default должен возвращать объект с методами плагина');
      }
      rec.instance = instance;
      rec.status = 'ready';
      rec.error = '';
      if (typeof instance.mount === 'function') {
        await instance.mount(sdk);
      }
      scheduleRedraw();
      return true;
    } catch (err) {
      rec.status = 'error';
      rec.error = String(err?.message || err || 'ошибка загрузки модуля');
      scheduleRedraw();
      return false;
    }
  }

  function bootFromLocalDevice() {
    installed.clear();
    for (const item of readIndexFromStorage()) {
      installed.set(item.id, {
        ...item,
        enabled: item.enabled !== false,
        pinSidebar: Boolean(item.pinSidebar ?? item.manifest?.surfaces?.sidebar),
      });
    }
    for (const item of installed.values()) {
      if (item.enabled) {
        void activatePlugin(item.id);
      }
    }
  }

  async function refreshCatalog({ silent = false } = {}) {
    if (!silent) {
      state.catalogLoading = true;
      state.catalogError = '';
      scheduleRedraw();
    }
    try {
      const res = await host.api('/app/api/plugins');
      state.catalog = Array.isArray(res?.plugins) ? res.plugins : [];
      state.catalogError = '';
    } catch (err) {
      state.catalogError = err?.message || 'не удалось загрузить каталог плагинов';
    } finally {
      state.catalogLoading = false;
      scheduleRedraw();
    }
  }

  async function installFromCatalog(pluginId) {
    const id = String(pluginId || '').trim();
    if (!id || state.installingId) return false;
    state.installingId = id;
    scheduleRedraw();
    try {
      const res = await host.api(`/app/api/plugins/bundle?id=${encodeURIComponent(id)}&install=1`);
      const bundle = res?.plugin;
      if (!bundle?.code || !bundle?.manifest) {
        throw new Error('сервер вернул неполный пакет плагина');
      }
      const check = validatePluginSource(bundle.code);
      if (!check.ok || !check.manifest) {
        throw new Error(check.errors[0] || 'модуль не прошёл локальную проверку');
      }
      const saved = await idbPutCode(bundle.id, bundle.code);
      if (!saved) throw new Error('не удалось сохранить модуль на устройстве');

      const prev = installed.get(bundle.id);
      installed.set(bundle.id, {
        id: bundle.id,
        manifest: check.manifest,
        version: bundle.version || check.manifest.version,
        authorName: bundle.authorName || 'друг',
        sha256: bundle.sha256 || '',
        sizeBytes: bundle.sizeBytes || check.sizeBytes,
        installedAt: prev?.installedAt || Date.now(),
        updatedAt: Date.now(),
        enabled: true,
        pinSidebar: prev ? Boolean(prev.pinSidebar) : Boolean(check.manifest.surfaces?.sidebar),
        isLocalDraft: false,
      });
      persistInstalledIndex();
      await activatePlugin(bundle.id);
      // Update download count in catalog view
      void refreshCatalog({ silent: true });
      host.showNotice?.(
        prev
          ? `плагин «${check.manifest.name}» обновлён до v${check.manifest.version}`
          : `плагин «${check.manifest.name}» установлен на устройство`
      );
      return true;
    } catch (err) {
      host.showNotice?.('ошибка установки: ' + (err?.message || err));
      return false;
    } finally {
      state.installingId = '';
      scheduleRedraw();
    }
  }

  async function installLocalDraft(code, { openAfter = true } = {}) {
    const check = validatePluginSource(code);
    state.studioValidation = check;
    if (!check.ok || !check.manifest) {
      scheduleRedraw();
      host.showNotice?.(check.errors[0] || 'исправь ошибки правил перед запуском');
      return false;
    }
    const id = check.manifest.id;
    const saved = await idbPutCode(id, code);
    if (!saved) {
      host.showNotice?.('не удалось сохранить черновик на устройстве');
      return false;
    }
    const prev = installed.get(id);
    installed.set(id, {
      id,
      manifest: check.manifest,
      version: check.manifest.version,
      authorName: 'локальный черновик',
      sha256: '',
      sizeBytes: check.sizeBytes,
      installedAt: prev?.installedAt || Date.now(),
      updatedAt: Date.now(),
      enabled: true,
      pinSidebar: prev ? Boolean(prev.pinSidebar) : Boolean(check.manifest.surfaces?.sidebar),
      isLocalDraft: true,
    });
    persistInstalledIndex();
    const ok = await activatePlugin(id);
    if (ok && openAfter && check.manifest.surfaces?.pane !== false) {
      host.openPluginPane?.(id, { newPane: false });
    }
    host.showNotice?.(`черновик «${check.manifest.name}» запущен локально`);
    scheduleRedraw();
    return ok;
  }

  async function validateInStudio(code = state.studioCode) {
    const localCheck = validatePluginSource(code);
    state.studioValidation = localCheck;
    scheduleRedraw();
    if (!localCheck.ok) return localCheck;
    state.validating = true;
    scheduleRedraw();
    try {
      const res = await host.api('/app/api/plugins/validate', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
      if (res?.validation) state.studioValidation = res.validation;
    } catch {
      // keep localCheck if offline
    } finally {
      state.validating = false;
      scheduleRedraw();
    }
    return state.studioValidation;
  }

  async function publishFromStudio(code = state.studioCode) {
    if (state.publishing) return false;
    const localCheck = validatePluginSource(code);
    state.studioValidation = localCheck;
    if (!localCheck.ok) {
      scheduleRedraw();
      host.showNotice?.(localCheck.errors[0] || 'код не прошёл проверку правил');
      return false;
    }
    state.publishing = true;
    scheduleRedraw();
    try {
      const res = await host.api('/app/api/plugins/publish', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
      const published = res?.plugin;
      if (published?.id) {
        await idbPutCode(published.id, code);
        const prev = installed.get(published.id);
        installed.set(published.id, {
          id: published.id,
          manifest: published.manifest,
          version: published.version,
          authorName: published.authorName,
          sha256: published.sha256 || '',
          sizeBytes: published.sizeBytes || localCheck.sizeBytes,
          installedAt: prev?.installedAt || Date.now(),
          updatedAt: Date.now(),
          enabled: true,
          pinSidebar: prev ? Boolean(prev.pinSidebar) : Boolean(published.manifest?.surfaces?.sidebar),
          isLocalDraft: false,
        });
        persistInstalledIndex();
        await activatePlugin(published.id);
      }
      await refreshCatalog({ silent: true });
      state.tab = 'catalog';
      host.showNotice?.(
        res?.isUpdate
          ? `обновление «${published?.name}» v${published?.version} выложено на площадку`
          : `плагин «${published?.name}» опубликован на площадке друзей`
      );
      return true;
    } catch (err) {
      host.showNotice?.('ошибка публикации: ' + (err?.message || err));
      void validateInStudio(code);
      return false;
    } finally {
      state.publishing = false;
      scheduleRedraw();
    }
  }

  async function deleteFromCatalog(pluginId) {
    const id = String(pluginId || '').trim();
    if (!id) return false;
    try {
      await host.api('/app/api/plugins/delete', {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
      state.catalog = state.catalog.filter((p) => p.id !== id);
      host.showNotice?.(`плагин «${id}» удалён с общей площадки`);
      scheduleRedraw();
      return true;
    } catch (err) {
      host.showNotice?.('ошибка удаления: ' + (err?.message || err));
      return false;
    }
  }

  async function setPluginEnabled(pluginId, enabled) {
    const item = installed.get(pluginId);
    if (!item) return;
    item.enabled = Boolean(enabled);
    persistInstalledIndex();
    if (item.enabled) await activatePlugin(pluginId);
    else disposeLivePlugin(pluginId);
    scheduleRedraw();
  }

  function togglePinSidebar(pluginId) {
    const item = installed.get(pluginId);
    if (!item) return;
    item.pinSidebar = !item.pinSidebar;
    persistInstalledIndex();
    scheduleRedraw();
  }

  function clearPluginData(pluginId) {
    createPluginKvStorage(pluginId).clear();
    const rec = live.get(pluginId);
    if (rec) rec.kv.clear();
    if (installed.get(pluginId)?.enabled) {
      void activatePlugin(pluginId);
    }
    host.showNotice?.('локальные данные плагина очищены');
    scheduleRedraw();
  }

  async function uninstallFromDevice(pluginId) {
    const item = installed.get(pluginId);
    if (!item) return;
    disposeLivePlugin(pluginId);
    installed.delete(pluginId);
    persistInstalledIndex();
    await idbDeleteCode(pluginId);
    host.onPluginUninstalled?.(pluginId);
    host.showNotice?.(`плагин «${item.manifest?.name || pluginId}» удалён с этого устройства`);
    scheduleRedraw();
  }

  async function getPluginSource(pluginId) {
    const localCode = await idbGetCode(pluginId);
    if (typeof localCode === 'string' && localCode) {
      const localMeta = installed.get(pluginId);
      return {
        id: pluginId,
        name: localMeta?.manifest?.name || pluginId,
        version: localMeta?.version || '1.0.0',
        authorName: localMeta?.authorName || '',
        code: localCode,
      };
    }
    const res = await host.api(`/app/api/plugins/bundle?id=${encodeURIComponent(pluginId)}&install=0`);
    return res?.plugin || null;
  }

  function listInstalled() {
    return [...installed.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function getInstalled(id) {
    return installed.get(id) || null;
  }

  function getLive(id) {
    return live.get(id) || null;
  }

  function hasUpdateInCatalog(id) {
    const inst = installed.get(id);
    if (!inst || inst.isLocalDraft) return null;
    const cat = state.catalog.find((c) => c.id === id);
    if (!cat) return null;
    return comparePluginSemver(cat.version, inst.version) > 0 ? cat : null;
  }

  function countUpdatesAvailable() {
    let n = 0;
    for (const inst of installed.values()) {
      if (hasUpdateInCatalog(inst.id)) n++;
    }
    return n;
  }

  function getSidebarPinnedPlugins() {
    return listInstalled().filter((p) => p.enabled && p.pinSidebar && p.manifest?.surfaces?.pane !== false);
  }

  function getEnabledChatActions() {
    const out = [];
    for (const p of listInstalled()) {
      if (!p.enabled) continue;
      const action = p.manifest?.surfaces?.chatAction;
      const rec = live.get(p.id);
      if (action?.label && typeof rec?.instance?.onChatAction === 'function') {
        out.push({
          pluginId: p.id,
          pluginName: p.manifest.name,
          label: action.label,
          trigger: () => {
            const snap = host.getActiveChatSnapshot?.() || { session: null, messages: [] };
            makeErrorBoundary(p.id, rec.instance.onChatAction.bind(rec.instance))(snap);
          },
        });
      }
    }
    return out;
  }

  function renderPluginPaneBody(pluginId, { paneId, active, offsetX, offsetY, width, height }) {
    const meta = installed.get(pluginId);
    const rec = live.get(pluginId);
    if (!meta) {
      return {
        title: pluginId || 'плагин',
        headerActions: [],
        error: 'плагин не установлен на этом устройстве',
        items: [],
      };
    }
    if (!meta.enabled) {
      return {
        title: meta.manifest.name,
        headerActions: [],
        disabled: true,
        items: [],
      };
    }
    if (!rec || rec.status === 'loading') {
      return {
        title: meta.manifest.name,
        headerActions: [],
        loading: true,
        items: [],
      };
    }
    if (rec.error || rec.status === 'error') {
      return {
        title: meta.manifest.name,
        headerActions: [],
        error: rec.error || 'ошибка выполнения плагина',
        items: [],
      };
    }
    if (typeof rec.instance?.renderPane !== 'function') {
      return {
        title: meta.manifest.name,
        headerActions: [],
        error: 'плагин не реализует renderPane(ctx)',
        items: [],
      };
    }

    const wrapCallback = (fn) => makeErrorBoundary(pluginId, fn);
    try {
      const built = rec.instance.renderPane({
        width,
        height,
        paneId,
        active,
        PALETTE,
        theme: host.getActiveTheme?.() || null,
      });
      const rawItems = Array.isArray(built) ? built : built?.items || [];
      const fontFamily = host.getActiveFont?.()?.family || 'IBM Plex Mono';
      const items = sanitizePluginFrameItems(rawItems, {
        pluginId,
        paneKey: String(paneId),
        offsetX,
        offsetY,
        maxW: width,
        maxH: height,
        PALETTE,
        fontFamily,
        wrapCallback,
      });
      const headerActions = Array.isArray(built?.headerActions)
        ? built.headerActions
            .filter((a) => a && typeof a.text === 'string')
            .slice(0, 3)
            .map((a, idx) => {
              const inner = a.text.trim().replace(/^[([]+|[)\]]+$/g, '').trim() || 'действие';
              return {
                id: `plg-hdr-${paneId}-${pluginId}-${a.id || idx}`,
                text: `[${inner}]`,
                onActivate: typeof a.onActivate === 'function' ? wrapCallback(a.onActivate) : undefined,
              };
            })
        : [];
      return {
        title: meta.manifest.name,
        headerActions,
        items,
      };
    } catch (err) {
      recordRuntimeError(pluginId, err);
      return {
        title: meta.manifest.name,
        headerActions: [],
        error: String(err?.message || err),
        items: [],
      };
    }
  }

  function renderPluginModalBody(pluginId, modalData, { offsetX, offsetY, width, height, close }) {
    const meta = installed.get(pluginId);
    const rec = live.get(pluginId);
    if (!meta || !rec?.instance || typeof rec.instance.renderModal !== 'function') {
      return {
        title: meta?.manifest?.name || 'плагин',
        error: 'модальное окно плагина недоступно',
        items: [],
      };
    }
    const wrapCallback = (fn) => makeErrorBoundary(pluginId, fn);
    try {
      const built = rec.instance.renderModal({
        width,
        height,
        data: modalData,
        PALETTE,
        close,
      });
      const rawItems = Array.isArray(built) ? built : built?.items || [];
      const fontFamily = host.getActiveFont?.()?.family || 'IBM Plex Mono';
      const items = sanitizePluginFrameItems(rawItems, {
        pluginId,
        paneKey: 'modal',
        offsetX,
        offsetY,
        maxW: width,
        maxH: height,
        PALETTE,
        fontFamily,
        wrapCallback,
      });
      return {
        title: typeof built?.title === 'string' && built.title ? built.title : meta.manifest.name,
        items,
      };
    } catch (err) {
      recordRuntimeError(pluginId, err);
      return {
        title: meta.manifest.name,
        error: String(err?.message || err),
        items: [],
      };
    }
  }

  return {
    state,
    bootFromLocalDevice,
    refreshCatalog,
    installFromCatalog,
    installLocalDraft,
    validateInStudio,
    publishFromStudio,
    deleteFromCatalog,
    setPluginEnabled,
    togglePinSidebar,
    clearPluginData,
    uninstallFromDevice,
    activatePlugin,
    getPluginSource,
    listInstalled,
    getInstalled,
    getLive,
    hasUpdateInCatalog,
    countUpdatesAvailable,
    getSidebarPinnedPlugins,
    getEnabledChatActions,
    renderPluginPaneBody,
    renderPluginModalBody,
  };
}
