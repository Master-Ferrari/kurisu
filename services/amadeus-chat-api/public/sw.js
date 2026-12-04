// Minimal pass-through Service Worker for Amadeus iOS/Android PWA standalone support.
// Never caches API/SSE responses so fresh updates always load immediately.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// A returning web/PWA client can show the offline hint before the hosted UI loads.
const offlinePage = () => new Response(`<!doctype html><html lang="ru">
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Amadeus</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#130e20;color:#eee2ee;font:14px monospace}
main{position:relative;text-align:center}a{position:absolute;top:2em;left:50%;transform:translateX(-50%);color:#ffb4d1;text-decoration:none}
</style><main>проверь vpn<a href="/app/">(повторить)</a></main></html>`,
  { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.mode !== "navigate" || request.method !== "GET" || url.origin !== self.location.origin || !/^\/app\/?$/.test(url.pathname)) return;
  event.respondWith((async () => {
    let timer;
    try {
      return await Promise.race([
        fetch(request),
        new Promise(resolve => { timer = setTimeout(() => resolve(offlinePage()), 3000); }),
      ]);
    } catch {
      return offlinePage();
    } finally {
      clearTimeout(timer);
    }
  })());
});
