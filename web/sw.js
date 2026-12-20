// Keeps the TeX engine and every TeX Live file the editor has fetched, so a
// second visit compiles without downloading them again. The build replaces
// VERSION with a hash of the engine and tree; a new deploy starts a new cache.
const VERSION = '__VERSION__';
const TEX = 'tex-' + VERSION;
const SHELL = 'shell-' + VERSION;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== TEX && k !== SHELL) await caches.delete(k);
  await self.clients.claim();
})()));

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const path = url.pathname.slice(new URL(self.registration.scope).pathname.length);
  if (path.startsWith('engine/') || path.startsWith('tl/')) e.respondWith(cacheFirst(e.request, TEX));
  else e.respondWith(networkFirst(e.request, SHELL));
});

async function cacheFirst(req, name) {
  const cache = await caches.open(name);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone()).catch(() => undefined);
  return res;
}

async function networkFirst(req, name) {
  const cache = await caches.open(name);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone()).catch(() => undefined);
    return res;
  } catch (err) {
    const hit = await cache.match(req);
    if (hit) return hit;
    throw err;
  }
}
