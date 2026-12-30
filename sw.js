/* Service worker for Household List.
 *
 * Goal: the app opens and shows the cached list even with no network. Sync
 * needs relays (WSS) and can't work offline — but the local-first design means
 * the UI works against IndexedDB and reconnects when you're back online.
 *
 * Caching strategy:
 *  - navigations        → network-first, fall back to cached index.html if
 *                          the network fails, answers 5xx, or takes over
 *                          NAV_TIMEOUT_MS
 *  - everything is same-origin now: the dependencies are bundled into
 *    vendor/ and the fonts are self-hosted, so there is no third-party
 *    branch left. Static assets → cache-first (versioned and
 *                          immutable, so this is safe and gives instant offline)
 *  - same-origin assets  → cache-first with network fallback
 *
 * Relay WebSocket traffic is never touched — those aren't fetches, and stale
 * list data must always come from IndexedDB + live merge, never from here.
 *
 * Bump CACHE_VERSION to force clients onto a new app shell.
 */

const CACHE_VERSION = 'v40';
const SHELL = `shell-${CACHE_VERSION}`;

// Shop wifi and one bar of signal don't fail, they hang, and iOS waits about a
// minute before giving up. Past this, open the copy we already have.
const NAV_TIMEOUT_MS = 3000;

// Resolve relative to the SW's own scope so this works under a subpath
// (e.g. GitHub Pages: /repo/).
const toUrl = (p) => new URL(p, self.registration.scope).toString();

// The app cannot open offline without these, so the install fails if either
// does. The browser then keeps the previous worker and its complete cache, and
// tries again later.
const REQUIRED_ASSETS = ['./index.html', './vendor/deps.js'].map(toUrl);

const SHELL_ASSETS = [
  './vendor/jsqr.js',
  './vendor/qrcode.js',
  './vendor/fonts/bricolagegrotesque-v10-3y9K6as8bTXq_nANBjzKo3IeZx8z6up5BeSl9D4dj_x9PpZBMlGGInHEVA.woff2',
  './vendor/fonts/bricolagegrotesque-v10-3y9K6as8bTXq_nANBjzKo3IeZx8z6up5BeSl9D4dj_x9PpZBMlGIInE.woff2',
  './vendor/fonts/spacemono-v17-i7dPIFZifjKcF5UAWdDRYE98RWq7.woff2',
  './vendor/fonts/spacemono-v17-i7dPIFZifjKcF5UAWdDRYEF8RQ.woff2',
  './vendor/fonts/spacemono-v17-i7dMIFZifjKcF5UAWdDRaPpZUFuaHjyV.woff2',
  './vendor/fonts/spacemono-v17-i7dMIFZifjKcF5UAWdDRaPpZUFWaHg.woff2',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './icon-192-maskable.png',
  './icon-512-maskable.png',
  './apple-touch-icon.png',
].map(toUrl);

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL);
      // 'reload' skips the HTTP cache, which could hand us the previous release.
      const add = (u) => cache.add(new Request(u, { cache: 'reload' }));
      await Promise.all(REQUIRED_ASSETS.map(add));
      // Best-effort: a missing optional asset shouldn't abort the install.
      await Promise.allSettled(SHELL_ASSETS.map(add));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL]);
      for (const key of await caches.keys()) {
        if (!keep.has(key)) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // App navigations (including the Share Target GET, whose query string the
  // page reads from location.search) → network-first, cached shell fallback.
  if (req.mode === 'navigate') {
    event.respondWith(openApp(req));
    return;
  }

  // Versioned, immutable third-party assets → cache-first.
  // Same-origin static assets (icons, etc.) → cache-first.
  if (url.origin === self.location.origin) {
    event.respondWith(cacheFirst(req, SHELL));
  }
});

async function openApp(req) {
  const cache = await caches.open(SHELL);
  const cached = await cache.match(toUrl('./index.html'));
  const network = fetch(req);
  if (!cached) return network;            // nothing to fall back to, so wait
  // A server error page is no more use than no answer at all.
  const usable = network.then((res) => (res.status >= 500 ? cached : res), () => cached);
  let timer;
  const timeout = new Promise((r) => { timer = setTimeout(() => r(cached), NAV_TIMEOUT_MS); });
  try { return await Promise.race([usable, timeout]); }
  finally { clearTimeout(timer); }
}

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  try {
    const res = await fetch(req);
    // Cache successful and opaque (cross-origin no-cors) responses alike.
    if (res && (res.ok || res.type === 'opaque')) {
      cache.put(req, res.clone());
    }
    return res;
  } catch (err) {
    return hit || Response.error();
  }
}
