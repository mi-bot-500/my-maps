// Keeps the page and the tracks available offline. Fresh files are used whenever the network answers.
// Inside CellGPX (sw.js?app) it also keeps the maps that were looked at, see tiles.js.
importScripts('tiles.js');
const CACHE = 'tracce-1', APP = new URL(location).searchParams.has('app');
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(n => n !== CACHE).map(n => caches.delete(n)))).then(() => self.clients.claim())));
// With a weak signal an old copy after some seconds is better than an answer that never comes.
const within = (ms, promise) => Promise.race([promise, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), ms))]);
async function page(e, own, url) {
  const cache = await caches.open(CACHE), old = () => cache.match(e.request, { ignoreSearch: own });
  if (!own) { const hit = await old(); if (hit) return hit; }            // a library: its address names the version
  const load = fetch(e.request).then(r => {
    if (r.ok) {
      const copy = r.clone();
      e.waitUntil((async () => { if (own) await cache.delete(e.request, { ignoreSearch: true }); await cache.put(e.request, copy); })());   // one version of a file is enough
    }
    return r;
  });
  const hit = APP && !url.searchParams.has('h') && await old();
  try { return await (hit ? within(navigator.onLine ? 4000 : 1, load) : load); } catch (err) {
    load.catch(() => {});
    const copy = hit || await old();
    if (copy) return copy;
    throw err;
  }
}
const EMPTY = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='), c => c.charCodeAt(0));
async function tile(e, key) {
  const old = await Tiles.get(key).catch(() => null), answer = v => new Response(v.data, { headers: { 'Content-Type': v.type || 'application/octet-stream' } });
  if (old && key !== 'ofm-planet' && (old.kept || Date.now() - old.at < Tiles.FRESH)) return answer(old);
  try {
    if (!navigator.onLine) throw new Error('offline');
    const r = await (old ? within(5000, fetch(e.request)) : fetch(e.request));
    if (r.ok) { const copy = r.clone(); e.waitUntil(copy.arrayBuffer().then(d => Tiles.put(key, d, r.headers.get('Content-Type'), key === 'ofm-planet' || key.startsWith('font/'))).catch(() => {})); }
    else if (old && r.status >= 500) return answer(old);
    return r;
  } catch (err) {
    if (old) return answer(old);
    // Nothing here: the downloaded map below shows through instead of an enlarged blur.
    if (Tiles.isPicture(key)) return new Response(EMPTY, { headers: { 'Content-Type': 'image/png' } });
    throw err;
  }
}
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url), own = url.origin === location.origin && !url.pathname.includes('/src/');
  if (e.request.method !== 'GET' || url.searchParams.has('probe') || e.request.headers.get('accept') === 'application/x-area') return;
  if (own || url.hostname === 'unpkg.com') return e.respondWith(page(e, own, url));
  const key = APP && Tiles.keyOf(e.request.url);
  if (key) e.respondWith(tile(e, key));
});
