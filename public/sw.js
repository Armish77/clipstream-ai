/* Clipvoro service worker — app-shell only.
   Safety rules (do not weaken):
   - NEVER cache API responses, downloads or exports: they carry private,
     per-user data and signed media URLs.
   - NEVER intercept non-GET requests.
   - Cloud processing does NOT work offline; offline navigations get the
     cached shell, whose own UI explains the connection state. */
const VERSION = 'cv-shell-v1';
const SHELL = [
  '/',
  '/index.html',
  '/landing.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(VERSION).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Private / dynamic surfaces: always straight to the network, never cached.
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/downloads') || url.pathname.startsWith('/exports')) return;

  if (request.mode === 'navigate') {
    // Network-first for pages; the cached shell is the offline fallback.
    event.respondWith(
      fetch(request)
        .then(response => {
          const copy = response.clone();
          caches.open(VERSION).then(cache => cache.put('/index.html', copy));
          return response;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  // Static assets: stale-while-revalidate.
  event.respondWith(
    caches.match(request).then(cached => {
      const network = fetch(request).then(response => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(VERSION).then(cache => cache.put(request, copy));
        }
        return response;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
