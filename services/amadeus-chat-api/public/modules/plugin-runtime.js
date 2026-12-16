// Device-local unrestricted JS plugin loader & catalog client for Amadeus.
// Each device stores its own installed JS modules in IndexedDB (with localStorage fallback)
// and runs them directly via native ES module dynamic import().

import { runIsolated } from './plugin-isolated.js?v=llm1';
import { attachPluginSidebarRows } from './sidebar-navigation.js';
import { createPluginMcp } from './plugin-mcp.js?v=2.6.0-native1';
import { pluginServices } from './plugin-services.js?v=noaccess1';
import {
  checkPluginRequirements,
  detectClientEnv,
  matchNativeBinaryForPlatform,
  needsReapproval,
  parsePluginManifest,
  serializeManifestMeta,
} from './plugin-manifest.js?v=llm1';

const INDEX_STORAGE_KEY = 'amadeus.devicePlugins.v2';
const CODE_FALLBACK_PREFIX = 'amadeus.devicePluginCode.v2.';
const AGENTS_FALLBACK_PREFIX = 'amadeus.devicePluginAgents.v2.';
const KV_STORAGE_PREFIX = 'amadeus.pluginKv.v2.';
const IDB_NAME = 'amadeus_device_plugins_v2';
const IDB_STORE = 'modules';

function openModulesDb() {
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

async function readLocalAgentsMd(id) {
  const db = await openModulesDb();
  if (db) {
    const found = await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(id);
        req.onsuccess = () => resolve(typeof req.result?.agentsMd === 'string' ? req.result.agentsMd : '');
        req.onerror = () => resolve('');
      } catch {
        resolve('');
      }
    });
    db.close?.();
    if (found) return found;
  }
  try {
    return localStorage.getItem(AGENTS_FALLBACK_PREFIX + id) || '';
  } catch {
    return '';
  }
}

async function saveLocalCode(id, code, agentsMd = undefined) {
  const resolvedAgentsMd =
    typeof agentsMd === 'string' ? agentsMd : await readLocalAgentsMd(id);
  const db = await openModulesDb();
  if (db) {
    const ok = await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put({ id, code, ...(resolvedAgentsMd ? { agentsMd: resolvedAgentsMd } : {}) });
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
    db.close?.();
    if (ok) {
      try { localStorage.removeItem(CODE_FALLBACK_PREFIX + id); localStorage.removeItem(AGENTS_FALLBACK_PREFIX + id); } catch {}
      return true;
    }
  }
  try {
    localStorage.setItem(CODE_FALLBACK_PREFIX + id, code);
    if (resolvedAgentsMd) localStorage.setItem(AGENTS_FALLBACK_PREFIX + id, resolvedAgentsMd);
    else localStorage.removeItem(AGENTS_FALLBACK_PREFIX + id);
    return true;
  } catch {
    return false;
  }
}

