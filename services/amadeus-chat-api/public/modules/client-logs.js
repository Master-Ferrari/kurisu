// Only record known fields. Messages, URLs, DOM ids and stacks can contain private data.
const thumbnail = 'img[data-fm-id^="plg-thumb-"]';
const errorNames = new Set(['TypeError', 'ReferenceError', 'SyntaxError', 'RangeError',
  'SecurityError', 'NetworkError', 'AbortError', 'NotAllowedError', 'QuotaExceededError']);

function errorKind(error) {
  const name = error?.name;
  return errorNames.has(name) ? name : 'Error';
}

export function createClientLogs(win) {
  const events = [];
  const started = Date.now();
  const record = (event, details = {}) => {
    if (events.length >= 100) events.shift();
    events.push({ ms: Date.now() - started, event, ...details });
  };
  const ids = new WeakMap();
  let sequence = 0;
  function preview(img) {
    if (!ids.has(img)) ids.set(img, ++sequence);
    return {
      number: ids.get(img),
      svg: img.src.startsWith('data:image/svg+xml'),
      natural: [img.naturalWidth, img.naturalHeight],
    };
  }

  win.addEventListener('load', e => {
    if (e.target?.matches?.(thumbnail)) record('preview-load', preview(e.target));
  }, true);
  win.addEventListener('error', e => {
    if (e.target?.matches?.(thumbnail)) record('preview-error', preview(e.target));
    else if (e.target === win) {
      const file = /\/app\/(app|modules\/plugins-pane|modules\/plugin-thumbnails|framemono\/index)\.js(?:[?#]|$)/.exec(e.filename)?.[1];
      record('script-error', { kind: errorKind(e.error), file, line: e.lineno, column: e.colno });
    } else if (['IMG', 'SCRIPT', 'LINK', 'VIDEO', 'AUDIO'].includes(e.target?.tagName)) {
      record('resource-error', { tag: e.target.tagName });
    }
  }, true);
  win.addEventListener('unhandledrejection', e => record('unhandled-rejection', { kind: errorKind(e.reason) }));
  win.addEventListener('securitypolicyviolation', e => {
    if (e.effectiveDirective === 'img-src') {
      record('image-csp', { data: e.blockedURI === 'data', enforced: e.disposition === 'enforce' });
    }
  });
  for (const type of ['online', 'offline']) win.addEventListener(type, () => record(type));

  return {
    apiFailure(url, status) {
      record('api-error', { plugins: String(url).startsWith('/app/api/plugins'), status });
    },
    report(client, version) {
      const ua = win.navigator.userAgent;
      const browser = /(?:Edg|Firefox|Chrome|CriOS|FxiOS)\/\d+/.exec(ua)?.[0]
        || /AppleWebKit\/\d+/.exec(ua)?.[0];
      const platform = /Android|iPhone|iPad|Windows|Macintosh|Linux/.exec(ua)?.[0];
      const images = win.document.querySelectorAll(thumbnail);
      const previews = Array.from(images).slice(0, 40).map(img => {
        const { width, height, top, bottom, left, right } = img.getBoundingClientRect();
        const style = win.getComputedStyle(img);
        return {
          ...preview(img),
          complete: img.complete,
          lazy: img.loading === 'lazy',
          size: [Math.round(width), Math.round(height)],
          inViewport: bottom > 0 && right > 0 && top < win.innerHeight && left < win.innerWidth,
          hidden: !width || !height || style.visibility !== 'visible' || style.opacity === '0',
        };
      });
      return JSON.stringify({
        app: 'Amadeus', client, version: /^\d+(\.\d+){0,3}$/.test(version) ? version : undefined,
        browser, platform, viewport: [win.innerWidth, win.innerHeight], dpr: win.devicePixelRatio,
        online: win.navigator.onLine, started: new Date(started).toISOString(), elapsedMs: Date.now() - started,
        previewCount: images.length, previews, events,
      }, null, 2);
    },
  };
}
