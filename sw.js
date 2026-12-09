// ListaCasa · service worker (funciona sin conexión y avisa de versiones nuevas)
const VERSION = '1.0.2';
const CACHE = 'listacasa-' + VERSION;
const SHELL = [
  './', 'index.html', 'styles.css', 'app.js', 'config.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
  'fonts/patrick-hand.woff2', 'fonts/caveat-700.woff2',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('listacasa-') && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => {
  if (e.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === location.origin) {
    if (url.pathname.endsWith('version.json')) return; // siempre a la red
    // primero la red (siempre lo último); si no hay conexión, la copia guardada
    e.respondWith(networkFirst(req, req.mode === 'navigate' ? 'index.html' : null));
    return;
  }
  // librería de Supabase desde el CDN
  if (url.hostname === 'cdn.jsdelivr.net') e.respondWith(cacheFirst(req));
  // el resto (API de Supabase, fotos) va directo a la red
});

async function networkFirst(req, fallback) {
  try {
    const res = fallback ? await fetch(req) : await fetch(req, { cache: 'no-cache' });
    if (res.ok) {
      const c = await caches.open(CACHE);
      c.put(fallback || req, res.clone());
    }
    return res;
  } catch (err) {
    const hit = await caches.match(fallback || req, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(req) {
  const hit = await caches.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    const c = await caches.open(CACHE);
    c.put(req, res.clone());
  }
  return res;
}
