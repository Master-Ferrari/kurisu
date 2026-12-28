// Unified download helper for Amadeus Desktop (native Save As dialog),
// Amadeus Android (native progress-bar notification -> Downloads/Amadeus),
// and standard Web browsers (fallback <a download>).

function fmtDownloadBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 б';
  if (n < 1024) return `${Math.round(n)} б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} кб`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} мб`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} гб`;
}

export function formatDownloadProgressNotice(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const name = String(ev.name || 'файл').trim() || 'файл';
  const stage = String(ev.stage || '');
  const downloaded = Number(ev.downloaded || 0);
  const total = Number(ev.total || 0);
  const percent = Number.isFinite(Number(ev.percent))
    ? Math.max(0, Math.min(100, Math.round(Number(ev.percent))))
    : total > 0
      ? Math.max(0, Math.min(100, Math.round((downloaded * 100) / total)))
      : 0;

  if (stage === 'downloading') {
    if (total > 0) {
      return `скачивание ${name} · ${percent}% (${fmtDownloadBytes(downloaded)} / ${fmtDownloadBytes(total)})`;
    }
    if (downloaded > 0) {
      return `скачивание ${name} · ${fmtDownloadBytes(downloaded)}…`;
    }
    return `скачивание ${name}…`;
  }
  if (stage === 'done') {
    const loc = String(ev.location || '').trim();
    return loc ? `сохранено в ${loc}: ${name}` : `сохранено: ${name}`;
  }
  if (stage === 'cancelled') {
    return `загрузка отменена: ${name}`;
  }
  if (stage === 'error') {
    const err = String(ev.error || 'ошибка загрузки').trim();
    return `ошибка скачивания ${name}: ${err}`;
  }
  return '';
}

export function getDownloadNoticeKey(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const id = ev.id !== undefined && ev.id !== null ? String(ev.id).trim() : '';
  if (id) return `download:${id}`;
  const name = String(ev.name || '').trim();
  return name ? `download:name:${name}` : 'download:active';
}

export function createDownloadNoticeHandler(showNotice, { nowFn = Date.now } = {}) {
  const recentTerminalByName = new Map();
  let lastErrorRecord = null;
  const TERMINAL_TTL_MS = 10000;

  const prune = (now) => {
    for (const [k, rec] of recentTerminalByName) {
      if (now - rec.ts > TERMINAL_TTL_MS) recentTerminalByName.delete(k);
    }
    if (lastErrorRecord && now - lastErrorRecord.ts > TERMINAL_TTL_MS) {
      lastErrorRecord = null;
    }
  };

  const handleEvent = (ev) => {
    const msg = formatDownloadProgressNotice(ev);
    if (!msg) return;
    const stage = String(ev?.stage || '');
    const key = getDownloadNoticeKey(ev);
    const isProgress = stage === 'downloading';
    const ttl = isProgress ? 6000 : stage === 'error' ? 5000 : 4000;
    if (!isProgress) {
      const now = nowFn();
      prune(now);
      const cleanName = String(ev?.name || '').trim();
      const rec = { key, stage, ts: now };
      if (cleanName) recentTerminalByName.set(cleanName, rec);
      if (stage === 'error') lastErrorRecord = rec;
    }
    showNotice?.(msg, ttl, { key, ...(isProgress ? { silent: true } : {}) });
  };

  const consumeTerminalKey = (name, stage) => {
    const now = nowFn();
    prune(now);
    const clean = String(name || '').trim();
    if (clean) {
      const rec = recentTerminalByName.get(clean);
      if (rec && (!stage || rec.stage === stage)) {
        recentTerminalByName.delete(clean);
        if (lastErrorRecord && lastErrorRecord.key === rec.key) lastErrorRecord = null;
        return rec.key;
      }
    }
    if (stage === 'error' && lastErrorRecord) {
      const key = lastErrorRecord.key;
      lastErrorRecord = null;
      return key;
    }
    return '';
  };

  return { handleEvent, consumeTerminalKey };
}

export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < arr.length; i += step) {
    binary += String.fromCharCode(...arr.subarray(i, i + step));
  }
  return btoa(binary);
}

export async function streamBlobBase64(blob, chunkSize, onChunk) {
  const size = Number(blob?.size || 0);
  if (size === 0) return true;
  const step = Math.max(64 * 1024, Number(chunkSize) || 512 * 1024);
  for (let offset = 0; offset < size; offset += step) {
    const slice = blob.slice(offset, Math.min(size, offset + step));
    const buf = await slice.arrayBuffer();
    const ok = await onChunk(bytesToBase64(new Uint8Array(buf)), Math.min(size, offset + step), size);
    if (ok === false) return false;
  }
  return true;
}

