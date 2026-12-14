const MAX_CANVAS_DIM = 8192;
const VIDEO_LOAD_TIMEOUT_MS = 8000;

export function isVideoMedia(file) {
  if (!file) return false;
  if (file.kind === 'video') return true;
  if (/^video\//i.test(String(file.mime || ''))) return true;
  return /\.(?:mp4|webm|mov|mkv|m4v|ogv)(?:$|[?#])/i.test(String(file.name || file.url || ''));
}

export function isGifMedia(file) {
  if (!file) return false;
  if (/^image\/gif\b/i.test(String(file.mime || ''))) return true;
  if (/\.gif(?:$|[?#])/i.test(String(file.name || ''))) return true;
  if (/\.gif(?:$|[?#])/i.test(String(file.url || ''))) return true;
  return false;
}

export function isSvgMedia(file) {
  if (!file) return false;
  if (/^image\/svg\+xml\b/i.test(String(file.mime || ''))) return true;
  if (/^data:image\/svg\+xml\b/i.test(String(file.url || ''))) return true;
  if (/\.svg(?:$|[?#])/i.test(String(file.name || ''))) return true;
  if (/\.svg(?:$|[?#])/i.test(String(file.url || ''))) return true;
  return false;
}

function fitDimensions(width, height, scale = 1) {
  const baseW = Math.max(1, Math.round(Number(width || 0) * scale));
  const baseH = Math.max(1, Math.round(Number(height || 0) * scale));
  if (baseW <= MAX_CANVAS_DIM && baseH <= MAX_CANVAS_DIM) {
    return { width: baseW, height: baseH };
  }
  const ratio = Math.min(MAX_CANVAS_DIM / baseW, MAX_CANVAS_DIM / baseH);
  return {
    width: Math.max(1, Math.round(baseW * ratio)),
    height: Math.max(1, Math.round(baseH * ratio)),
  };
}

function drawSourceToPngBlob(source, width, height, { documentObj = globalThis.document, scale = 1 } = {}) {
  return new Promise((resolve, reject) => {
    if (!documentObj?.createElement) {
      reject(new Error('canvas недоступен'));
      return;
    }
    const dims = fitDimensions(width, height, scale);
    const canvas = documentObj.createElement('canvas');
    canvas.width = dims.width;
    canvas.height = dims.height;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) {
      reject(new Error('2d контекст недоступен'));
      return;
    }
    try {
      ctx.drawImage(source, 0, 0, dims.width, dims.height);
    } catch (err) {
      reject(err);
      return;
    }
    if (typeof canvas.toBlob !== 'function') {
      reject(new Error('toBlob недоступен'));
      return;
    }
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('не удалось закодировать изображение'));
      }, 'image/png');
    } catch (err) {
      reject(err);
    }
  });
}

function loadImageElement(src, { ImageCtor = globalThis.Image, crossOrigin = '' } = {}) {
  return new Promise((resolve, reject) => {
    if (!ImageCtor) {
      reject(new Error('Image недоступен'));
      return;
    }
    const img = new ImageCtor();
    if (crossOrigin) img.crossOrigin = crossOrigin;
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('не удалось загрузить изображение'));
    img.src = src;
  });
}

async function blobToPngBlob(
  blob,
  {
    documentObj = globalThis.document,
    createImageBitmapFn = globalThis.createImageBitmap,
    ImageCtor = globalThis.Image,
    URLObj = globalThis.URL,
    isSvg = false,
  } = {}
) {
  if (!isSvg && typeof createImageBitmapFn === 'function') {
    let bitmap = null;
    try {
      bitmap = await createImageBitmapFn(blob);
      const w = bitmap.width || 1;
      const h = bitmap.height || 1;
      return await drawSourceToPngBlob(bitmap, w, h, { documentObj });
    } catch {
      // Fall through to Image decoding below
    } finally {
      try {
        bitmap?.close?.();
      } catch {}
    }
  }

  if (!URLObj?.createObjectURL) {
    throw new Error('URL.createObjectURL недоступен');
  }
  const objectUrl = URLObj.createObjectURL(blob);
  try {
    const img = await loadImageElement(objectUrl, { ImageCtor });
    const w = img.naturalWidth || img.width || 640;
    const h = img.naturalHeight || img.height || 360;
    const scale = isSvg && w <= 1200 && h <= 1200 ? 2 : 1;
    return await drawSourceToPngBlob(img, w, h, { documentObj, scale });
  } finally {
    try {
      URLObj.revokeObjectURL?.(objectUrl);
    } catch {}
  }
}

async function fetchMediaBlob(url, { fetchFn = globalThis.fetch } = {}) {
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch недоступен');
  }
  const isDataUrl = /^data:/i.test(url);
  const resp = await fetchFn(url, isDataUrl ? undefined : { credentials: 'include' });
  if (!resp?.ok) {
    throw new Error(`HTTP ${resp?.status || 'error'}`);
  }
  return await resp.blob();
}

async function captureImageElementToPng(mediaEl, { documentObj = globalThis.document, isSvg = false } = {}) {
  if (!mediaEl) return null;
  const tag = String(mediaEl.tagName || '').toUpperCase();
  if (tag !== 'IMG' || !mediaEl.complete) return null;
  const w = mediaEl.naturalWidth || mediaEl.width || 0;
  const h = mediaEl.naturalHeight || mediaEl.height || 0;
  if (!w || !h) return null;
  const scale = isSvg && w <= 1200 && h <= 1200 ? 2 : 1;
  return await drawSourceToPngBlob(mediaEl, w, h, { documentObj, scale });
}

function waitForVideoEvent(videoEl, eventName, timeoutMs = VIDEO_LOAD_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      videoEl.removeEventListener?.(eventName, onOk);
      videoEl.removeEventListener?.('error', onErr);
    };
    const onOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onErr = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('не удалось загрузить кадр видео'));
    };
    videoEl.addEventListener?.(eventName, onOk, { once: true });
    videoEl.addEventListener?.('error', onErr, { once: true });
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('превышено время ожидания кадра видео'));
    }, timeoutMs);
  });
}

