import { pluginAccount } from './plugin-account.js?v=noaccess1';
import { createWebviewApi } from './plugin-webview.js';
import { createLocalDb } from './plugin-local.js';
import { createLocalMedia, normalizeMediaKey } from './plugin-media-local.js?v=media1';

function encodePathSegments(relPath) {
  return relPath.split('/').map(encodeURIComponent).join('/');
}

async function normalizeBinaryPayload(data, explicitMime = '') {
  let mime = typeof explicitMime === 'string' ? explicitMime.split(';')[0].trim().toLowerCase() : '';
  if (typeof data === 'string') {
    const bytes = new TextEncoder().encode(data);
    return { body: bytes, mime: mime || 'text/plain; charset=utf-8' };
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    if (!mime && data.type) mime = data.type.split(';')[0].trim().toLowerCase();
    return { body: data, mime: mime || 'application/octet-stream' };
  }
  if (data instanceof ArrayBuffer) {
    return { body: new Uint8Array(data), mime: mime || 'application/octet-stream' };
  }
  if (ArrayBuffer.isView(data)) {
    return { body: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), mime: mime || 'application/octet-stream' };
  }
  throw new TypeError('ожидаются Blob, ArrayBuffer, TypedArray или строка');
}

function database(send, check, cleanups, notice) {
  const listeners = new Set();
  let previous, timer, stopped = false;
  const warnings = new Map();

  function warn(usage) {
    if (!usage) return;
    for (const [name, bytes, limit] of [
      ['база', usage.bytes, usage.limit],
      ['все базы этого типа', usage.totalBytes, usage.totalLimit],
    ]) {
      if (!limit) continue;
      const ratio = bytes / limit;
      const threshold = ratio >= .95 ? 95 : ratio >= .8 ? 80 : 0;
      if (threshold > (warnings.get(name) || 0)) {
        notice(name + ' — занято ' + Math.floor(ratio * 100) + '% из ' + limit / 1048576 + ' МИБ');
      }
      warnings.set(name, threshold);
    }
  }

  function observe(revision) {
    const changed = previous !== undefined && previous !== revision;
    previous = revision;
    if (changed) for (const fn of listeners) {
      Promise.resolve().then(() => { if (!stopped && listeners.has(fn)) return fn(); }).catch(console.error);
    }
  }

  // Never overlap polls. An initial refresh also covers writes that raced
  // subscription before the first revision was available.
  async function poll() {
    timer = -1; // A subscription can be replaced while this poll is pending.
    try {
      check();
      const { revision } = await send({ action: 'revision' });
      check();
      if (previous === undefined) previous = null;
      observe(revision);
    } catch { /* retry on reconnect */ }
    timer = !stopped && listeners.size ? setTimeout(poll, 3000) : null;
  }
  cleanups.add(() => {
    stopped = true;
    clearTimeout(timer);
    listeners.clear();
  });

  return Object.freeze({
    async query(sql, params = []) {
      check();
      if (typeof sql !== 'string' || !Array.isArray(params)) throw new TypeError('ожидаются SQL и массив параметров');
      try {
        const { rows, usage } = await send({ action: 'query', sql, params });
        check();
        warn(usage);
        observe(usage.revision);
        return rows;
      } catch (err) {
        if (err.status === 507 || /недостаточно места|достигнут лимит/.test(err.message)) notice(err.message);
        throw err;
      }
    },
    async usage() {
      check();
      const info = await send({ action: 'usage' });
      check();
      warn(info);
      return info;
    },
    onChange(fn) {
      check();
      if (typeof fn !== 'function') throw new TypeError('ожидается функция');
      listeners.add(fn);
      if (listeners.size === 1 && !timer) void poll();
      return () => listeners.delete(fn);
    },
  });
}

