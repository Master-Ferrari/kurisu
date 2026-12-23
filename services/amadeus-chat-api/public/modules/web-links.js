const webLinkOpeners = new Map();
let webLinkOpenersVersion = 0;

const BLOCKED_EXTERNAL_SCHEMES = new Set([
  'javascript:',
  'vbscript:',
  'data:',
  'blob:',
  'file:',
  'amadeus:',
  'conversation:',
  'explorer:',
  'http:',
  'https:',
]);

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

export function isUnsafeUriScheme(scheme) {
  const s = String(scheme || '').trim().toLowerCase().replace(/:$/, '');
  return s === 'javascript' || s === 'vbscript' || s === 'data' || s === 'blob';
}

export function parseExternalAppUrl(url) {
  const raw = String(url || '').trim();
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return null;
  let target;
  try {
    target = new URL(raw);
  } catch {
    return null;
  }
  const proto = String(target.protocol || '').toLowerCase();
  if (!/^[a-z][a-z0-9+.-]*:$/.test(proto)) return null;
  if (BLOCKED_EXTERNAL_SCHEMES.has(proto)) return null;
  return target.href;
}

export function openExternalAppLink(url) {
  const href = parseExternalAppUrl(url);
  if (!href) return false;

  if (typeof window !== 'undefined' && typeof window.runtime?.BrowserOpenURL === 'function') {
    window.runtime.BrowserOpenURL(href);
    return true;
  }
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const a = document.createElement('a');
    a.href = href;
    a.rel = 'noopener noreferrer';
    a.style.display = 'none';
    const parent = document.body || document.documentElement;
    if (parent && typeof parent.appendChild === 'function') {
      parent.appendChild(a);
      a.click();
      a.remove?.();
      return true;
    }
    a.click();
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(href, '_blank', 'noopener,noreferrer');
    return true;
  }
  return false;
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

