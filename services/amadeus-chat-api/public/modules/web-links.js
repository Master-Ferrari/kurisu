const webLinkOpeners = new Map();
let webLinkOpenersVersion = 0;

function parseHttpUrl(url) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return null;
  return target.href;
}

export function openWebLinkExternal(url) {
  const href = parseHttpUrl(url);
  if (!href) return;

  if (typeof window !== 'undefined' && typeof window.runtime?.BrowserOpenURL === 'function') {
    window.runtime.BrowserOpenURL(href);
  } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(href, '_blank', 'noopener,noreferrer');
  }
}

export function registerWebLinkOpener(id, handler) {
  const cleanId = String(id || '').trim();
  if (!cleanId) throw new TypeError('registerWebLinkOpener: id is required');
  if (typeof handler !== 'function') throw new TypeError('registerWebLinkOpener: handler must be a function');
  webLinkOpeners.set(cleanId, handler);
  webLinkOpenersVersion++;
  return () => unregisterWebLinkOpener(cleanId, handler);
}

export function unregisterWebLinkOpener(id, handler = null) {
  const cleanId = String(id || '').trim();
  if (!cleanId || !webLinkOpeners.has(cleanId)) return false;
  if (handler && webLinkOpeners.get(cleanId) !== handler) return false;
  webLinkOpeners.delete(cleanId);
  webLinkOpenersVersion++;
  return true;
}

export function hasCustomWebLinkOpener() {
  return webLinkOpeners.size > 0;
}

export function getWebLinkOpenersVersion() {
  return webLinkOpenersVersion;
}

export function openWebLink(url) {
  const href = parseHttpUrl(url);
  if (!href) return;

  const handlers = [...webLinkOpeners.values()].reverse();
  for (const handler of handlers) {
    try {
      const handled = handler(href);
      if (handled !== false) return;
    } catch (err) {
      console.error('[amadeus web-links] custom opener error:', err);
    }
  }
  openWebLinkExternal(href);
}

