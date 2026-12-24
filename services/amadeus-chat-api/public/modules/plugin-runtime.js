// Device-local unrestricted JS plugin loader & catalog client for Amadeus.
// Each device stores its own installed JS modules in IndexedDB (with localStorage fallback)
// and runs them directly via native ES module dynamic import().

import { runIsolated } from './plugin-isolated.js?v=notices1';
import { attachPluginSidebarRows } from './sidebar-navigation.js';
import { SETTINGS_BODY_BOUNDS } from './constants.js';
import { createPluginMcp } from './plugin-mcp.js?v=2.6.0-native1';
import { pluginServices } from './plugin-services.js?v=media1';
import { registerMarkdownBlockRenderer } from './markdown.js?v=3.0.12';
import { openWebLinkExternal, registerWebLinkOpener } from './web-links.js';
import {
  checkPluginRequirements,
  detectClientEnv,
  matchNativeBinaryForPlatform,
  needsReapproval,
  orderByDependencies,
  parsePluginManifest,
  resolvePluginDependencyGraph,
  serializeManifestMeta,
} from './plugin-manifest.js?v=media1';

const INDEX_STORAGE_KEY = 'amadeus.devicePlugins.v2';
const TAG_STATE_STORAGE_KEY = 'amadeus.pluginTagsState.v1';
const CODE_FALLBACK_PREFIX = 'amadeus.devicePluginCode.v2.';
const AGENTS_FALLBACK_PREFIX = 'amadeus.devicePluginAgents.v2.';
const KV_STORAGE_PREFIX = 'amadeus.pluginKv.v2.';
const IDB_NAME = 'amadeus_device_plugins_v2';
const IDB_STORE = 'modules';
const KNOWN_HIDDEN_TAGS = new Set(['preinstalled', 'recommended']);

function sanitizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const t of ['preinstalled', 'recommended']) {
    if (raw.some((x) => String(x || '').trim().toLowerCase() === t && KNOWN_HIDDEN_TAGS.has(t))) {
      out.push(t);
    }
  }
  return out;
}