export async function saveBlobNative(blob, filename, { native = null, android = null, showNotice = null } = {}) {
  const safeName = String(filename || 'file').trim() || 'file';

  if (native?.beginSaveBlob && native?.writeSaveBlobChunk && native?.finishSaveBlob) {
    const started = await native.beginSaveBlob(safeName);
    if (!started || started.cancelled || !started.id) {
      return { handled: true, cancelled: true };
    }
    const label = started.name || safeName;
    const key = `download:${started.id}`;
    showNotice?.(`сохранение: ${label}…`, 5000, { key, silent: true });
    try {
      await streamBlobBase64(blob, 768 * 1024, async (b64) => {
        await native.writeSaveBlobChunk(started.id, b64);
      });
      const res = await native.finishSaveBlob(started.id);
      showNotice?.(`сохранено: ${res?.name || label}`, 4000, { key });
      return { handled: true, saved: true, name: res?.name || label, path: res?.path || '' };
    } catch (err) {
      try {
        await native.abortSaveBlob?.(started.id);
      } catch {}
      throw err;
    }
  }

  if (android?.beginBlobDownload && android?.writeBlobChunk && android?.finishBlobDownload) {
    const id = Number(android.beginBlobDownload(safeName, blob?.type || '', Number(blob?.size || 0)));
    if (!(id > 0)) {
      throw new Error('не удалось начать сохранение файла');
    }
    showNotice?.(`скачивание: ${safeName}…`, 4000, { key: `download:${id}`, silent: true });
    try {
      const completed = await streamBlobBase64(blob, 512 * 1024, (b64) => {
        return Boolean(android.writeBlobChunk(id, b64));
      });
      if (!completed) {
        return { handled: true, cancelled: true };
      }
      const ok = Boolean(android.finishBlobDownload(id));
      if (!ok) {
        throw new Error('не удалось сохранить файл');
      }
      return { handled: true, saved: true, name: safeName };
    } catch (err) {
      try {
        android.abortBlobDownload?.(id, String(err?.message || err || 'ошибка сохранения'));
      } catch {}
      throw err;
    }
  }

  return { handled: false };
}

