// Minimal pass-through Service Worker for Amadeus iOS/Android PWA standalone support.
// Never caches API/SSE responses so fresh updates always load immediately.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", () => {
  // Network-first transparent pass-through
});