function readTagState() {
  try {
    const raw = localStorage.getItem(TAG_STATE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const rollouts = {};
    if (parsed.rollouts && typeof parsed.rollouts === 'object' && !Array.isArray(parsed.rollouts)) {
      for (const [k, v] of Object.entries(parsed.rollouts)) {
        const n = Math.max(0, Number(v) || 0);
        if (k && n > 0) rollouts[String(k)] = n;
      }
    }
    return {
      firstBootDone: Boolean(parsed.firstBootDone),
      rollouts,
    };
  } catch {
    return null;
  }
}

function writeTagState(next) {
  try {
    localStorage.setItem(
      TAG_STATE_STORAGE_KEY,
      JSON.stringify({
        firstBootDone: Boolean(next?.firstBootDone),
        rollouts: next?.rollouts || {},
      })
    );
  } catch {}
}

function hasExistingLocalIndex() {
  try {
    return localStorage.getItem(INDEX_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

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
    isAdmin: false,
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
    rec.settingsTab = null;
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

  function getActiveManifests(excludeId = '') {
    const map = new Map();
    for (const [pid, rec] of active) {
      if (pid === excludeId || !rec?.ready || !rec.manifest) continue;
      map.set(pid, rec.manifest);
    }
    return map;
  }

  async function fetchPluginBundle(pluginId, { source = 'auto' } = {}) {
    const id = String(pluginId || '').trim().toLowerCase();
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
    return {
      id,
      bundle: res.plugin,
      manifest,
      useDraft,
      nativeSource: useDraft ? 'local' : 'catalog',
    };
  }

  async function prepareDependencyPlan(targetEntry, { env, fetchRemote = true } = {}) {
    const cleanTargetId = String(targetEntry.id || '').trim().toLowerCase();
    const resolvedMap = new Map();
    resolvedMap.set(cleanTargetId, { ...targetEntry, id: cleanTargetId });

    const queued = new Set([cleanTargetId]);
    const queue = [cleanTargetId];

    while (queue.length) {
      const curId = queue.shift();
      const cur = resolvedMap.get(curId);
      const reqs = Array.isArray(cur?.manifest?.requires) ? cur.manifest.requires : [];
      for (const rawDepId of reqs) {
        const depId = String(rawDepId || '').trim().toLowerCase();
        if (!depId || queued.has(depId)) continue;
        queued.add(depId);
        if (env.enabledIds?.has(depId)) continue;

        const localMeta = installed.get(depId);
        if (localMeta) {
          const localCode = await readLocalCode(depId);
          if (typeof localCode === 'string' && localCode.trim()) {
            const parsed = parsePluginManifest(localCode, {
              id: depId,
              icon: localMeta.icon || undefined,
              nativeBinaries: localMeta.manifest?.nativeBinaries,
            });
            const depManifest = serializeManifestMeta(parsed);
            resolvedMap.set(depId, {
              id: depId,
              name: localMeta.name || depId,
              authorName: localMeta.authorName || '',
              icon: depManifest?.icon || localMeta.icon || '',
              manifest: depManifest,
              action: 'enable',
              prevApproved: localMeta.approved || null,
              nativeSource: localMeta.localDraft ? 'local' : 'auto',
              bundle: null,
              useDraft: Boolean(localMeta.localDraft),
              enabled: true,
            });
            queue.push(depId);
            continue;
          }
        }

        if (fetchRemote && typeof host.api === 'function') {
          try {
            const fetched = await fetchPluginBundle(depId, { source: 'auto' });
            resolvedMap.set(depId, {
              id: depId,
              name: String(fetched.bundle.name || depId),
              authorName: String(fetched.bundle.authorName || ''),
              icon: fetched.manifest?.icon || fetched.bundle.icon || '',
              manifest: fetched.manifest,
              action: localMeta ? 'update' : 'install',
              prevApproved: localMeta?.approved || null,
              nativeSource: fetched.nativeSource,
              bundle: fetched.bundle,
              useDraft: fetched.useDraft,
              enabled: true,
            });
            queue.push(depId);
          } catch {
            // Absent from resolvedMap so resolvePluginDependencyGraph records it as missing.
          }
        }
      }
    }

    for (const entry of resolvedMap.values()) {
      if (entry.manifest?.requiresNative && env.hasDesktopBridge) {
        const info = await fetchNativeInfo(entry.id, entry.nativeSource, entry.manifest);
        const nativeBinary = matchNativeBinaryForPlatform(info.binaries, env.platform, env.arch);
        entry.nativeBinary = nativeBinary;
        entry.nativeMissing = Boolean(info.loaded && !nativeBinary);
      } else {
        entry.nativeBinary = null;
        entry.nativeMissing = false;
      }
      entry.reapproval = needsReapproval(
        entry.prevApproved,
        entry.manifest,
        entry.nativeBinary?.sha256 || ''
      );
    }

    return resolvePluginDependencyGraph(cleanTargetId, {
      getPlugin: pid => resolvedMap.get(pid) || null,
      env,
      activeManifests: getActiveManifests(cleanTargetId),
    });
  }

  function buildPreservedApprovals(order) {
    const map = new Map();
    for (const step of order) {
      map.set(step.id, step.prevApproved || null);
    }
    return map;
  }

  async function confirmPlanIfNeeded(graph, { mode = 'install', interactive = true } = {}) {
    const target = graph.order.find(p => p.isTarget) || graph.order[graph.order.length - 1];
    const hasDependencies =
      graph.dependencies.length > 0 ||
      graph.missing.length > 0 ||
      graph.cycles.length > 0;
    const anyNativeMissing = graph.order.some(p => p.nativeMissing);
    const anyReapproval = graph.order.some(p => p.reapproval?.needed);
    const needsModal =
      mode === 'install' ||
      hasDependencies ||
      !graph.ok ||
      anyNativeMissing ||
      anyReapproval;
    const requirements = {
      ok: graph.ok,
      checks: graph.checks,
      reasons: graph.reasons,
    };

    if (!host.requestPluginInstall) {
      if (!graph.ok || anyNativeMissing) {
        return {
          accepted: false,
          graph,
          requirements,
          nativeBinary: target?.nativeBinary || null,
          nativeMissing: anyNativeMissing,
          reapproval: target?.reapproval,
        };
      }
      return {
        accepted: true,
        graph,
        requirements,
        nativeBinary: target?.nativeBinary || null,
        nativeMissing: anyNativeMissing,
        reapproval: target?.reapproval,
        approvals: buildPreservedApprovals(graph.order),
      };
    }

    if (!needsModal) {
      return {
        accepted: true,
        graph,
        requirements,
        nativeBinary: target?.nativeBinary || null,
        nativeMissing: anyNativeMissing,
        reapproval: target?.reapproval,
        approvals: buildPreservedApprovals(graph.order),
      };
    }

    if (!interactive) {
      return {
        accepted: false,
        deferred: true,
        graph,
        requirements,
        nativeBinary: target?.nativeBinary || null,
        nativeMissing: anyNativeMissing,
        reapproval: target?.reapproval,
      };
    }

    const accepted = await host.requestPluginInstall({
      id: target.id,
      name: target.name,
      authorName: target.authorName || '',
      icon: target.icon || '',
      mode,
      manifest: target.manifest,
      requirements,
      addedPermissions: target.reapproval?.addedPermissions || [],
      nativeBinary: target.nativeBinary || null,
      nativeMissing: Boolean(target.nativeMissing),
      hasDependencies,
      plan: graph.order.map(p => ({
        id: p.id,
        name: p.name,
        authorName: p.authorName || '',
        icon: p.icon || '',
        action: p.action,
        isTarget: p.isTarget,
        manifest: p.manifest,
        requirements: p.requirements,
        addedPermissions: p.reapproval?.addedPermissions || [],
        nativeBinary: p.nativeBinary || null,
        nativeMissing: Boolean(p.nativeMissing),
      })),
      satisfiedDependencies: graph.satisfied,
      missingDependencies: graph.missing,
      dependencyCycles: graph.cycles,
    });
    if (!accepted || !graph.ok || anyNativeMissing) {
      return {
        accepted: false,
        graph,
        requirements,
        nativeBinary: target?.nativeBinary || null,
        nativeMissing: anyNativeMissing,
        reapproval: target?.reapproval,
      };
    }
    const now = Date.now();
    const approvals = new Map();
    for (const p of graph.order) {
      approvals.set(p.id, {
        permissions: [...(p.manifest?.permissions || [])],
        nativeSha256: p.nativeBinary?.sha256 || p.prevApproved?.nativeSha256 || '',
        approvedAt: now,
      });
    }
    return {
      accepted: true,
      graph,
      requirements,
      nativeBinary: target?.nativeBinary || null,
      nativeMissing: anyNativeMissing,
      reapproval: target?.reapproval,
      approvals,
    };
  }

  async function executePlan(graph, approvals, { interactive = true } = {}) {
    for (const step of graph.order) {
      const approved = approvals?.get(step.id);
      const approvedNativeHash = step.nativeBinary?.sha256 || approved?.nativeSha256 || '';
      let ok = false;
      if (step.action === 'enable') {
        const meta = installed.get(step.id);
        if (!meta) return { ok: false, failedStep: step };
        if (approved !== undefined) meta.approved = approved;
        meta.enabled = true;
        issues.delete(step.id);
        persistIndex();
        ok = await runPlugin(step.id, interactive, {
          approvedNativeHash,
          nativeSource: step.nativeSource || (meta.localDraft ? 'local' : 'auto'),
        });
      } else {
        ok = await applyBundleLocally(
          { ...step.bundle, manifest: step.manifest, localDraft: step.useDraft },
          {
            enabled: step.enabled !== false,
            notify: false,
            interactive,
            approved: approved !== undefined ? approved : null,
            approvedNativeHash,
          }
        );
      }
      if (!ok) {
        return { ok: false, failedStep: step };
      }
    }
    return { ok: true, failedStep: null };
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

  const LEGACY_SIDEBAR_SETTINGS = new Set(['obamify', 'personal-mascot']);

  function hasPluginSettings(pluginId) {
    const rec = active.get(pluginId);
    if (!rec?.ready) return false;
    return Boolean(rec.settingsTab || rec.hasSettings || LEGACY_SIDEBAR_SETTINGS.has(pluginId));
  }

  function openPluginSettingsById(pluginId) {
    if (!hasPluginSettings(pluginId)) return false;
    if (typeof host.openPluginSettings === 'function') {
      host.openPluginSettings(pluginId);
      return true;
    }
    if (active.get(pluginId)?.settingsTab) {
      host.openPluginSettingsTab?.(pluginId);
      return true;
    }
    return false;
  }

  function createPluginSettings(pluginId, rec) {
    const redraw = () => {
      if (!inDrawHooks && active.get(pluginId) === rec) host.draw?.();
    };
    const clearTab = () => {
      if (active.get(pluginId) !== rec) return;
      rec.settingsTab = null;
      redraw();
    };
    return Object.freeze({
      bounds: SETTINGS_BODY_BOUNDS,
      setTab(specOrFn) {
        if (active.get(pluginId) !== rec) return () => {};
        if (specOrFn === null || specOrFn === undefined || specOrFn === false) {
          clearTab();
          return () => {};
        }
        let normalized = null;
        if (typeof specOrFn === 'function') {
          normalized = { render: specOrFn };
        } else if (typeof specOrFn === 'object') {
          const hasRender = typeof specOrFn.render === 'function';
          const hasItems = Array.isArray(specOrFn.items);
          const hasControls = Array.isArray(specOrFn.controls);
          if (!hasRender && !hasItems && !hasControls) {
            throw new TypeError(
              'amadeus.settings.setTab ожидает функцию render или объект { title?, render | items | controls, contentRows?, footer?, onOpen?, onClose? }'
            );
          }
          normalized = {
            ...(specOrFn.title !== undefined && String(specOrFn.title).trim()
              ? { title: String(specOrFn.title).trim() }
              : {}),
            ...(hasRender ? { render: specOrFn.render } : {}),
            ...(hasItems ? { items: specOrFn.items } : {}),
            ...(Number.isFinite(Number(specOrFn.contentRows)) ? { contentRows: Number(specOrFn.contentRows) } : {}),
            ...(hasControls ? { controls: specOrFn.controls } : {}),
            ...(Array.isArray(specOrFn.footer) ? { footer: specOrFn.footer } : {}),
            ...(typeof specOrFn.onOpen === 'function' ? { onOpen: specOrFn.onOpen } : {}),
            ...(typeof specOrFn.onClose === 'function' ? { onClose: specOrFn.onClose } : {}),
          };
        } else {
          throw new TypeError('amadeus.settings.setTab ожидает объект или функцию');
        }
        rec.settingsTab = normalized;
        redraw();
        return () => {
          if (rec.settingsTab === normalized) clearTab();
        };
      },
      clearTab,
      redraw,
      open() {
        if (active.get(pluginId) !== rec) return;
        host.openPluginSettingsTab?.(pluginId);
      },
      close() {
        if (active.get(pluginId) !== rec) return;
        host.closePluginSettingsTab?.(pluginId);
      },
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
    let mdBlockSeq = 0;
    const markdown = enforcedPermissions && !enforcedPermissions.has('ui')
      ? Object.freeze({
          registerBlock() {
            throw new Error('нет разрешения плагина: ui');
          },
        })
      : Object.freeze({
          registerBlock(spec) {
            if (active.get(meta.id) !== rec) return () => {};
            if (!spec || typeof spec !== 'object' || typeof spec.render !== 'function') {
              throw new TypeError('amadeus.markdown.registerBlock ожидает объект { langs, render }');
            }
            const localId = String(spec.id || ++mdBlockSeq).trim() || String(++mdBlockSeq);
            const fullId = `${meta.id}:${localId}`;
            const off = registerMarkdownBlockRenderer({
              ...spec,
              id: fullId,
            });
            let disposed = false;
            const cleanup = () => {
              if (disposed) return;
              disposed = true;
              rec.cleanups.delete(cleanup);
              off();
              if (!inDrawHooks) host.draw?.();
            };
            rec.cleanups.add(cleanup);
            if (!inDrawHooks) host.draw?.();
            return cleanup;
          },
        });
    const webLinks = enforcedPermissions && !enforcedPermissions.has('ui')
      ? Object.freeze({
          registerOpener() {
            throw new Error('нет разрешения плагина: ui');
          },
          openExternal(url) {
            openWebLinkExternal(url);
          },
        })
      : Object.freeze({
          registerOpener(handler) {
            if (active.get(meta.id) !== rec) return () => {};
            if (typeof handler !== 'function') {
              throw new TypeError('amadeus.webLinks.registerOpener ожидает функцию');
            }
            const off = registerWebLinkOpener(meta.id, handler);
            let disposed = false;
            const cleanup = () => {
              if (disposed) return;
              disposed = true;
              rec.cleanups.delete(cleanup);
              off();
              if (!inDrawHooks) host.draw?.();
            };
            rec.cleanups.add(cleanup);
            if (!inDrawHooks) host.draw?.();
            return cleanup;
          },
          openExternal(url) {
            openWebLinkExternal(url);
          },
        });
    const assetSource = meta.localDraft ? 'local' : 'catalog';
    const own = {
      id: meta.id,
      name: meta.name,
      assetSource,
      storage,
      ...pluginServices(meta.id, host, rec.cleanups, rec.managed, { enforcedPermissions, approvedPermissions, assetSource }),
      sidebar: createPluginSidebar(meta.id, rec),
      settings: createPluginSettings(meta.id, rec),
      markdown,
      webLinks,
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
      host.showNotice?.(`ошибка плагина ${meta.name}: ${message}`, { url: 'amadeus://plugins' });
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
        if (typeof resolved.onContextMenu !== 'function' && hasPluginSettings(id)) {
          resolved.onContextMenu = () => openPluginSettingsById(id);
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
    const sessions = Array.isArray(items) ? items.find(it => it?.id === 'scroll-sessions') : null;
    for (const [id, rec] of active) {
      if (!rec.drawHooks.size) continue;
      const canOpenSettings = hasPluginSettings(id);
      const beforeRoot = canOpenSettings && Array.isArray(items) ? new Set(items) : null;
      const beforeSessions = canOpenSettings && Array.isArray(sessions?.items) ? new Set(sessions.items) : null;
      for (const hook of rec.drawHooks) {
        try {
          hook(items, screenInfo);
        } catch (err) {
          console.error(`[amadeus plugin:${id}] draw hook error:`, err);
        }
      }
      if (!canOpenSettings) continue;
      const sidebar = Array.isArray(items) ? items.find(it => it?.id === 'box-sidebar') : null;
      if (!sidebar || !sessions) continue;
      const openSettings = () => openPluginSettingsById(id);
      const bottom = sidebar.y + sidebar.height - 1;
      const attachSidebarContextMenu = (list, before, isSidebarBtn) => {
        if (!Array.isArray(list) || !before) return;
        for (const item of list) {
          if (!item || before.has(item)) continue;
          if (item.type !== 'button' || typeof item.onContextMenu === 'function') continue;
          if (!isSidebarBtn(item)) continue;
          item.onContextMenu = openSettings;
        }
      };
      attachSidebarContextMenu(items, beforeRoot, (item) =>
        item.x >= sessions.x &&
        item.x < sidebar.x + sidebar.width - 1 &&
        item.y >= sessions.y &&
        item.y < bottom &&
        (item.buttonSurface === 'sidebar' || item.x === sessions.x + 1)
      );
      attachSidebarContextMenu(sessions.items, beforeSessions, (item) =>
        item.y >= sessions.sessionRows &&
        (item.buttonSurface === 'sidebar' || item.x === 1)
      );
    }
  }

  let bootSeq = 0;
  function stopAll() {
    bootSeq++;
    installed.clear();
    issues.clear();
    for (const id of [...active.keys()]) teardownPlugin(id);
  }

  function bootFromLocalDevice() {
    stopAll();
    const seq = ++bootSeq;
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
    const enabledItems = orderByDependencies(
      [...installed.values()].filter((item) => item.enabled)
    );
    const bootPromises = new Map();
    const startItem = (id, stack = new Set()) => {
      if (bootPromises.has(id)) return bootPromises.get(id);
      const item = installed.get(id);
      if (!item || !item.enabled) return Promise.resolve(false);
      const promise = (async () => {
        const reqs = Array.isArray(item.manifest?.requires) ? item.manifest.requires : [];
        if (reqs.length) {
          const nextStack = new Set(stack);
          nextStack.add(id);
          for (const depId of reqs) {
            if (!nextStack.has(depId) && installed.get(depId)?.enabled) {
              await startItem(depId, nextStack);
            }
          }
        }
        if (seq !== bootSeq) return false;
        return runPlugin(id, false, { bootMode: true });
      })();
      bootPromises.set(id, promise);
      return promise;
    };
    for (const item of enabledItems) {
      void startItem(item.id);
    }
  }

  async function autoInstallCatalogPlugin(pluginId, { expectedBootSeq, expectedOwner } = {}) {
    const id = String(pluginId || '').trim().toLowerCase();
    if (!id || typeof host.api !== 'function') return false;
    if (expectedBootSeq !== undefined && expectedBootSeq !== bootSeq) return false;
    if (expectedOwner !== undefined && expectedOwner !== host.getOwner?.()) return false;
    try {
      const prev = installed.get(id);
      const cat = state.catalog.find((c) => c?.id === id);
      if (!cat) return false;

      const isUpToDate = Boolean(
        prev &&
          prev.sha256 &&
          cat.sha256 &&
          prev.sha256 === cat.sha256 &&
          !prev.localDraft
      );
      if (prev && prev.enabled && isUpToDate && active.get(id)?.ready && !issues.has(id)) {
        return true;
      }

      if (prev && isUpToDate) {
        const code = await readLocalCode(id);
        if (expectedBootSeq !== undefined && expectedBootSeq !== bootSeq) return false;
        if (typeof code === 'string' && code.trim()) {
          const manifest = serializeManifestMeta(
            parsePluginManifest(code, {
              id,
              icon: prev.icon || cat.icon || undefined,
              nativeBinaries: cat.manifest?.nativeBinaries || prev.manifest?.nativeBinaries,
            })
          );
          const env = buildClientEnv({ excludeId: id });
          const graph = await prepareDependencyPlan(
            {
              id,
              name: prev.name || cat.name || id,
              authorName: prev.authorName || cat.authorName || '',
              icon: manifest?.icon || prev.icon || cat.icon || '',
              manifest,
              action: 'enable',
              prevApproved: prev.approved || null,
              nativeSource: 'catalog',
              bundle: null,
              useDraft: false,
              enabled: true,
            },
            { env, fetchRemote: true }
          );
          if (expectedBootSeq !== undefined && expectedBootSeq !== bootSeq) return false;
          const anyNativeMissing = graph.order.some((p) => p.nativeMissing);
          if (!graph.ok || anyNativeMissing) return false;
          const now = Date.now();
          const approvals = new Map();
          for (const p of graph.order) {
            approvals.set(p.id, {
              permissions: [...(p.manifest?.permissions || [])],
              nativeSha256: p.nativeBinary?.sha256 || p.prevApproved?.nativeSha256 || '',
              approvedAt: now,
            });
          }
          const execRes = await executePlan(graph, approvals, { interactive: false });
          return execRes.ok;
        }
      }

      const fetched = await fetchPluginBundle(id, { source: 'catalog' });
      if (expectedBootSeq !== undefined && expectedBootSeq !== bootSeq) return false;
      const env = buildClientEnv({ excludeId: id });
      const graph = await prepareDependencyPlan(
        {
          id,
          name: String(fetched.bundle.name || id),
          authorName: String(fetched.bundle.authorName || ''),
          icon: fetched.manifest?.icon || fetched.bundle.icon || '',
          manifest: fetched.manifest,
          action: prev ? 'update' : 'install',
          prevApproved: prev?.approved || null,
          nativeSource: 'catalog',
          bundle: fetched.bundle,
          useDraft: false,
          enabled: true,
        },
        { env, fetchRemote: true }
      );
      if (expectedBootSeq !== undefined && expectedBootSeq !== bootSeq) return false;
      const anyNativeMissing = graph.order.some((p) => p.nativeMissing);
      if (!graph.ok || anyNativeMissing) return false;
      const now = Date.now();
      const approvals = new Map();
      for (const p of graph.order) {
        approvals.set(p.id, {
          permissions: [...(p.manifest?.permissions || [])],
          nativeSha256: p.nativeBinary?.sha256 || p.prevApproved?.nativeSha256 || '',
          approvedAt: now,
        });
      }
      const execRes = await executePlan(graph, approvals, { interactive: false });
      return execRes.ok;
    } catch {
      return false;
    }
  }

  let tagSyncChain = Promise.resolve();
  function syncPreinstalledAndRollouts(expectedBootSeq, expectedOwner) {
    const run = async () => {
      if (expectedBootSeq !== bootSeq || expectedOwner !== host.getOwner?.()) return;
      const catalog = Array.isArray(state.catalog) ? state.catalog : [];
      const stored = readTagState();
      const isFreshClient = !stored && !hasExistingLocalIndex() && installed.size === 0;
      const nextState = stored
        ? { firstBootDone: Boolean(stored.firstBootDone), rollouts: { ...stored.rollouts } }
        : { firstBootDone: false, rollouts: {} };

      const targetIds = [];
      const targetSet = new Set();
      let stateChanged = !stored;

      if (isFreshClient) {
        nextState.firstBootDone = true;
        stateChanged = true;
        for (const cat of catalog) {
          if (!cat?.id) continue;
          const rolloutAt = Math.max(0, Number(cat.rolloutAt || 0));
          if (rolloutAt > 0) {
            nextState.rollouts[cat.id] = Math.max(Number(nextState.rollouts[cat.id] || 0), rolloutAt);
          }
          const tags = sanitizeTags(cat.tags);
          if (tags.includes('preinstalled') && !targetSet.has(cat.id)) {
            targetSet.add(cat.id);
            targetIds.push(cat.id);
          }
        }
      } else {
        if (!nextState.firstBootDone) {
          nextState.firstBootDone = true;
          stateChanged = true;
        }
        for (const cat of catalog) {
          if (!cat?.id) continue;
          const rolloutAt = Math.max(0, Number(cat.rolloutAt || 0));
          const seenAt = Math.max(0, Number(nextState.rollouts[cat.id] || 0));
          if (rolloutAt > seenAt) {
            nextState.rollouts[cat.id] = rolloutAt;
            stateChanged = true;
            if (!targetSet.has(cat.id)) {
              targetSet.add(cat.id);
              targetIds.push(cat.id);
            }
          }
        }
      }

      if (stateChanged) {
        writeTagState(nextState);
      }
      if (!targetIds.length) return;

      const byId = new Map(catalog.filter((c) => c?.id).map((c) => [c.id, c]));
      const ordered = orderByDependencies(
        targetIds.map((id) => byId.get(id)).filter(Boolean)
      );
      for (const item of ordered) {
        if (expectedBootSeq !== bootSeq || expectedOwner !== host.getOwner?.()) break;
        await autoInstallCatalogPlugin(item.id, { expectedBootSeq, expectedOwner });
      }
      host.draw();
    };
    tagSyncChain = tagSyncChain.then(run, run);
    return tagSyncChain;
  }

  let refreshSeq = 0;
  async function refreshCatalog({ silent = false } = {}) {
    const seq = ++refreshSeq;
    const myBootSeq = bootSeq;
    const owner = host.getOwner?.();
    if (!silent) {
      state.catalogLoading = true;
      host.draw();
    }
    let loaded = false;
    try {
      const res = await host.api('/app/api/plugins');
      if (seq !== refreshSeq || owner !== host.getOwner?.() || !Array.isArray(res?.plugins)) return;
      state.catalog = res.plugins;
      state.drafts = Array.isArray(res.drafts) ? res.drafts : [];
      if (typeof res.isAdmin === 'boolean') state.isAdmin = res.isAdmin;
      else state.isAdmin = res.plugins.some((p) => Boolean(p?.canManageTags));
      state.catalogReady = true;
      loaded = true;
    } catch {
      // ignore transient errors
    } finally {
      if (seq === refreshSeq) state.catalogLoading = false;
      host.draw();
    }
    if (loaded) {
      await syncPreinstalledAndRollouts(myBootSeq, owner);
    }
  }

  function teardownDependents(stoppedId) {
    const queue = [stoppedId];
    const seen = new Set([stoppedId]);
    while (queue.length) {
      const current = queue.shift();
      for (const [pid, rec] of [...active.entries()]) {
        if (seen.has(pid)) continue;
        if (Array.isArray(rec.manifest?.requires) && rec.manifest.requires.includes(current)) {
          seen.add(pid);
          teardownPlugin(pid);
          issues.set(pid, { message: `требуется включить плагин ${current}`, setup: true });
          host.onPluginDeactivated?.(pid);
          queue.push(pid);
        }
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
      const env = buildClientEnv({ excludeId: bundle.id });
      const graph = await prepareDependencyPlan(
        {
          id: bundle.id,
          name: String(bundle.name || bundle.id),
          authorName: String(bundle.authorName || prev?.authorName || ''),
          icon: manifest?.icon || '',
          manifest,
          action: prev ? 'update' : 'install',
          prevApproved: prev?.approved || null,
          nativeSource: source,
          bundle,
          useDraft: localDraft,
          enabled: true,
        },
        { env, fetchRemote: Boolean(interactive) }
      );
      const decision = await confirmPlanIfNeeded(graph, {
        mode: prev ? 'update' : 'install',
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
          const deferredDepsOnly =
            !interactive &&
            graph.missing.length > 0 &&
            graph.cycles.length === 0 &&
            graph.checks.every(c => c.ok || c.kind === 'requires-missing');
          const msg = deferredDepsOnly
            ? 'нужно подтвердить установку с зависимостями в разделе плагины'
            : !decision.requirements.ok
              ? decision.requirements.reasons[0]
              : decision.nativeMissing
                ? 'нет сборки нативной программы для этого компьютера'
                : 'нужно подтвердить разрешения в разделе плагины';
          issues.set(bundle.id, { message: msg, setup: true });
          host.draw();
          if (notify) host.showNotice?.('заверши установку в разделе плагины', { url: 'amadeus://plugins' });
          return false;
        }
        return false;
      }
      if (graph.dependencies.length > 0) {
        const depGraph = { ...graph, order: graph.dependencies };
        const depRes = await executePlan(depGraph, decision.approvals, { interactive });
        if (!depRes.ok) return false;
      }
      effectiveApproved = decision.approvals?.get(bundle.id) ?? effectiveApproved;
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
    if (notify && issues.get(bundle.id)?.setup) host.showNotice?.('заверши установку в разделе плагины', { url: 'amadeus://plugins' });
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
      const fetched = await fetchPluginBundle(id, { source });
      const env = buildClientEnv({ excludeId: id });
      const graph = await prepareDependencyPlan(
        {
          id,
          name: String(fetched.bundle.name || id),
          authorName: String(fetched.bundle.authorName || ''),
          icon: fetched.manifest?.icon || fetched.bundle.icon || '',
          manifest: fetched.manifest,
          action: prev ? 'update' : 'install',
          prevApproved: prev?.approved || null,
          nativeSource: fetched.nativeSource,
          bundle: fetched.bundle,
          useDraft: fetched.useDraft,
          enabled: prev ? prev.enabled : true,
        },
        { env, fetchRemote: true }
      );
      const decision = await confirmPlanIfNeeded(graph, {
        mode: prev ? 'update' : 'install',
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
      const execRes = await executePlan(graph, decision.approvals, { interactive: true });
      if (!execRes.ok) {
        if (execRes.failedStep && !execRes.failedStep.isTarget) {
          const reason = `ошибка установки зависимости: ${execRes.failedStep.name || execRes.failedStep.id}`;
          if (notify) host.showNotice?.(reason);
          else onError?.(reason);
        }
        return false;
      }
      if (notify) {
        const depCount = graph.dependencies.length;
        const targetName = fetched.bundle.name || id;
        if (depCount > 0) {
          host.showNotice?.(
            prev
              ? `плагин «${targetName}» обновлён с зависимостями · +${depCount}`
              : `плагин «${targetName}» установлен с зависимостями · +${depCount}`
          );
        } else {
          host.showNotice?.(
            prev ? `плагин «${targetName}» обновлён` : `плагин «${targetName}» установлен`
          );
        }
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
    return orderByDependencies(rows);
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
      const code = await readLocalCode(pluginId);
      if (typeof code === 'string' && code.trim()) {
        const manifest = serializeManifestMeta(parsePluginManifest(code, {
          id: pluginId,
          icon: item.icon || undefined,
          nativeBinaries: item.manifest?.nativeBinaries,
        }));
        const env = buildClientEnv({ excludeId: pluginId });
        const graph = await prepareDependencyPlan(
          {
            id: pluginId,
            name: item.name,
            authorName: item.authorName || '',
            icon: manifest?.icon || item.icon || '',
            manifest,
            action: 'enable',
            prevApproved: item.approved || null,
            nativeSource: source,
            bundle: null,
            useDraft: Boolean(item.localDraft),
            enabled: true,
          },
          { env, fetchRemote: true }
        );
        const decision = await confirmPlanIfNeeded(graph, {
          mode: 'review',
          interactive: true,
        });
        if (!decision.accepted) {
          if (!decision.requirements.ok && !host.requestPluginInstall) {
            host.showNotice?.(decision.requirements.reasons[0] || 'не выполнены требования плагина');
          }
          return false;
        }
        if (graph.dependencies.length > 0) {
          const execRes = await executePlan(graph, decision.approvals, { interactive: true });
          if (!execRes.ok && execRes.failedStep && !execRes.failedStep.isTarget) {
            host.showNotice?.(`ошибка установки зависимости: ${execRes.failedStep.name || execRes.failedStep.id}`);
          }
          return execRes.ok;
        }
        item.approved = decision.approvals?.get(pluginId) ?? item.approved;
        approvedNativeHash = decision.nativeBinary?.sha256 || item.approved?.nativeSha256 || '';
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
        const canPub = Boolean(row.localOnly || row.canPublishUpdate);
        if (!meta || !canPub || meta.sha256 !== row.sha256) throw new Error('локальный плагин изменился');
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
          ...(!row.localOnly && row.canPublishUpdate ? { update: true, expectedVersion: row.version } : {}),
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
      host.showNotice?.(
        publish
          ? row.canPublishUpdate
            ? 'обновление опубликовано'
            : 'плагин опубликован'
          : 'плагин удалён из общего списка'
      );
      return true;
    } catch (err) {
      host.showNotice?.(err?.message || 'не удалось изменить общий список');
      return false;
    } finally {
      state.changingId = '';
      await refreshCatalog({ silent: true });
    }
  }

  async function setPluginTags(row, nextTags) {
    if (state.changingId || !state.catalogReady || !row?.id || row.localOnly || !row.canManageTags) return false;
    const owner = host.getOwner?.();
    const id = row.id;
    const tags = sanitizeTags(nextTags);
    state.changingId = id;
    host.draw();
    try {
      await host.api('/app/api/plugins/tags', {
        method: 'POST',
        body: JSON.stringify({ owner, id, tags }),
      });
      host.showNotice?.('категории плагина обновлены');
      return true;
    } catch (err) {
      host.showNotice?.(err?.message || 'не удалось изменить категории плагина');
      return false;
    } finally {
      state.changingId = '';
      await refreshCatalog({ silent: true });
    }
  }

  async function togglePluginTag(row, tag) {
    const cleanTag = String(tag || '').trim().toLowerCase();
    if (!KNOWN_HIDDEN_TAGS.has(cleanTag)) return false;
    const current = sanitizeTags(row?.tags);
    const next = current.includes(cleanTag)
      ? current.filter((t) => t !== cleanTag)
      : [...current, cleanTag];
    return setPluginTags(row, next);
  }

  async function rolloutPluginToAll(row) {
    if (state.changingId || !state.catalogReady || !row?.id || row.localOnly || !row.canManageTags) return false;
    const owner = host.getOwner?.();
    const id = row.id;
    state.changingId = id;
    host.draw();
    try {
      await host.api('/app/api/plugins/rollout', {
        method: 'POST',
        body: JSON.stringify({ owner, id }),
      });
      host.showNotice?.(`плагин «${row.name || id}» отправлен на установку всем`);
      return true;
    } catch (err) {
      host.showNotice?.(err?.message || 'не удалось запустить установку всем');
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
      let bundle = payload.plugin;
      if (typeof bundle.code !== 'string' && bundle.id && host.api) {
        try {
          const fetched = await fetchPluginBundle(bundle.id, {
            source: bundle.localDraft ? 'draft' : 'catalog',
          });
          bundle = {
            ...fetched.bundle,
            enabled: bundle.enabled !== false,
            localDraft: Boolean(bundle.localDraft || fetched.bundle?.localDraft),
          };
        } catch (err) {
          console.error('[amadeus plugins] failed to fetch large plugin bundle:', err);
          return;
        }
      }
      await applyBundleLocally(bundle, {
        enabled: bundle.enabled !== false,
        notify: true,
      });
      if (bundle.localDraft) {
        const { code: _code, agentsMd: _agentsMd, ...meta } = bundle;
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
    const activeManifests = getActiveManifests();

    const lookupKnownPlugin = (pid) => {
      const loc = installed.get(pid);
      if (loc) {
        const cat = catalogById.get(pid) || null;
        const draft = draftById.get(pid) || null;
        const manifest = loc.manifest || cat?.manifest || draft?.manifest || null;
        return { id: pid, name: loc.name || pid, manifest, action: 'enable' };
      }
      const cat = catalogById.get(pid);
      if (cat) {
        return { id: pid, name: cat.name || pid, manifest: cat.manifest || null, action: 'install' };
      }
      const draft = draftById.get(pid);
      if (draft) {
        return { id: pid, name: draft.name || pid, manifest: draft.manifest || null, action: 'install' };
      }
      return null;
    };

    const computeCompatibility = (id, name, manifest, rowEnv, action) => {
      if (!manifest) return { ok: true, checks: [], reasons: [] };
      const graph = resolvePluginDependencyGraph(id, {
        getPlugin: (pid) =>
          pid === id
            ? { id, name: name || id, manifest, action }
            : lookupKnownPlugin(pid),
        env: rowEnv,
        activeManifests,
      });
      return { ok: graph.ok, checks: graph.checks, reasons: graph.reasons };
    };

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
      const isModifiedDraft = Boolean(loc.localDraft || (draft && draft.sha256 && draft.sha256 === loc.sha256));
      const canPublishUpdate = Boolean(
        !localOnly &&
          cat &&
          isModifiedDraft &&
          loc.sha256 &&
          cat.sha256 &&
          loc.sha256 !== cat.sha256 &&
          cat.canUnpublish
      );
      const manifest = useRemote ? (remote.manifest || loc.manifest) : (loc.manifest || remote?.manifest || null);
      const icon = useRemote ? (remote.icon || remote.manifest?.icon || loc.icon || '') : (loc.icon || remote?.icon || '');
      const displayName = (useRemote ? remote.name : '') || cat?.name || loc.name || draft?.name;
      const compatibility = computeCompatibility(
        loc.id,
        displayName,
        manifest,
        buildClientEnv({ excludeId: loc.id }),
        hasUpdate ? 'update' : 'enable'
      );
      (localOnly ? local : rows).push({
        id: loc.id,
        localOnly,
        localDraft: Boolean(loc.localDraft || draft),
        draftUpdate,
        canPublishUpdate,
        sha256: loc.sha256,
        version: cat?.version,
        canUnpublish: Boolean(cat?.canUnpublish),
        canManageTags: Boolean(!localOnly && (cat?.canManageTags ?? state.isAdmin)),
        tags: localOnly ? [] : sanitizeTags(cat?.tags),
        rolloutAt: localOnly ? 0 : Math.max(0, Number(cat?.rolloutAt || 0)),
        name: displayName,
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
        hasSettings: Boolean(
          active.get(loc.id)?.ready && (active.get(loc.id)?.hasSettings || active.get(loc.id)?.settingsTab)
        ),
        starting: Boolean(active.has(loc.id) && !active.get(loc.id).ready),
        issue: issues.get(loc.id),
        hasUpdate,
      });
    }

    const catSorted = [...state.catalog].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    for (const cat of catSorted) {
      if (!cat?.id || seen.has(cat.id)) continue;
      const manifest = cat.manifest || null;
      const compatibility = computeCompatibility(cat.id, cat.name, manifest, env, 'install');
      rows.push({
        id: cat.id,
        version: cat.version,
        canUnpublish: Boolean(cat.canUnpublish),
        canManageTags: Boolean(cat.canManageTags ?? state.isAdmin),
        tags: sanitizeTags(cat.tags),
        rolloutAt: Math.max(0, Number(cat.rolloutAt || 0)),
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
      const compatibility = computeCompatibility(draft.id, draft.name, manifest, env, 'install');
      local.push({
        id: draft.id,
        localOnly: true,
        localDraft: true,
        serverDraftOnly: true,
        canManageTags: false,
        tags: [],
        rolloutAt: 0,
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
    setPluginTags,
    togglePluginTag,
    rolloutPluginToAll,
    handleSseEvent,
    runDrawHooks,
    getSidebarRows: (items, screenInfo) => collectSidebarRows(items, screenInfo),
    hasSettingsTab(pluginId) {
      const rec = active.get(pluginId);
      return Boolean(rec?.ready && rec.settingsTab);
    },
    getSettingsTabs() {
      const tabs = [];
      for (const [id, rec] of active) {
        if (!rec?.ready) continue;
        const hasEmbedded = Boolean(rec.settingsTab);
        const hasLegacy = Boolean(rec.hasSettings || LEGACY_SIDEBAR_SETTINGS.has(id));
        if (!hasEmbedded && !hasLegacy) continue;
        const meta = installed.get(id);
        const name = String(meta?.name || id);
        const title = String(rec.settingsTab?.title || name || id).trim() || id;
        tabs.push({
          pluginId: id,
          tabId: `plugin:${id}`,
          title,
          name,
          description: String(meta?.description || ''),
          mode: hasEmbedded ? 'embedded' : 'legacy',
          spec: rec.settingsTab || null,
        });
      }
      return tabs;
    },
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