export function pluginServices(
  id,
  host,
  cleanups,
  managed = null,
  { enforcedPermissions = null, approvedPermissions = null, assetSource = 'auto' } = {}
) {
  const owner = String(host.getOwner?.() || '');
  const controller = new AbortController();
  cleanups.add(() => controller.abort());
  function check() {
    if (controller.signal.aborted || !/^[1-9]\d{0,18}$/.test(owner) ||
        String(host.getOwner?.()) !== owner || !/^[a-z0-9][a-z0-9_-]{1,39}$/.test(id)) {
      throw new Error('нет активной сессии плагина');
    }
  }
  function checkPerm(scope) {
    check();
    if (enforcedPermissions && !enforcedPermissions.has(scope)) {
      throw new Error('нет разрешения плагина: ' + scope);
    }
  }

  const effectiveAssetSource = assetSource === 'local' || assetSource === 'catalog' ? assetSource : 'auto';
  const assets = Object.freeze({
    url(rawPath, { version = '' } = {}) {
      check();
      const rel = normalizeMediaKey(rawPath);
      const q = new URLSearchParams();
      if (effectiveAssetSource !== 'auto') q.set('source', effectiveAssetSource);
      if (version) q.set('v', String(version));
      const qs = q.toString();
      return `/app/api/plugins/assets/${encodeURIComponent(id)}/${encodePathSegments(rel)}${qs ? '?' + qs : ''}`;
    },
    async list() {
      check();
      const q = new URLSearchParams({ id, source: effectiveAssetSource });
      const res = await host.api('/app/api/plugins/assets?' + q.toString(), { signal: controller.signal });
      check();
      return {
        assets: Array.isArray(res?.assets) ? res.assets : [],
        totalBytes: Number(res?.totalBytes || 0),
        maxTotalBytes: Number(res?.maxTotalBytes || 0),
        maxCount: Number(res?.maxCount || 0),
      };
    },
    async read(rawPath) {
      const url = assets.url(rawPath);
      const response = await fetch(url, { credentials: 'include', signal: controller.signal, redirect: 'error' });
      check();
      if (!response.ok) {
        const err = new Error(response.status === 404 ? 'ассет плагина не найден' : 'не удалось прочитать ассет плагина');
        err.status = response.status;
        throw err;
      }
      const buf = await response.arrayBuffer();
      check();
      return buf;
    },
    async readText(rawPath) {
      const buf = await assets.read(rawPath);
      return new TextDecoder().decode(buf);
    },
    async readJson(rawPath) {
      return JSON.parse(await assets.readText(rawPath));
    },
  });

  function remoteMedia(basePath, label, perm) {
    const warnings = new Map();
    const notice = msg => host.showNotice?.(id + ' · ' + label + ' · ' + msg, 10000);
    function warn(usage) {
      if (!usage) return;
      for (const [name, bytes, limit] of [
        ['медиа', usage.bytes, usage.limit],
        ['все медиа этого типа', usage.totalBytes, usage.totalLimit],
      ]) {
        if (!limit) continue;
        const ratio = bytes / limit;
        const threshold = ratio >= 0.95 ? 95 : ratio >= 0.8 ? 80 : 0;
        if (threshold > (warnings.get(name) || 0)) {
          notice(name + ' — занято ' + Math.floor(ratio * 100) + '% из ' + Math.round(limit / 1048576) + ' МИБ');
        }
        warnings.set(name, threshold);
      }
    }
    return Object.freeze({
      url(rawKey, { version = '' } = {}) {
        checkPerm(perm);
        const key = normalizeMediaKey(rawKey);
        const qs = version ? '?v=' + encodeURIComponent(String(version)) : '';
        return `${basePath}/file/${encodeURIComponent(id)}/${encodePathSegments(key)}${qs}`;
      },
      async put(rawKey, data, { mime = '' } = {}) {
        checkPerm(perm);
        const key = normalizeMediaKey(rawKey);
        const { body, mime: resolvedMime } = await normalizeBinaryPayload(data, mime);
        checkPerm(perm);
        const q = new URLSearchParams({ id, key, owner });
        if (resolvedMime) q.set('mime', resolvedMime);
        const response = await fetch(`${basePath}/put?${q.toString()}`, {
          method: 'PUT',
          credentials: 'include',
          signal: controller.signal,
          redirect: 'error',
          headers: { 'content-type': resolvedMime || 'application/octet-stream' },
          body,
        });
        checkPerm(perm);
        const parsed = await response.json().catch(() => ({}));
        if (!response.ok || parsed?.ok === false) {
          const err = new Error(parsed?.error || 'не удалось сохранить медиафайл');
          err.status = response.status;
          if (parsed?.usage) err.usage = parsed.usage;
          if (response.status === 507 || response.status === 413) notice(err.message);
          throw err;
        }
        warn(parsed.usage);
        return { item: parsed.item, usage: parsed.usage };
      },
      async get(rawKey) {
        checkPerm(perm);
        const url = this.url(rawKey);
        const response = await fetch(url, { credentials: 'include', signal: controller.signal, redirect: 'error' });
        checkPerm(perm);
        if (response.status === 404) return null;
        if (!response.ok) {
          const err = new Error('не удалось прочитать медиафайл');
          err.status = response.status;
          throw err;
        }
        const buf = await response.arrayBuffer();
        checkPerm(perm);
        return buf;
      },
      async delete(rawKey) {
        checkPerm(perm);
        const key = normalizeMediaKey(rawKey);
        const res = await host.api(`${basePath}/delete`, {
          method: 'POST',
          signal: controller.signal,
          body: JSON.stringify({ owner, id, key }),
        });
        checkPerm(perm);
        return { deleted: Boolean(res?.deleted), key, usage: res?.usage };
      },
      async list(prefix = '') {
        checkPerm(perm);
        const q = new URLSearchParams({ id, owner });
        if (prefix) q.set('prefix', String(prefix));
        const res = await host.api(`${basePath}/list?${q.toString()}`, { signal: controller.signal });
        checkPerm(perm);
        return { items: Array.isArray(res?.items) ? res.items : [], usage: res?.usage };
      },
      async usage() {
        checkPerm(perm);
        const q = new URLSearchParams({ id, owner });
        const res = await host.api(`${basePath}/usage?${q.toString()}`, { signal: controller.signal });
        checkPerm(perm);
        warn(res?.usage);
        return res?.usage;
      },
    });
  }

  const local = createLocalDb([owner, id], cleanups, () => checkPerm('db.local'));
  const remote = (url, perm) => async request => {
    checkPerm(perm);
    const response = await host.api(url, {
      method: 'POST', signal: controller.signal, body: JSON.stringify({ owner, id, ...request }),
    });
    return request.action === 'usage' ? response.usage : response;
  };
  const make = (send, label, perm) => database(send, () => checkPerm(perm), cleanups,
    msg => host.showNotice?.(id + ' · ' + label + ' · ' + msg, 10000));
  const localMedia = createLocalMedia(owner, id, cleanups, () => checkPerm('media.local'),
    msg => host.showNotice?.(id + ' · устройство · ' + msg, 10000));
  const rawWebview = createWebviewApi(id, cleanups, () => checkPerm('webview'), {
    checkDevtools: () => { checkPerm('webview'); checkPerm('webview.devtools'); },
    hasDevtools: !enforcedPermissions || enforcedPermissions.has('webview.devtools'),
  });
  const webview = enforcedPermissions && !enforcedPermissions.has('webview')
    ? Object.freeze({
        available: false,
        async create() { throw new Error('нет разрешения плагина: webview'); },
      })
    : rawWebview;
  const native = Object.freeze({
    available: Boolean(managed && (!enforcedPermissions || enforcedPermissions.has('native'))),
    async connect(name = id) {
      checkPerm('native');
      if (name !== id) throw new Error('неверный идентификатор плагина');
      if (!managed) throw new Error('нативная программа не подключена · добавь разрешение native в манифест плагина');
      return managed;
    },
  });
  return {
    ...pluginAccount(id, owner, host, check, controller.signal, { enforcedPermissions, approvedPermissions }),
    assets,
    media: Object.freeze({
      local: localMedia,
      cloud: remoteMedia('/app/api/plugins/media', 'облако', 'media.cloud'),
      shared: remoteMedia('/app/api/plugins/media/shared', 'общие медиа', 'media.shared'),
    }),
    webview,
    db: Object.freeze({
      local: make(local, 'устройство', 'db.local'),
      cloud: make(remote('/app/api/plugins/db', 'db.cloud'), 'облако', 'db.cloud'),
      shared: make(remote('/app/api/plugins/db/shared', 'db.shared'), 'общая база', 'db.shared'),
    }),
    native,
  };
}
