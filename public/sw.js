/* Clipvoro service worker — app-shell only.
   Safety rules (do not weaken):
   - NEVER cache API responses, downloads or exports: they carry private,
     per-user data and signed media URLs.
   - NEVER intercept non-GET requests.
   - Cloud processing does NOT work offline; offline navigations get the
     cached shell, whose own UI explains the connection state. */
const VERSION = 'cv-shell-v3.1';
const SHELL = [
  '/',
  '/index.html',
  '/landing.html',
  '/app.css',
  '/v3-workspace.css', '/v3-workspace.js',
  '/v3-editor.css', '/v3-editor.js',
  '/v3-spaces.css', '/v3-spaces.js',
  '/v3-account.css', '/v3-account.js',
  '/vendor/lucide.min.js',
  '/vendor/caption-presentation.min.js',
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
    // Only a successful HTML response may refresh the shell — anything else
    // (a JSON, an image, an error page) must never be stored AS /index.html.
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok && (response.headers.get('Content-Type') || '').includes('text/html')) {
            const copy = response.clone();
            caches.open(VERSION).then(cache => cache.put('/index.html', copy));
          }
          return response;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  // Static assets only: stale-while-revalidate for a small allowlist of
  // asset types. Everything else (media, demo videos, unknown paths) goes
  // straight to the network so the shell cache stays small and predictable.
  if (!/\.(?:css|js|mjs|png|jpg|jpeg|webp|ico|ttf|woff|woff2|webmanifest)$/.test(url.pathname)) return;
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