async function captureVideoFrameToPng(
  url,
  mediaEl,
  { documentObj = globalThis.document, timeoutMs = VIDEO_LOAD_TIMEOUT_MS } = {}
) {
  const isLiveVideo = String(mediaEl?.tagName || '').toUpperCase() === 'VIDEO';
  if (isLiveVideo && Number(mediaEl.readyState || 0) >= 2 && mediaEl.videoWidth > 0 && mediaEl.videoHeight > 0) {
    try {
      return await drawSourceToPngBlob(mediaEl, mediaEl.videoWidth, mediaEl.videoHeight, { documentObj });
    } catch {
      // Fall through to offscreen capture if tainted or failed
    }
  }

  if (!documentObj?.createElement) {
    throw new Error('video элемент недоступен');
  }
  const offscreen = documentObj.createElement('video');
  offscreen.muted = true;
  offscreen.playsInline = true;
  offscreen.preload = 'auto';
  if (/^https?:\/\//i.test(url)) {
    offscreen.crossOrigin = 'anonymous';
  }
  try {
    const loaded = waitForVideoEvent(offscreen, 'loadeddata', timeoutMs);
    offscreen.src = url;
    offscreen.load?.();
    await loaded;

    const targetTime = isLiveVideo && Number.isFinite(mediaEl.currentTime) && mediaEl.currentTime > 0 ? mediaEl.currentTime : 0;
    if (targetTime > 0 && (!Number.isFinite(offscreen.duration) || targetTime <= offscreen.duration)) {
      const seeked = waitForVideoEvent(offscreen, 'seeked', timeoutMs);
      offscreen.currentTime = targetTime;
      await seeked.catch(() => {});
    }

    const vw = offscreen.videoWidth || 0;
    const vh = offscreen.videoHeight || 0;
    if (!vw || !vh) {
      throw new Error('кадр видео недоступен');
    }
    return await drawSourceToPngBlob(offscreen, vw, vh, { documentObj });
  } finally {
    try {
      offscreen.pause?.();
      offscreen.removeAttribute?.('src');
      offscreen.load?.();
    } catch {}
  }
}

