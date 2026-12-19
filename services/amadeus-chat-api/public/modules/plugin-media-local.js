const MiB = 1024 ** 2;
const MAX_FILE_BYTES = 32 * MiB;
const DEFAULT_LIMIT = 256 * MiB;
const MAX_FILES = 1024;
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

let storage;

export function normalizeMediaKey(raw) {
  if (typeof raw !== 'string') throw new TypeError('ключ медиа должен быть строкой');
  const normalized = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.length > 200 || normalized.includes('\0') || normalized.endsWith('/')) {
    throw new TypeError('некорректный ключ медиа (до 200 символов, относительный путь)');
  }
  const parts = normalized.split('/');
  if (parts.length > 8) throw new TypeError('слишком глубокая вложенность ключа медиа (до 8 уровней)');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || !SEGMENT_RE.test(part)) {
      throw new TypeError(`недопустимый сегмент ключа медиа «${part}»`);
    }
  }
  return parts.join('/');
}

async function toBytesAndMime(data, explicitMime = '') {
  let mime = typeof explicitMime === 'string' ? explicitMime.split(';')[0].trim().toLowerCase() : '';
  if (typeof data === 'string') {
    const bytes = new TextEncoder().encode(data);
    return { bytes: bytes.buffer, size: bytes.byteLength, mime: mime || 'text/plain; charset=utf-8' };
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    if (!mime && data.type) mime = data.type.split(';')[0].trim().toLowerCase();
    const buf = await data.arrayBuffer();
    return { bytes: buf, size: buf.byteLength, mime: mime || 'application/octet-stream' };
  }
  if (data instanceof ArrayBuffer) {
    return { bytes: data.slice(0), size: data.byteLength, mime: mime || 'application/octet-stream' };
  }
  if (ArrayBuffer.isView(data)) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return { bytes: copy.buffer, size: copy.byteLength, mime: mime || 'application/octet-stream' };
  }
  throw new TypeError('ожидаются Blob, ArrayBuffer, TypedArray или строка');
}

function openDb() {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('локальное хранилище медиа недоступно в этом окружении'));
  }
  if (!storage) {
    storage = new Promise((resolve, reject) => {
      const req = indexedDB.open('amadeus.plugin.media.v1', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      };
      req.onerror = () => {
        storage = null;
        reject(req.error);
      };
      req.onsuccess = () => resolve(req.result);
    });
  }
  return storage;
}

function metaKey(owner, pluginId) {
  return `${owner}:${pluginId}`;
}

function fileKey(owner, pluginId, key) {
  return `${owner}:${pluginId}:${key}`;
}

function calcUsage(index, limit = DEFAULT_LIMIT) {
  let bytes = 0;
  let count = 0;
  for (const entry of Object.values(index || {})) {
    bytes += Math.max(0, Number(entry?.size || 0));
    count++;
  }
  return { bytes, limit, count, maxCount: MAX_FILES };
}

