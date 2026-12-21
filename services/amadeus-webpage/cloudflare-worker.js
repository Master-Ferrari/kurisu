// Cloudflare Worker: proxies https://amadeus.master-ferrari.com/ (and /site-assets/*)
// to GitHub Pages (https://master-ferrari.github.io/kurisu/) while leaving /app/*, /device/*,
// /snapshots/* and /<user>/<page> untouched in Cloudflare Tunnel.
//
// Bind these exact Worker Routes in Cloudflare Dashboard:
//   amadeus.master-ferrari.com/
//   amadeus.master-ferrari.com/site-assets/*
//   amadeus.master-ferrari.com/robots.txt
//   amadeus.master-ferrari.com/favicon.ico
//   amadeus.master-ferrari.com/favicon.svg
//
// Optional environment variables (Secrets / Variables in Worker settings):
//   PAGES_ORIGIN        - default: "https://master-ferrari.github.io/kurisu"
//   GOATCOUNTER_URL     - e.g. "https://stats.master-ferrari.com"
//   GOATCOUNTER_TOKEN   - GoatCounter API token with "Record pageviews" (count) permission

const DEFAULT_PAGES_ORIGIN = 'https://master-ferrari.github.io/kurisu';

const LANDING_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ');

function sendGoatCounterHit(env, request, hit) {
  const gcUrl = String(env.GOATCOUNTER_URL || '').trim().replace(/\/+$/, '');
  const gcToken = String(env.GOATCOUNTER_TOKEN || '').trim();
  if (!gcUrl || !gcToken) return Promise.resolve();

  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ua = request.headers.get('User-Agent') || '';
  const ref = hit.ref ?? (request.headers.get('Referer') || '');
  const country = request.headers.get('CF-IPCountry') || '';

  const payload = {
    no_sessions: false,
    hits: [
      {
        path: hit.path,
        title: hit.title || 'Amadeus',
        event: Boolean(hit.event),
        ref,
        user_agent: ua,
        ip,
        location: country,
      },
    ],
  };

  return fetch(`${gcUrl}/api/v0/count`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${gcToken}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(4000),
  }).catch(() => {});
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // 1. Lightweight client click events -> GoatCounter on minebot
    if (pathname === '/site-assets/e' && request.method === 'POST') {
      let body = null;
      try {
        body = await request.json();
      } catch {
        return new Response(null, { status: 400 });
      }
      const rawPath = String(body?.path || '').slice(0, 80).replace(/[^a-zA-Z0-9/_-]/g, '');
      const title = String(body?.title || rawPath).slice(0, 80);
      if (rawPath) {
        ctx.waitUntil(
          sendGoatCounterHit(env, request, {
            path: rawPath.startsWith('/') ? rawPath : `/${rawPath}`,
            title,
            event: true,
            ref: '',
          })
        );
      }
      return new Response(null, {
        status: 204,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    // 2. Map allowed landing paths to GitHub Pages
    const pagesBase = String(env.PAGES_ORIGIN || DEFAULT_PAGES_ORIGIN).replace(/\/+$/, '');
    let upstreamPath = null;
    if (pathname === '/' || pathname === '') {
      upstreamPath = '/index.html';
    } else if (pathname === '/favicon.ico' || pathname === '/favicon.svg') {
      upstreamPath = '/site-assets/favicon.svg';
    } else if (pathname === '/robots.txt' || pathname.startsWith('/site-assets/')) {
      upstreamPath = pathname;
    }

    if (!upstreamPath) {
      return new Response('Not Found', { status: 404 });
    }

    // Fire-and-forget pageview on GET /
    if (request.method === 'GET' && (pathname === '/' || pathname === '')) {
      ctx.waitUntil(
        sendGoatCounterHit(env, request, {
          path: '/',
          title: 'Amadeus',
          event: false,
        })
      );
    }

    const upstreamResp = await fetch(`${pagesBase}${upstreamPath}`, {
      method: request.method,
      cf: { cacheEverything: true, cacheTtl: upstreamPath === '/index.html' ? 300 : 3600 },
    });

    const headers = new Headers(upstreamResp.headers);
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (upstreamPath === '/index.html') {
      headers.set('Content-Security-Policy', LANDING_CSP);
      headers.set('Cache-Control', 'public, max-age=300');
    } else if (upstreamPath.startsWith('/site-assets/')) {
      headers.set('Cache-Control', 'public, max-age=3600');
    }

    return new Response(upstreamResp.body, {
      status: upstreamResp.status,
      headers,
    });
  },
};