async function resolveImagePngBlob(file, opts) {
  const { mediaEl, documentObj, createImageBitmapFn, ImageCtor, URLObj, fetchFn } = opts;
  const url = String(file?.url || '');
  const svg = isSvgMedia(file);
  const gif = isGifMedia(file);

  if (gif || svg) {
    try {
      const fromEl = await captureImageElementToPng(mediaEl, { documentObj, isSvg: svg });
      if (fromEl) return fromEl;
    } catch {
      // Fall through to fetch / offscreen load
    }
  }

  if (svg && /^data:image\/svg\+xml\b/i.test(url)) {
    const img = await loadImageElement(url, { ImageCtor });
    const w = img.naturalWidth || img.width || 640;
    const h = img.naturalHeight || img.height || 360;
    const scale = w <= 1200 && h <= 1200 ? 2 : 1;
    return await drawSourceToPngBlob(img, w, h, { documentObj, scale });
  }

  try {
    const raw = await fetchMediaBlob(url, { fetchFn });
    if (!gif && !svg && /^image\/png\b/i.test(String(raw.type || ''))) {
      return raw;
    }
    return await blobToPngBlob(raw, {
      documentObj,
      createImageBitmapFn,
      ImageCtor,
      URLObj,
      isSvg: svg || /^image\/svg\+xml\b/i.test(String(raw.type || '')),
    });
  } catch (fetchErr) {
    // Fallback for cross-origin or already-decoded images
    try {
      const fromEl = await captureImageElementToPng(mediaEl, { documentObj, isSvg: svg });
      if (fromEl) return fromEl;
    } catch {}
    try {
      const img = await loadImageElement(url, { ImageCtor, crossOrigin: 'anonymous' });
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w && h) {
        return await drawSourceToPngBlob(img, w, h, { documentObj });
      }
    } catch {}
    throw fetchErr;
  }
}

async function writeClipboardBlob(mime, blobPromise, { clipboard, ClipboardItemCtor }) {
  let blobFailed = false;
  const guarded = Promise.resolve(blobPromise).catch((err) => {
    blobFailed = true;
    throw err;
  });
  try {
    await clipboard.write([new ClipboardItemCtor({ [mime]: guarded })]);
  } catch (writeErr) {
    if (blobFailed) throw writeErr;
    const resolved = await guarded;
    await clipboard.write([new ClipboardItemCtor({ [mime]: resolved })]);
  }
}

export async function copyMediaToClipboard(
  file,
  {
    mediaEl = null,
    clipboard = globalThis.navigator?.clipboard,
    ClipboardItemCtor = globalThis.ClipboardItem,
    fetchFn = globalThis.fetch,
    documentObj = globalThis.document,
    createImageBitmapFn = globalThis.createImageBitmap,
    ImageCtor = globalThis.Image,
    URLObj = globalThis.URL,
    timeoutMs = VIDEO_LOAD_TIMEOUT_MS,
  } = {}
) {
  const url = String(file?.url || '').trim();
  if (!url) {
    return { ok: false, reason: 'missing-url', kind: isVideoMedia(file) ? 'video-frame' : 'image' };
  }
  if (!clipboard?.write || !ClipboardItemCtor) {
    return { ok: false, reason: 'unsupported', kind: isVideoMedia(file) ? 'video-frame' : 'image' };
  }

  const video = isVideoMedia(file);
  const gif = !video && isGifMedia(file);
  const canWriteGif = gif && typeof ClipboardItemCtor.supports === 'function' && ClipboardItemCtor.supports('image/gif');

  if (video) {
    const blobPromise = captureVideoFrameToPng(url, mediaEl, { documentObj, timeoutMs });
    try {
      await writeClipboardBlob('image/png', blobPromise, { clipboard, ClipboardItemCtor });
      return { ok: true, kind: 'video-frame', mime: 'image/png' };
    } catch (err) {
      return { ok: false, kind: 'video-frame', error: err };
    }
  }

  if (canWriteGif) {
    const gifBlobPromise = fetchMediaBlob(url, { fetchFn }).then((raw) =>
      /^image\/gif\b/i.test(String(raw.type || '')) ? raw : new Blob([raw], { type: 'image/gif' })
    );
    try {
      await writeClipboardBlob('image/gif', gifBlobPromise, { clipboard, ClipboardItemCtor });
      return { ok: true, kind: 'gif', mime: 'image/gif' };
    } catch {
      // Fall back to copying a PNG frame if the runtime rejects image/gif at write time
    }
  }

  const pngBlobPromise = resolveImagePngBlob(file, {
    mediaEl,
    documentObj,
    createImageBitmapFn,
    ImageCtor,
    URLObj,
    fetchFn,
  });
  try {
    await writeClipboardBlob('image/png', pngBlobPromise, { clipboard, ClipboardItemCtor });
    return { ok: true, kind: gif ? 'gif-frame' : 'image', mime: 'image/png' };
  } catch (err) {
    return { ok: false, kind: gif ? 'gif-frame' : 'image', error: err };
  }
}
