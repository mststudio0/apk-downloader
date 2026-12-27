/* APKHA service worker — v1
   Goal: instant repeat visits + installability. Zero server cost.
   Strategy:
   - static assets (logo, css, js, icons): cache-first
   - pages & API: network-only (always fresh) */
const CACHE = "apkha-static-v10";
const ASSETS = [
  "/assets/logo.svg",
  "/assets/favicon.svg",
  "/assets/style.css",
  "/assets/app.js",
  "/manifest.webmanifest"
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.pathname.startsWith("/api/")) return;
  if (!ASSETS.includes(url.pathname)) return; // pages stay network-fresh
  e.respondWith(
    caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
      return res;
    }))
  );
});
