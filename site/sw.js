// Keeps the page and the tracks available offline. Fresh files are used whenever the network answers.
const CACHE = 'tracce-1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(n => n !== CACHE).map(n => caches.delete(n)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url), own = url.origin === location.origin && !url.pathname.includes('/src/');
  if (e.request.method !== 'GET' || !(own || url.hostname === 'unpkg.com')) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const r = await fetch(e.request);
      if (r.ok) {
        const copy = r.clone();
        e.waitUntil((async () => { if (own && url.search) await cache.delete(e.request, { ignoreSearch: true }); await cache.put(e.request, copy); })());   // one version of a file is enough
      }
      return r;
    } catch (err) {
      const hit = await cache.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      throw err;
    }
  })());
});