async function readLocalCode(id) {
  const db = await openModulesDb();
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

async function deleteLocalCode(id) {
  try { localStorage.removeItem(CODE_FALLBACK_PREFIX + id); localStorage.removeItem(AGENTS_FALLBACK_PREFIX + id); } catch {}
  const db = await openModulesDb();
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

function readIndex() {
  try {
    const raw = localStorage.getItem(INDEX_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x) => x && typeof x.id === 'string' && typeof x.name === 'string')
      : [];
  } catch {
    return [];
  }
}

function writeIndex(list) {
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

async function dynamicImportSource(code, id, nonce) {
  const source =
    rewritePluginImports(code) + `\n//# sourceURL=amadeus-plugin://${id}.${nonce}.mjs\n`;
  if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const blob = new Blob([source], { type: 'text/javascript' });
    const url = URL.createObjectURL(blob);
    try {
      return await import(/* @vite-ignore */ url);
    } catch (blobErr) {
      try {
        return await import(/* @vite-ignore */ `data:text/javascript;base64,${encodeBase64Utf8(source)}`);
      } catch {
        throw blobErr;
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return import(/* @vite-ignore */ `data:text/javascript;base64,${encodeBase64Utf8(source)}`);
}

function createPluginStorage(pluginId) {
  const key = KV_STORAGE_PREFIX + pluginId;
  const readMap = () => {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const writeMap = (next) => {
    localStorage.setItem(key, JSON.stringify(next));
  };
  return {
    get(k, fallback = null) {
      const m = readMap();
      return Object.hasOwn(m, String(k)) ? m[String(k)] : fallback;
    },
    set(k, v) {
      const m = readMap();
      m[String(k)] = v;
      writeMap(m);
      return v;
    },
    remove(k) {
      const m = readMap();
      delete m[String(k)];
      writeMap(m);
    },
    clear() {
      try { localStorage.removeItem(key); } catch {}
    },
  };
}

export function createPluginRuntime(host) {
  /** @type {Map<string, { id: string, name: string, description: string, authorName: string, sha256: string, updatedAt: number, enabled: boolean }>} */
  const installed = new Map();
  /** @type {Map<string, { cleanups: Set<Function>, drawHooks: Set<Function> }>} */
  const active = new Map();
  let importNonce = 1;
  let inDrawHooks = false;
  const issues = new Map();

  const state = {
    catalog: [],
    drafts: [],
    catalogLoading: false,
    catalogReady: false,
    changingId: '',
    installingId: '',
    updatingAll: false,
  };

  function persistIndex() {
    writeIndex([...installed.values()]);
  }

  function teardownPlugin(id) {
    const rec = active.get(id);
    if (!rec) return;
    active.delete(id);
    rec.drawHooks.clear();
    rec.sidebar = null;
    for (const fn of [...rec.cleanups].reverse()) {
      try {
        fn();
      } catch (err) {
        console.error(`[amadeus plugin:${id}] cleanup error:`, err);
      }
    }
    rec.cleanups.clear();
  }

  const liveHostProxy = new Proxy(
    {},
    {
      get(_, prop) {
        const ctx = host.getHostContext();
        return ctx ? ctx[prop] : undefined;
      },
      has(_, prop) {
        const ctx = host.getHostContext();
        return Boolean(ctx && prop in ctx);
      },
      ownKeys() {
        const ctx = host.getHostContext();
        return ctx ? Reflect.ownKeys(ctx) : [];
      },
      getOwnPropertyDescriptor(_, prop) {
        const ctx = host.getHostContext();
        if (!ctx || !(prop in ctx)) return undefined;
        return { configurable: true, enumerable: true, value: ctx[prop] };
      },
    }
  );

  function buildClientEnv({ excludeId = '', bootMode = false } = {}) {
    const raw = host.getClientEnv?.() || {};
    const installedIds = new Set();
    const enabledIds = new Set();
    for (const [pid, item] of installed) {
      if (pid === excludeId) continue;
      installedIds.add(pid);
      const isActive = Boolean(active.get(pid)?.ready);
      const willBoot = bootMode && item.enabled && !issues.has(pid);
      if (isActive || willBoot) enabledIds.add(pid);
    }
    return {
      ...detectClientEnv({
        platform: raw.platform || '',
        desktopVersion: raw.desktopVersion || '',
        installedIds,
        enabledIds,
      }),
      arch: String(raw.arch || '').trim().toLowerCase(),
    };
  }

  async function fetchNativeInfo(id, source, manifest) {
    let binaries = manifest?.nativeBinaries && Object.keys(manifest.nativeBinaries).length
      ? manifest.nativeBinaries
      : null;
    let loaded = Boolean(binaries);
    if (!binaries || source === 'local') {
      try {
        const res = await host.api(
          `/app/api/plugins/native/info?id=${encodeURIComponent(id)}&source=${encodeURIComponent(source || 'auto')}`
        );
        if (res && typeof res === 'object' && res.binaries && typeof res.binaries === 'object') {
          binaries = res.binaries;
          loaded = true;
        }
      } catch {
        // Offline or mocked API without native/info route.
      }
    }
    return { binaries: binaries || {}, loaded };
  }

  async function confirmInstallIfNeeded({
    id,
    name,
    authorName,
    icon,
    manifest,
    mode = 'install',
    prevApproved = null,
    source = 'auto',
    interactive = true,
  }) {
    const env = buildClientEnv({ excludeId: id });
    const requirements = checkPluginRequirements(manifest, env);
    let nativeBinary = null;
    let nativeMissing = false;
    if (manifest.requiresNative && env.hasDesktopBridge) {
      const info = await fetchNativeInfo(id, source, manifest);
      nativeBinary = matchNativeBinaryForPlatform(info.binaries, env.platform, env.arch);
      if (info.loaded && !nativeBinary) nativeMissing = true;
    }
    const reapproval = needsReapproval(prevApproved, manifest, nativeBinary?.sha256 || '');
    const needsModal = mode === 'install' || !requirements.ok || nativeMissing || reapproval.needed;

    if (!host.requestPluginInstall) {
      if (!requirements.ok) {
        return { accepted: false, requirements, nativeBinary, nativeMissing, reapproval };
      }
      return {
        accepted: true,
        requirements,
        nativeBinary,
        nativeMissing,
        reapproval,
        approved: prevApproved || null,
      };
    }

    if (!needsModal) {
      return {
        accepted: true,
        requirements,
        nativeBinary,
        nativeMissing,
        reapproval,
        approved: prevApproved,
      };
    }

    if (!interactive) {
      return {
        accepted: false,
        deferred: true,
        requirements,
        nativeBinary,
        nativeMissing,
        reapproval,
      };
    }

    const accepted = await host.requestPluginInstall({
      id,
      name,
      authorName,
      icon,
      mode,
      manifest,
      requirements,
      addedPermissions: reapproval.addedPermissions,
      nativeBinary,
      nativeMissing,
    });
    if (!accepted || !requirements.ok || nativeMissing) {
      return { accepted: false, requirements, nativeBinary, nativeMissing, reapproval };
    }
    return {
      accepted: true,
      requirements,
      nativeBinary,
      nativeMissing,
      reapproval,
      approved: {
        permissions: [...manifest.permissions],
        nativeSha256: nativeBinary?.sha256 || prevApproved?.nativeSha256 || '',
        approvedAt: Date.now(),
      },
    };
  }

  function hasNotificationProp(obj) {
    return Boolean(
      obj &&
        typeof obj === 'object' &&
        (Object.hasOwn(obj, 'notifications') || Object.hasOwn(obj, 'dots') || Object.hasOwn(obj, 'badge'))
    );
  }

  function createPluginSidebar(pluginId, rec) {
    const entry = { spec: null, overrideNotifications: undefined };
    rec.sidebar = entry;
    const redraw = () => {
      if (!inDrawHooks && active.get(pluginId) === rec) host.draw?.();
    };
    const clearRow = () => {
      if (active.get(pluginId) !== rec) return;
      entry.spec = null;
      entry.overrideNotifications = undefined;
      redraw();
    };
    return Object.freeze({
      setRow(specOrFn) {
        if (active.get(pluginId) !== rec) return () => {};
        if (specOrFn === null || specOrFn === undefined || specOrFn === false) {
          clearRow();
          return () => {};
        }
        if (typeof specOrFn !== 'function' && typeof specOrFn !== 'object') {
          throw new TypeError('amadeus.sidebar.setRow ожидает объект, массив кнопок или функцию');
        }
        entry.spec = specOrFn;
        if (typeof specOrFn !== 'function' && hasNotificationProp(specOrFn)) {
          entry.overrideNotifications = undefined;
        }
        redraw();
        return () => {
          if (entry.spec === specOrFn) clearRow();
        };
      },
      setNotifications(dots) {
        if (active.get(pluginId) !== rec) return;
        entry.overrideNotifications = dots;
        redraw();
      },
      clearRow,
    });
  }

  function buildPluginHandle(meta, rec) {
    const storage = createPluginStorage(meta.id);
    const manifest = rec.manifest || null;
    const enforcedPermissions = manifest && !manifest.legacy ? new Set(manifest.permissions) : null;
    const approvedPermissions =
      meta.approved && Array.isArray(meta.approved.permissions) ? new Set(meta.approved.permissions) : null;
    const rawMcp = createPluginMcp(meta.id, host, rec);
    const mcp = enforcedPermissions && !enforcedPermissions.has('mcp')
      ? Object.freeze({
          async register() {
            throw new Error('нет разрешения плагина: mcp');
          },
        })
      : rawMcp;
    const own = {
      id: meta.id,
      name: meta.name,
      storage,
      ...pluginServices(meta.id, host, rec.cleanups, rec.managed, { enforcedPermissions, approvedPermissions }),
      sidebar: createPluginSidebar(meta.id, rec),
      mcp,
      onCleanup(fn) {
        if (typeof fn === 'function') rec.cleanups.add(fn);
        return () => rec.cleanups.delete(fn);
      },
      onDraw(fn) {
        if (typeof fn !== 'function') return () => {};
        rec.drawHooks.add(fn);
        return () => rec.drawHooks.delete(fn);
      },
      addStyle(cssText) {
        if (typeof document === 'undefined') return null;
        const el = document.createElement('style');
        el.dataset.amadeusPlugin = meta.id;
        el.textContent = String(cssText ?? '');
        document.head.appendChild(el);
        rec.cleanups.add(() => el.remove());
        return el;
      },
      mountDom(el, parent = typeof document !== 'undefined' ? document.body : null) {
        if (!el || !parent) return el;
        parent.appendChild(el);
        rec.cleanups.add(() => el.remove());
        return el;
      },
      setInterval(fn, ms) {
        const t = setInterval(fn, ms);
        rec.cleanups.add(() => clearInterval(t));
        return t;
      },
      setTimeout(fn, ms) {
        const t = setTimeout(fn, ms);
        rec.cleanups.add(() => clearTimeout(t));
        return t;
      },
      addEventListener(target, type, listener, options) {
        if (!target?.addEventListener) return () => {};
        if (type === 'amadeus:open-plugin-settings') rec.hasSettings = true;
        target.addEventListener(type, listener, options);
        const off = () => target.removeEventListener(type, listener, options);
        rec.cleanups.add(off);
        return off;
      },
    };
    return new Proxy(own, {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        const ctx = host.getHostContext();
        return ctx ? ctx[prop] : undefined;
      },
      has(target, prop) {
        if (Reflect.has(target, prop)) return true;
        const ctx = host.getHostContext();
        return Boolean(ctx && prop in ctx);
      },
      ownKeys(target) {
        const ctx = host.getHostContext();
        const keys = new Set([...Reflect.ownKeys(target), ...(ctx ? Reflect.ownKeys(ctx) : [])]);
        return [...keys];
      },
      getOwnPropertyDescriptor(target, prop) {
        if (Reflect.has(target, prop)) return Object.getOwnPropertyDescriptor(target, prop);
        const ctx = host.getHostContext();
        if (!ctx || !(prop in ctx)) return undefined;
        return { configurable: true, enumerable: true, value: ctx[prop] };
      },
    });
  }

  function failActivation(id, rec, message, setup = false) {
    if (active.get(id) !== rec) return false;
    teardownPlugin(id);
    issues.set(id, { message, setup });
    host.draw();
    return false;
  }

  async function prepareNative(id, rec, interactive, { approvedHash = '', source = 'auto' } = {}) {
    const bridge = globalThis.window?.go?.main?.App;
    if (!bridge?.PluginStartManaged && !bridge?.PluginInstallManaged) {
      return failActivation(id, rec, bridge?.PluginConnect
        ? 'для установки программы обнови Amadeus до 2.6.0'
        : 'требуется Amadeus для компьютера', true);
    }
    let token = '';
    if (bridge?.PluginInstallManaged && /^[a-f0-9]{64}$/i.test(approvedHash)) {
      token = await bridge.PluginInstallManaged(id, 1, approvedHash.toLowerCase(), source || 'auto');
    } else if (bridge?.PluginStartManaged) {
      token = await bridge.PluginStartManaged(id, 1, interactive);
    }
    if (!token) return failActivation(id, rec, 'установка не завершена · нужна программа ' + id, true);
    let closed = false;
    let timer;
    const close = async () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      await bridge.PluginClose(token);
    };
    if (active.get(id) !== rec) {
      await close();
      return false;
    }
    rec.cleanups.add(() => void close().catch(console.error));
    rec.managed = Object.freeze({
      version: 1,
      async call(method, params = {}) {
        if (closed) throw new Error('программа отключена');
        return JSON.parse(await bridge.PluginCall(token, method, JSON.stringify(params)));
      },
      async close() {
        await close();
        failActivation(id, rec, 'программа отключена', true);
      },
    });
    // Check the protocol before even the original, lazy localhost worker can register its MCP.
    if (id === 'localhost' && !Array.isArray(await rec.managed.call('list_pages', { key: '0'.repeat(32) }))) {
      throw new Error('программа localhost не ответила');
    }
    if (active.get(id) !== rec) return false;
    timer = setInterval(async () => {
      if (!await bridge.PluginRunning(token).catch(() => false)) {
        failActivation(id, rec, 'программа остановлена', true);
      }
    }, 5000);
    return true;
  }

  async function runPlugin(id, interactive = false, { bootMode = false, approvedNativeHash = '', nativeSource = 'auto' } = {}) {
    const meta = installed.get(id);
    teardownPlugin(id);
    if (!meta || !meta.enabled) {
      host.draw();
      return false;
    }
    const rec = { cleanups: new Set(), drawHooks: new Set(), ready: false };
    active.set(id, rec);
    issues.delete(id);
    host.draw();
    try {
      const code = await readLocalCode(id);
      if (active.get(id) !== rec) return false;
      if (typeof code !== 'string' || !code.trim()) throw new Error('код плагина не найден');
      const manifest = parsePluginManifest(code, {
        id,
        icon: meta.icon || undefined,
        nativeBinaries: meta.manifest?.nativeBinaries,
      });
      rec.manifest = manifest;
      meta.manifest = serializeManifestMeta(manifest);
      if (manifest.icon && !meta.icon) meta.icon = manifest.icon;
      const env = buildClientEnv({ excludeId: id, bootMode });
      const reqCheck = checkPluginRequirements(manifest, env);
      if (!reqCheck.ok) {
        return failActivation(id, rec, reqCheck.reasons[0] || 'не выполнены требования плагина', true);
      }
      rec.requiresNative = Boolean(manifest.requiresNative);
      const effectiveSource = nativeSource !== 'auto' ? nativeSource : meta.localDraft ? 'local' : 'auto';
      const effectiveHash = approvedNativeHash || meta.approved?.nativeSha256 || '';
      if (rec.requiresNative && !await prepareNative(id, rec, interactive, { approvedHash: effectiveHash, source: effectiveSource })) {
        return false;
      }
      if (active.get(id) !== rec) return false;
      const handle = buildPluginHandle(meta, rec);
      if (typeof window !== 'undefined') window.Amadeus = liveHostProxy;
      if (manifest.isolated) {
        await runIsolated(code, handle, rec.cleanups);
      } else {
        const mod = await dynamicImportSource(code, id, importNonce++);
        if (active.get(id) !== rec) return false;
        const entry = typeof mod?.default === 'function' ? mod.default : mod?.mount;
        const result = typeof entry === 'function' ? await entry(handle) : null;
        if (typeof result === 'function') rec.cleanups.add(result);
        else if (result && typeof result === 'object') {
          if (typeof result.unmount === 'function') rec.cleanups.add(() => result.unmount());
          else if (typeof result.dispose === 'function') rec.cleanups.add(() => result.dispose());
          else if (typeof result.cleanup === 'function') rec.cleanups.add(() => result.cleanup());
        }
      }
      if (active.get(id) !== rec) return false;
      rec.ready = true;
      host.draw();
      return true;
    } catch (err) {
      if (active.get(id) !== rec) return false;
      const message = String(err?.message || err).slice(0, 200);
      host.showNotice?.(`ошибка плагина ${meta.name}: ${message}`);
      return failActivation(id, rec, message, rec.requiresNative);
    }
  }

  function collectSidebarRows(items, screenInfo) {
    const ctx = host.getHostContext?.() || null;
    const sessions = Array.isArray(items) ? items.find(it => it?.id === 'scroll-sessions') : null;
    const availWidth = sessions ? Math.max(3, (sessions.width || 0) - 3) : 30;
    const rowCtx = {
      width: availWidth,
      cols: Number(screenInfo?.cols || 0),
      rows: Number(screenInfo?.rows || 0),
      palette: ctx?.PALETTE,
      activePane: ctx?.state,
    };
    const out = [];
    for (const [id, rec] of active) {
      const entry = rec.sidebar;
      if (!entry || entry.spec == null) continue;
      try {
        const raw = typeof entry.spec === 'function' ? entry.spec(rowCtx) : entry.spec;
        if (!raw || typeof raw !== 'object') continue;
        const resolved = Array.isArray(raw) ? { buttons: raw } : { ...raw };
        resolved.pluginId = id;
        if (entry.overrideNotifications !== undefined) {
          if (typeof entry.spec !== 'function' || !hasNotificationProp(raw)) {
            resolved.notifications = entry.overrideNotifications;
          }
        }
        out.push(resolved);
      } catch (err) {
        console.error(`[amadeus plugin:${id}] sidebar row error:`, err);
      }
    }
    return out;
  }

  function runDrawHooks(items, screenInfo) {
    inDrawHooks = true;
    try {
      runActiveDrawHooks(items, screenInfo);
      attachPluginSidebarRows(items, collectSidebarRows(items, screenInfo));
    } finally {
      inDrawHooks = false;
    }
  }

  function runActiveDrawHooks(items, screenInfo) {
    for (const [id, rec] of active) {
      for (const hook of rec.drawHooks) {
        try {
          hook(items, screenInfo);
        } catch (err) {
          console.error(`[amadeus plugin:${id}] draw hook error:`, err);
        }
      }
    }
  }

  function stopAll() {
    installed.clear();
    issues.clear();
    for (const id of [...active.keys()]) teardownPlugin(id);
  }

  function bootFromLocalDevice() {
    stopAll();
    state.catalog = [];
    state.drafts = [];
    state.catalogReady = false;
    if (typeof window !== 'undefined') {
      window.Amadeus = liveHostProxy;
    }
    installed.clear();
    for (const item of readIndex()) {
      installed.set(item.id, {
        id: item.id,
        name: item.name,
        description: item.description || '',
        icon: item.icon || '',
        manifest: item.manifest || null,
        approved: item.approved || null,
        localDraft: Boolean(item.localDraft),
        authorName: item.authorName || '',
        sha256: item.sha256 || '',
        createdAt: Number(item.createdAt || item.updatedAt || 0),
        updatedAt: Number(item.updatedAt || 0),
        enabled: item.enabled !== false,
      });
    }
    for (const item of installed.values()) {
      if (item.enabled) void runPlugin(item.id, false, { bootMode: true });
    }
  }

  let refreshSeq = 0;
  async function refreshCatalog({ silent = false } = {}) {
    const seq = ++refreshSeq;
    const owner = host.getOwner?.();
    if (!silent) {
      state.catalogLoading = true;
      host.draw();
    }
    try {
      const res = await host.api('/app/api/plugins');
      if (seq !== refreshSeq || owner !== host.getOwner?.() || !Array.isArray(res?.plugins)) return;
      state.catalog = res.plugins;
      state.drafts = Array.isArray(res.drafts) ? res.drafts : [];
      state.catalogReady = true;
    } catch {
      // ignore transient errors
    } finally {
      if (seq === refreshSeq) state.catalogLoading = false;
      host.draw();
    }
  }

  function teardownDependents(stoppedId) {
    for (const [pid, rec] of [...active.entries()]) {
      if (pid === stoppedId) continue;
      if (Array.isArray(rec.manifest?.requires) && rec.manifest.requires.includes(stoppedId)) {
        teardownPlugin(pid);
        issues.set(pid, { message: `требуется включить плагин ${stoppedId}`, setup: true });
        host.onPluginDeactivated?.(pid);
      }
    }
  }

  async function applyBundleLocally(
    bundle,
    { enabled = true, notify = true, interactive = false, approved = undefined, approvedNativeHash = '' } = {}
  ) {
    if (!bundle?.id || typeof bundle.code !== 'string') return false;
    const prev = installed.get(bundle.id);
    const parsedManifest = parsePluginManifest(bundle.code, {
      id: bundle.id,
      icon: bundle.icon !== undefined ? bundle.icon : bundle.manifest?.icon ?? prev?.icon ?? undefined,
      nativeBinaries: bundle.manifest?.nativeBinaries || prev?.manifest?.nativeBinaries,
    });
    const manifest = serializeManifestMeta(parsedManifest);
    const localDraft = Boolean(bundle.localDraft);
    const source = localDraft ? 'local' : 'auto';
    let effectiveApproved = approved !== undefined ? approved : prev?.approved || null;
    let effectiveNativeHash = approvedNativeHash || effectiveApproved?.nativeSha256 || '';

    if (enabled !== false && approved === undefined && host.requestPluginInstall) {
      const decision = await confirmInstallIfNeeded({
        id: bundle.id,
        name: String(bundle.name || bundle.id),
        authorName: String(bundle.authorName || prev?.authorName || ''),
        icon: manifest?.icon || '',
        manifest,
        mode: prev ? 'update' : 'install',
        prevApproved: prev?.approved || null,
        source,
        interactive,
      });
      if (!decision.accepted) {
        if (decision.deferred) {
          const saved = await saveLocalCode(bundle.id, bundle.code, bundle.agentsMd);
          if (!saved) return false;
          installed.set(bundle.id, {
            id: bundle.id,
            name: String(bundle.name || bundle.id),
            description: bundle.description ?? prev?.description ?? '',
            icon: manifest?.icon || '',
            manifest,
            approved: prev?.approved || null,
            localDraft,
            authorName: String(bundle.authorName || ''),
            sha256: String(bundle.sha256 || ''),
            createdAt: Number(bundle.createdAt || prev?.createdAt || bundle.updatedAt || Date.now()),
            updatedAt: Number(bundle.updatedAt || Date.now()),
            enabled: true,
          });
          persistIndex();
          teardownPlugin(bundle.id);
          const msg = !decision.requirements.ok
            ? decision.requirements.reasons[0]
            : decision.nativeMissing
              ? 'нет сборки нативной программы для этого компьютера'
              : 'нужно подтвердить разрешения в разделе плагины';
          issues.set(bundle.id, { message: msg, setup: true });
          host.draw();
          if (notify) host.showNotice?.('заверши установку в разделе плагины');
          return false;
        }
        return false;
      }
      effectiveApproved = decision.approved;
      effectiveNativeHash = decision.nativeBinary?.sha256 || effectiveApproved?.nativeSha256 || '';
    }

    const saved = await saveLocalCode(bundle.id, bundle.code, bundle.agentsMd);
    if (!saved) {
      host.showNotice?.('не удалось сохранить плагин на устройстве');
      return false;
    }
    const nextMeta = {
      id: bundle.id,
      name: String(bundle.name || bundle.id),
      description: bundle.description ?? prev?.description ?? '',
      icon: manifest?.icon || '',
      manifest,
      approved: effectiveApproved,
      localDraft,
      authorName: String(bundle.authorName || ''),
      sha256: String(bundle.sha256 || ''),
      createdAt: Number(bundle.createdAt || prev?.createdAt || bundle.updatedAt || Date.now()),
      updatedAt: Number(bundle.updatedAt || Date.now()),
      enabled: enabled !== false,
    };
    issues.delete(bundle.id);
    installed.set(bundle.id, nextMeta);
    persistIndex();
    const ok = nextMeta.enabled
      ? await runPlugin(bundle.id, interactive, { approvedNativeHash: effectiveNativeHash, nativeSource: source })
      : (teardownPlugin(bundle.id), teardownDependents(bundle.id), host.draw(), true);
    if (notify && issues.get(bundle.id)?.setup) host.showNotice?.('заверши установку в разделе плагины');
    if (notify && ok) {
      host.showNotice?.(
        nextMeta.enabled ? `плагин «${nextMeta.name}» применён` : `плагин «${nextMeta.name}» выключен`
      );
    }
    return ok;
  }

  async function installFromCatalog(pluginId, { source = 'auto', notify = true, onError = null } = {}) {
    const id = String(pluginId || '').trim().toLowerCase();
    if (!id || state.installingId) return false;
    state.installingId = id;
    host.draw();
    try {
      const prev = installed.get(id);
      const hasCatalog = state.catalog.some((c) => c?.id === id);
      const hasDraft = state.drafts.some((d) => d?.id === id);
      const useDraft =
        source === 'draft' ||
        (source !== 'catalog' && hasDraft && (!hasCatalog || Boolean(prev?.localDraft)));
      const bundleUrl = useDraft
        ? `/app/api/plugins/bundle?id=${encodeURIComponent(id)}&source=draft`
        : `/app/api/plugins/bundle?id=${encodeURIComponent(id)}`;
      const res = await host.api(bundleUrl);
      if (!res?.plugin?.code) throw new Error('модуль не найден');
      const parsedManifest = parsePluginManifest(res.plugin.code, {
        id,
        icon: res.plugin.icon !== undefined ? res.plugin.icon : res.plugin.manifest?.icon,
        nativeBinaries: res.plugin.manifest?.nativeBinaries,
      });
      const manifest = serializeManifestMeta(parsedManifest);
      const decision = await confirmInstallIfNeeded({
        id,
        name: res.plugin.name,
        authorName: res.plugin.authorName || '',
        icon: manifest?.icon || res.plugin.icon || '',
        manifest,
        mode: prev ? 'update' : 'install',
        prevApproved: prev?.approved || null,
        source: useDraft ? 'local' : 'catalog',
        interactive: true,
      });
      if (!decision.accepted) {
        if (!decision.requirements.ok && !host.requestPluginInstall) {
          const reason = decision.requirements.reasons[0] || 'не выполнены требования плагина';
          if (notify) host.showNotice?.(reason);
          else onError?.(reason);
        }
        return false;
      }
      const ok = await applyBundleLocally(
        { ...res.plugin, manifest, localDraft: useDraft },
        {
          enabled: prev ? prev.enabled : true,
          notify: false,
          interactive: true,
          approved: decision.approved,
          approvedNativeHash: decision.nativeBinary?.sha256 || decision.approved?.nativeSha256 || '',
        }
      );
      if (!ok) return false;
      if (notify) {
        host.showNotice?.(prev ? `плагин «${res.plugin.name}» обновлён` : `плагин «${res.plugin.name}» установлен`);
      }
      return true;
    } catch (err) {
      const msg = String(err?.message || err);
      if (notify) host.showNotice?.('ошибка установки: ' + msg);
      else onError?.(msg);
      return false;
    } finally {
      state.installingId = '';
      host.draw();
    }
  }

  function orderUpdatesByDependencies(rows) {
    const byId = new Map(rows.map((r) => [r.id, r]));
    const visited = new Set();
    const visiting = new Set();
    const ordered = [];
    const visit = (row) => {
      if (visited.has(row.id) || visiting.has(row.id)) return;
      visiting.add(row.id);
      const reqs = Array.isArray(row.manifest?.requires) ? row.manifest.requires : [];
      for (const reqId of reqs) {
        const dep = byId.get(reqId);
        if (dep) visit(dep);
      }
      visiting.delete(row.id);
      visited.add(row.id);
      ordered.push(row);
    };
    for (const row of rows) visit(row);
    return ordered;
  }

  async function updateAllInstalled() {
    if (state.updatingAll || state.installingId) return { updated: 0, total: 0, failed: 0 };
    const targets = orderUpdatesByDependencies(getUnifiedList().filter((r) => r.saved && r.hasUpdate));
    if (!targets.length) return { updated: 0, total: 0, failed: 0 };
    state.updatingAll = true;
    host.draw();
    let updated = 0;
    let failed = 0;
    let lastUpdatedName = '';
    let firstError = '';
    try {
      for (const row of targets) {
        const ok = await installFromCatalog(row.id, {
          notify: false,
          onError: (msg) => {
            if (!firstError && msg) firstError = msg;
          },
        });
        if (ok) {
          updated += 1;
          lastUpdatedName = installed.get(row.id)?.name || row.name || row.id;
        } else {
          failed += 1;
        }
      }
      if (updated === 1 && targets.length === 1) {
        host.showNotice?.(`плагин «${lastUpdatedName}» обновлён`);
      } else if (updated > 0 && failed === 0) {
        host.showNotice?.(`обновлено плагинов: ${updated}`);
      } else if (updated > 0 && failed > 0) {
        host.showNotice?.(`обновлено плагинов: ${updated} из ${targets.length}`);
      } else if (firstError) {
        host.showNotice?.('ошибка обновления: ' + firstError);
      }
      return { updated, total: targets.length, failed };
    } finally {
      state.updatingAll = false;
      host.draw();
    }
  }

  async function setEnabled(pluginId, enabled) {
    const item = installed.get(pluginId);
    if (!item) return false;
    const wantEnable = Boolean(enabled);
    if (wantEnable) {
      let approvedNativeHash = item.approved?.nativeSha256 || '';
      const source = item.localDraft ? 'local' : 'auto';
      if (host.requestPluginInstall) {
        const code = await readLocalCode(pluginId);
        if (typeof code === 'string' && code.trim()) {
          const manifest = serializeManifestMeta(parsePluginManifest(code, {
            id: pluginId,
            icon: item.icon || undefined,
            nativeBinaries: item.manifest?.nativeBinaries,
          }));
          const decision = await confirmInstallIfNeeded({
            id: pluginId,
            name: item.name,
            authorName: item.authorName || '',
            icon: manifest?.icon || item.icon || '',
            manifest,
            mode: 'review',
            prevApproved: item.approved || null,
            source,
            interactive: true,
          });
          if (!decision.accepted) return false;
          item.approved = decision.approved;
          approvedNativeHash = decision.nativeBinary?.sha256 || decision.approved?.nativeSha256 || '';
        }
      }
      item.enabled = true;
      persistIndex();
      return runPlugin(pluginId, true, { approvedNativeHash, nativeSource: source });
    }
    item.enabled = false;
    persistIndex();
    issues.delete(pluginId);
    teardownPlugin(pluginId);
    teardownDependents(pluginId);
    host.onPluginDeactivated?.(pluginId);
    host.draw();
    return true;
  }

  async function removeLocal(pluginId, { notify = true } = {}) {
    const item = installed.get(pluginId);
    if (!item) {
      const draft = state.drafts.find((d) => d?.id === pluginId);
      if (!draft) return false;
      state.drafts = state.drafts.filter((d) => d?.id !== pluginId);
      if (host.api && host.getOwner?.()) {
        await host.api('/app/api/plugins/draft/remove', {
          method: 'POST',
          body: JSON.stringify({ owner: host.getOwner(), id: pluginId }),
        }).catch(() => {});
      }
      host.draw();
      if (notify) host.showNotice?.(`черновик «${draft.name}» удалён`);
      return true;
    }
    teardownPlugin(pluginId);
    teardownDependents(pluginId);
    issues.delete(pluginId);
    installed.delete(pluginId);
    persistIndex();
    await deleteLocalCode(pluginId);
    if (item.localDraft) {
      state.drafts = state.drafts.filter((d) => d?.id !== pluginId);
    }
    if (item.localDraft && host.api && host.getOwner?.()) {
      await host.api('/app/api/plugins/draft/remove', {
        method: 'POST',
        body: JSON.stringify({ owner: host.getOwner(), id: pluginId }),
      }).catch(() => {});
    }
    await globalThis.window?.go?.main?.App?.PluginForgetManaged?.(pluginId).catch(() => host.showNotice?.('не удалось удалить программу'));
    host.onPluginDeactivated?.(pluginId);
    host.draw();
    if (notify) host.showNotice?.(`плагин «${item.name}» убран с устройства`);
    return true;
  }

  async function changePublication(row, publish) {
    if (state.changingId || !state.catalogReady) return false;
    const owner = host.getOwner();
    const id = row.id;
    state.changingId = id;
    host.draw();
    try {
      const request = { owner, id };
      if (publish) {
        const meta = installed.get(id);
        if (!meta || !row.localOnly || meta.sha256 !== row.sha256) throw new Error('локальный плагин изменился');
        const code = await readLocalCode(id);
        const agentsMd = await readLocalAgentsMd(id);
        if (installed.get(id) !== meta || !code || owner !== host.getOwner()) {
          throw new Error('локальная версия недоступна');
        }
        Object.assign(request, {
          name: meta.name,
          description: meta.description,
          ...(meta.icon ? { icon: meta.icon } : {}),
          code,
          ...(agentsMd ? { agentsMd } : {}),
          sha256: meta.sha256,
        });
      } else {
        if (!row.canUnpublish) return false;
        request.version = row.version;
      }
      await host.api('/app/api/plugins/' + (publish ? 'publish' : 'unpublish'), {
        method: 'POST', body: JSON.stringify(request),
      });
      if (publish) {
        const cur = installed.get(id);
        if (cur && cur.localDraft) {
          cur.localDraft = false;
          persistIndex();
        }
      }
      host.showNotice?.(publish ? 'плагин опубликован' : 'плагин удалён из общего списка');
      return true;
    } catch (err) {
      host.showNotice?.(err?.message || 'не удалось изменить общий список');
      return false;
    } finally {
      state.changingId = '';
      await refreshCatalog({ silent: true });
    }
  }

  async function handleSseEvent(payload, myClientId) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.action === 'catalog_changed' || payload.action === 'drafts_changed') {
      await refreshCatalog({ silent: true });
      return;
    }
    if (payload.targetClientId && payload.targetClientId !== myClientId) {
      if (
        host.api &&
        ((payload.action === 'apply' && payload.plugin?.localDraft) || payload.action === 'remove_local')
      ) {
        await refreshCatalog({ silent: true });
      }
      return;
    }
    if (payload.action === 'mcp-wake') {
      return active.get(payload.id)?.wakeMcp?.(payload.name);
    }
    if (payload.action === 'apply' && payload.plugin) {
      await applyBundleLocally(payload.plugin, {
        enabled: payload.plugin.enabled !== false,
        notify: true,
      });
      if (payload.plugin.localDraft) {
        const { code: _code, agentsMd: _agentsMd, ...meta } = payload.plugin;
        state.drafts = [meta, ...state.drafts.filter((d) => d?.id !== meta.id)];
      }
      return;
    }
    if (payload.action === 'remove_local' && payload.id) {
      await removeLocal(String(payload.id), { notify: true });
    }
  }

  /**
   * Unified list for the [плагины] screen:
   * Catalog entries first, followed by device-only plugins once the catalog is known.
   */
  function getUnifiedList() {
    const catalogById = new Map();
    for (const c of state.catalog) {
      if (c?.id) catalogById.set(c.id, c);
    }
    const draftById = new Map();
    for (const d of state.drafts) {
      if (d?.id) draftById.set(d.id, d);
    }
    const env = buildClientEnv();

    const rows = [];
    const local = [];
    const seen = new Set();

    const localSorted = [...installed.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    for (const loc of localSorted) {
      seen.add(loc.id);
      const cat = catalogById.get(loc.id) || null;
      const draft = draftById.get(loc.id) || null;
      const remote = !cat ? draft : (loc.localDraft && draft ? draft : cat);
      const hasUpdate = Boolean(
        remote &&
          ((remote.sha256 && loc.sha256 && remote.sha256 !== loc.sha256 && Number(remote.updatedAt || 0) > Number(loc.updatedAt || 0)) ||
            (!loc.sha256 && Number(remote.updatedAt || 0) > Number(loc.updatedAt || 0)))
      );
      const draftUpdate = Boolean(remote && remote === draft && hasUpdate);
      const useRemote = remote && (hasUpdate || remote.sha256 === loc.sha256);
      const localOnly = !cat && state.catalogReady;
      const manifest = useRemote ? (remote.manifest || loc.manifest) : (loc.manifest || remote?.manifest || null);
      const icon = useRemote ? (remote.icon || remote.manifest?.icon || loc.icon || '') : (loc.icon || remote?.icon || '');
      const compatibility = manifest ? checkPluginRequirements(manifest, buildClientEnv({ excludeId: loc.id })) : { ok: true, checks: [], reasons: [] };
      (localOnly ? local : rows).push({
        id: loc.id,
        localOnly,
        localDraft: Boolean(loc.localDraft || draft),
        draftUpdate,
        sha256: loc.sha256,
        version: cat?.version,
        canUnpublish: Boolean(cat?.canUnpublish),
        name: (useRemote ? remote.name : '') || cat?.name || loc.name || draft?.name,
        description: useRemote ? remote.description ?? loc.description : loc.description || remote?.description,
        icon,
        manifest,
        compatibility,
        authorName: cat?.authorName || loc.authorName || draft?.authorName || 'локально',
        createdAt: Number(remote?.createdAt || loc.createdAt || loc.updatedAt || remote?.updatedAt || 0),
        updatedAt: hasUpdate ? remote.updatedAt : loc.updatedAt || remote?.updatedAt || 0,
        saved: true,
        installed: !issues.has(loc.id) && (!loc.enabled || Boolean(active.get(loc.id)?.ready)),
        enabled: Boolean(active.get(loc.id)?.ready),
        hasSettings: Boolean(active.get(loc.id)?.ready && active.get(loc.id)?.hasSettings),
        starting: Boolean(active.has(loc.id) && !active.get(loc.id).ready),
        issue: issues.get(loc.id),
        hasUpdate,
      });
    }

    const catSorted = [...state.catalog].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    for (const cat of catSorted) {
      if (!cat?.id || seen.has(cat.id)) continue;
      const manifest = cat.manifest || null;
      const compatibility = manifest ? checkPluginRequirements(manifest, env) : { ok: true, checks: [], reasons: [] };
      rows.push({
        id: cat.id,
        version: cat.version,
        canUnpublish: Boolean(cat.canUnpublish),
        name: cat.name,
        description: cat.description,
        icon: cat.icon || cat.manifest?.icon || '',
        manifest,
        compatibility,
        authorName: cat.authorName || '',
        createdAt: Number(cat.createdAt || cat.updatedAt || 0),
        updatedAt: Number(cat.updatedAt || 0),
        installed: false,
        enabled: false,
        hasSettings: false,
        hasUpdate: false,
      });
    }

    const draftSorted = [...state.drafts].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    for (const draft of draftSorted) {
      if (!draft?.id || seen.has(draft.id) || catalogById.has(draft.id)) continue;
      seen.add(draft.id);
      const manifest = draft.manifest || null;
      const compatibility = manifest ? checkPluginRequirements(manifest, env) : { ok: true, checks: [], reasons: [] };
      local.push({
        id: draft.id,
        localOnly: true,
        localDraft: true,
        serverDraftOnly: true,
        sha256: draft.sha256 || '',
        name: draft.name,
        description: draft.description || '',
        icon: draft.icon || draft.manifest?.icon || '',
        manifest,
        compatibility,
        authorName: draft.authorName || 'локально',
        createdAt: Number(draft.createdAt || draft.updatedAt || 0),
        updatedAt: Number(draft.updatedAt || 0),
        saved: false,
        installed: false,
        enabled: false,
        hasSettings: false,
        hasUpdate: false,
      });
    }

    return rows.concat(local);
  }

  return {
    state,
    bootFromLocalDevice,
    stopAll,
    refreshCatalog,
    applyBundleLocally,
    installFromCatalog,
    updateAllInstalled,
    setEnabled,
    removeLocal,
    publishLocal: row => changePublication(row, true),
    unpublish: row => changePublication(row, false),
    handleSseEvent,
    runDrawHooks,
    getSidebarRows: (items, screenInfo) => collectSidebarRows(items, screenInfo),
    getUnifiedList,
    // Only local registrations have a plugin we can disable or remove here.
    getLocalMcpPlugins() {
      const groups = [];
      for (const [id, rec] of active) {
        const servers = rec.listMcps?.() || [];
        const plugin = installed.get(id);
        if (plugin?.enabled && rec.ready && servers.length) {
          groups.push({ id, name: plugin.name, sha256: plugin.sha256, servers });
        }
      }
      return groups;
    },
  };
}
