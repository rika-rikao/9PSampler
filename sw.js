const CACHE_NAME = 'cuepad-pwa-v17-djpads'; // ←更新を反映させるためバージョンを上げる
const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './qrcode.js',
  './manifest.json',
  './icon.svg',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', (e) => {
  // v9: cache.addAll() is all-or-nothing — if ONE asset 404s (e.g. an
  // upload missing a file), install fails entirely and the OLD service
  // worker keeps serving the OLD cache forever, which strands users on
  // a stale/broken build. Cache each asset independently instead.
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        ASSETS.map((url) =>
          // { cache: 'no-store' } is essential: a plain cache.add()
          // may be satisfied by the browser HTTP cache and pin a
          // STALE (previous version) body into the NEW cache — we
          // reproduced exactly that cross-version poisoning (the v9
          // cache ended up holding the v8 app.js). Always pull the
          // precache from the network.
          cache.add(new Request(url, { cache: 'no-store' }))
            .catch((err) => console.warn('SW precache skipped:', url, err))
        )
      )
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  // Delete every cache except the current version, then take control.
  // Combined with the versioned CACHE_NAME this prevents old/new file
  // mixes (e.g. new index.html with an old app.js from a prior cache).
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network First（GitHub Pages更新時にすぐ反映され、オフライン時はキャッシュを使う）
// { cache: 'no-cache' } forces revalidation: a default fetch() from a
// service worker can be answered by the HTTP cache with a
// heuristically-fresh STALE body, which silently defeats network-first
// right after a deploy (reproduced locally — see README v9).
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' })
      .then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const clone = res.clone();
          caches.open(CACHE_NAME)
            .then((cache) => cache.put(e.request, clone))
            .catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        // v9: match ONLY the current version's cache. A bare
        // caches.match() searches every cache on the origin, so a
        // leftover old-version cache could serve a stale app.js next
        // to a new index.html (the classic old/new mix). Scoping the
        // lookup to CACHE_NAME makes a mix impossible.
        const cache = await caches.open(CACHE_NAME);
        const hit = await cache.match(e.request, { ignoreSearch: true });
        if (hit) return hit;
        if (e.request.mode === 'navigate') {
          const shell = await cache.match('./index.html');
          if (shell) return shell;
        }
        return Response.error();
      })
  );
});