export function createLocalMedia(owner, pluginId, cleanups, check, notice) {
  const objectUrls = new Set();
  const warnings = new Map();
  cleanups.add(() => {
    for (const u of objectUrls) {
      try { URL.revokeObjectURL(u); } catch {}
    }
    objectUrls.clear();
  });

  function warn(usage) {
    if (!usage?.limit || !notice) return;
    const ratio = usage.bytes / usage.limit;
    const threshold = ratio >= 0.95 ? 95 : ratio >= 0.8 ? 80 : 0;
    if (threshold > (warnings.get('local') || 0)) {
      notice('медиа (устройство) — занято ' + Math.floor(ratio * 100) + '% из ' + Math.round(usage.limit / MiB) + ' МИБ');
    }
    warnings.set('local', threshold);
  }

  async function readIndex() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['meta'], 'readonly');
      const req = tx.objectStore('meta').get(metaKey(owner, pluginId));
      req.onsuccess = () => resolve(req.result && typeof req.result === 'object' ? req.result : {});
      req.onerror = () => reject(req.error);
    });
  }

  async function readEntry(key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['files', 'meta'], 'readonly');
      const metaReq = tx.objectStore('meta').get(metaKey(owner, pluginId));
      const fileReq = tx.objectStore('files').get(fileKey(owner, pluginId, key));
      tx.oncomplete = () => {
        const idx = metaReq.result && typeof metaReq.result === 'object' ? metaReq.result : {};
        const meta = idx[key] || null;
        const buf = fileReq.result;
        if (!meta || !(buf instanceof ArrayBuffer)) return resolve(null);
        resolve({ bytes: buf, meta });
      };
      tx.onerror = () => reject(tx.error);
    });
  }

  return Object.freeze({
    async put(rawKey, data, { mime = '' } = {}) {
      check();
      const key = normalizeMediaKey(rawKey);
      const { bytes, size, mime: resolvedMime } = await toBytesAndMime(data, mime);
      check();
      if (size < 1 || size > MAX_FILE_BYTES) {
        throw new Error('размер медиафайла должен быть от 1 байта до 32 МиБ');
      }
      const db = await openDb();
      try {
        const result = await new Promise((resolve, reject) => {
          const tx = db.transaction(['files', 'meta'], 'readwrite');
          const metaStore = tx.objectStore('meta');
          const fileStore = tx.objectStore('files');
          const mKey = metaKey(owner, pluginId);
          const getMeta = metaStore.get(mKey);
          let outItem = null;
          let outUsage = null;
          getMeta.onsuccess = () => {
            const index = getMeta.result && typeof getMeta.result === 'object' ? { ...getMeta.result } : {};
            const existingSize = Number(index[key]?.size || 0);
            const cur = calcUsage(index);
            const nextCount = cur.count + (index[key] ? 0 : 1);
            const nextBytes = cur.bytes - existingSize + size;
            if (nextCount > MAX_FILES) {
              reject(new Error(`превышен лимит количества файлов (${MAX_FILES})`));
              tx.abort();
              return;
            }
            if (nextBytes > DEFAULT_LIMIT) {
              reject(new Error('достигнут лимит локального хранилища медиа (256 МиБ)'));
              tx.abort();
              return;
            }
            const updatedAt = Date.now();
            outItem = { key, size, mime: resolvedMime, updatedAt };
            index[key] = { size, mime: resolvedMime, updatedAt };
            outUsage = calcUsage(index);
            fileStore.put(bytes, fileKey(owner, pluginId, key));
            metaStore.put(index, mKey);
          };
          tx.onabort = () => reject(tx.error || new Error('запись медиа отменена'));
          tx.onerror = () => reject(tx.error || new Error('ошибка записи медиа'));
          tx.oncomplete = () => resolve({ item: outItem, usage: outUsage });
        });
        check();
        warn(result.usage);
        return result;
      } catch (err) {
        if (err?.name === 'QuotaExceededError') {
          const e = new Error('недостаточно места на устройстве, запись отменена');
          notice?.(e.message);
          throw e;
        }
        throw err;
      }
    },

    async get(rawKey) {
      check();
      const key = normalizeMediaKey(rawKey);
      const entry = await readEntry(key);
      check();
      return entry ? entry.bytes : null;
    },

    async getWithMeta(rawKey) {
      check();
      const key = normalizeMediaKey(rawKey);
      const entry = await readEntry(key);
      check();
      return entry ? { bytes: entry.bytes, ...entry.meta, key } : null;
    },

    async getBlob(rawKey) {
      check();
      const key = normalizeMediaKey(rawKey);
      const entry = await readEntry(key);
      check();
      if (!entry) return null;
      return new Blob([entry.bytes], { type: entry.meta.mime || 'application/octet-stream' });
    },

    async createObjectUrl(rawKey) {
      const blob = await this.getBlob(rawKey);
      if (!blob) return null;
      const url = URL.createObjectURL(blob);
      objectUrls.add(url);
      const revoke = () => {
        if (objectUrls.delete(url)) {
          try { URL.revokeObjectURL(url); } catch {}
        }
      };
      return { url, revoke };
    },

    async delete(rawKey) {
      check();
      const key = normalizeMediaKey(rawKey);
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['files', 'meta'], 'readwrite');
        const metaStore = tx.objectStore('meta');
        const fileStore = tx.objectStore('files');
        const mKey = metaKey(owner, pluginId);
        const getMeta = metaStore.get(mKey);
        let deleted = false;
        let outUsage = null;
        getMeta.onsuccess = () => {
          const index = getMeta.result && typeof getMeta.result === 'object' ? { ...getMeta.result } : {};
          deleted = Boolean(index[key]);
          delete index[key];
          outUsage = calcUsage(index);
          fileStore.delete(fileKey(owner, pluginId, key));
          metaStore.put(index, mKey);
        };
        tx.onerror = () => reject(tx.error || new Error('ошибка удаления медиа'));
        tx.oncomplete = () => resolve({ deleted, key, usage: outUsage });
      });
    },

    async list(prefix = '') {
      check();
      const cleanPrefix = typeof prefix === 'string' ? prefix.trim().replace(/\\/g, '/').replace(/^\/+/, '') : '';
      const index = await readIndex();
      check();
      const items = Object.entries(index)
        .filter(([k]) => !cleanPrefix || k.startsWith(cleanPrefix))
        .map(([k, meta]) => ({
          key: k,
          size: Number(meta?.size || 0),
          mime: String(meta?.mime || 'application/octet-stream'),
          updatedAt: Number(meta?.updatedAt || 0),
        }))
        .sort((a, b) => a.key.localeCompare(b.key));
      return { items, usage: calcUsage(index) };
    },

    async usage() {
      check();
      const index = await readIndex();
      check();
      const info = calcUsage(index);
      warn(info);
      return info;
    },
  });
}