function defaultTriggerAnchor(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'file';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export async function downloadFileSmart(
  file,
  {
    native = null,
    android = null,
    ownerFiles = null,
    showNotice = null,
    consumeDownloadNoticeKey = null,
    triggerAnchor = defaultTriggerAnchor,
    fetchImpl = typeof fetch === 'function' ? fetch : null,
    locationHref = typeof location !== 'undefined' ? location.href : 'https://localhost/',
  } = {},
) {
  const filename = String(file?.name || 'file').trim() || 'file';

  // 1. Owner device files (fetched in chunks via ownerFiles bridge).
  if (file?.ownerDevice && !file?.url?.startsWith('blob:')) {
    if (!ownerFiles?.read) return { handled: false };
    // On Desktop, open Save As dialog BEFORE pulling remote chunks so cancel is instant.
    if (native?.beginSaveBlob && native?.writeSaveBlobChunk && native?.finishSaveBlob) {
      let started;
      try {
        started = await native.beginSaveBlob(filename);
      } catch (err) {
        showNotice?.(`ошибка скачивания: ${err?.message || err}`, 5000);
        return { handled: true, error: true };
      }
      if (!started || started.cancelled || !started.id) {
        return { handled: true, cancelled: true };
      }
      const label = started.name || filename;
      const key = `download:${started.id}`;
      showNotice?.(`скачивание: ${label}…`, 6000, { key, silent: true });
      try {
        const blob = await ownerFiles.read(file);
        await streamBlobBase64(blob, 768 * 1024, async (b64) => {
          await native.writeSaveBlobChunk(started.id, b64);
        });
        const res = await native.finishSaveBlob(started.id);
        showNotice?.(`сохранено: ${res?.name || label}`, 4000, { key });
        return { handled: true, saved: true, name: res?.name || label, path: res?.path || '' };
      } catch (err) {
        try {
          await native.abortSaveBlob?.(started.id);
        } catch {}
        showNotice?.(String(err?.message || err), 5000, { key });
        return { handled: true, error: true };
      }
    }

    try {
      const blob = await ownerFiles.read(file);
      if (android?.beginBlobDownload && android?.writeBlobChunk && android?.finishBlobDownload) {
        return await saveBlobNative(blob, filename, { android, showNotice });
      }
      const url = URL.createObjectURL(blob);
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      triggerAnchor(url, filename);
      showNotice?.(`скачивание: ${filename}`);
      return { handled: true, saved: true, name: filename };
    } catch (err) {
      showNotice?.(String(err?.message || err), 5000);
      return { handled: true, error: true };
    }
  }

  const rawUrl = String(file?.downloadUrl || file?.url || '').trim();
  if (!rawUrl) return { handled: false };

  // 2. In-memory blob: or data: URLs (Mermaid/KaTeX diagrams, local previews, already-loaded owner blobs).
  if (rawUrl.startsWith('blob:') || rawUrl.startsWith('data:')) {
    if (native?.beginSaveBlob && native?.writeSaveBlobChunk && native?.finishSaveBlob && fetchImpl) {
      let started;
      try {
        started = await native.beginSaveBlob(filename);
      } catch (err) {
        showNotice?.(`ошибка скачивания: ${err?.message || err}`, 5000);
        return { handled: true, error: true };
      }
      if (!started || started.cancelled || !started.id) {
        return { handled: true, cancelled: true };
      }
      const label = started.name || filename;
      const key = `download:${started.id}`;
      showNotice?.(`сохранение: ${label}…`, 5000, { key, silent: true });
      try {
        const resp = await fetchImpl(rawUrl);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const blob = await resp.blob();
        await streamBlobBase64(blob, 768 * 1024, async (b64) => {
          await native.writeSaveBlobChunk(started.id, b64);
        });
        const res = await native.finishSaveBlob(started.id);
        showNotice?.(`сохранено: ${res?.name || label}`, 4000, { key });
        return { handled: true, saved: true, name: res?.name || label, path: res?.path || '' };
      } catch (err) {
        try {
          await native.abortSaveBlob?.(started.id);
        } catch {}
        showNotice?.(`ошибка скачивания: ${err?.message || err}`, 5000, { key });
        return { handled: true, error: true };
      }
    }

    if (android?.beginBlobDownload && android?.writeBlobChunk && android?.finishBlobDownload && fetchImpl) {
      try {
        const resp = await fetchImpl(rawUrl);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const blob = await resp.blob();
        return await saveBlobNative(blob, filename, { android, showNotice });
      } catch (err) {
        showNotice?.(`ошибка скачивания: ${err?.message || err}`, 5000);
        return { handled: true, error: true };
      }
    }

    triggerAnchor(rawUrl, filename);
    showNotice?.(`скачивание: ${filename}`);
    return { handled: true, saved: true, name: filename };
  }

  // 3. Regular HTTP(S) or relative /app/... URLs.
  if (native?.saveDownloadUrl) {
    try {
      const res = await native.saveDownloadUrl(rawUrl, filename);
      if (res?.cancelled) {
        return { handled: true, cancelled: true };
      }
      const finalName = res?.name || filename;
      const doneKey = consumeDownloadNoticeKey?.(finalName, 'done') || '';
      if (!doneKey) {
        showNotice?.(`сохранено: ${finalName}`, 4000);
      }
      return { handled: true, saved: true, name: finalName, path: res?.path || '' };
    } catch (err) {
      const errKey = consumeDownloadNoticeKey?.(filename, 'error') || '';
      if (!errKey) {
        const msg = typeof err === 'string' ? err : err?.message || 'ошибка скачивания';
        showNotice?.(`ошибка скачивания: ${msg}`, 5000);
      }
      return { handled: true, error: true };
    }
  }

  if (android?.downloadUrl) {
    try {
      const resolvedUrl = new URL(rawUrl, locationHref).href;
      const id = Number(android.downloadUrl(resolvedUrl, filename));
      if (!(id > 0)) {
        showNotice?.('не удалось начать загрузку', 4000);
        return { handled: true, error: true };
      }
      return { handled: true, started: true, id, name: filename };
    } catch (err) {
      showNotice?.(`ошибка скачивания: ${err?.message || err}`, 5000);
      return { handled: true, error: true };
    }
  }

  triggerAnchor(rawUrl, filename);
  showNotice?.(`скачивание: ${filename}`);
  return { handled: true, saved: true, name: filename };
}
