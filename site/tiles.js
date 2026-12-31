'use strict';
// Pictures and data of the maps kept on the phone. Used by the page (offline.js) and by the service worker, only inside CellGPX.
// "seen": what was looked at, the oldest goes first when there is too much. "kept": areas downloaded on purpose, never removed by itself.
const Tiles = (() => {
  const LIMIT = 500e6, FRESH = 14 * 864e5;
  // Only providers that allow it. Google, Esri and tile.openstreetmap.org are left to the browser and its rules.
  const RULES = [
    [/^https:\/\/tiles\.openfreemap\.org\/planet\/[^/]+\/(\d+\/\d+\/\d+)\.pbf$/, 'ofm/'],
    [/^https:\/\/tiles\.openfreemap\.org\/(planet)$/, 'ofm-'],
    [/^https:\/\/tiles\.openfreemap\.org\/fonts\/(.+)$/, 'font/'],
    [/^https:\/\/s3\.amazonaws\.com\/elevation-tiles-prod\/terrarium\/(.+)$/, 'dem/'],
    [/^https:\/\/[abc]\.tile\.opentopomap\.org\/(.+)$/, 'otm/'],
    [/^https:\/\/[abc]\.tile-cyclosm\.openstreetmap\.fr\/cyclosm\/(.+)$/, 'cyc/'],
    [/^https:\/\/tile\.waymarkedtrails\.org\/(.+)$/, 'wmt/'],
  ];
  const keyOf = url => { for (const [re, p] of RULES) { const m = re.exec(url); if (m) return p + m[1]; } return null; };
  const isPicture = key => /^(otm|cyc|wmt)\//.test(key);
  let opening;
  const db = () => opening ??= new Promise((ok, no) => {
    const r = indexedDB.open('mappe', 1);
    r.onupgradeneeded = () => { for (const s of ['seen', 'kept']) r.result.createObjectStore(s); for (const s of ['seenInfo', 'keptInfo']) r.result.createObjectStore(s); r.result.createObjectStore('areas', { keyPath: 'id' }); };
    r.onsuccess = () => { r.result.onversionchange = () => { r.result.close(); opening = null; }; ok(r.result); };
    r.onerror = () => { opening = null; no(r.error); };
  });
  // One transaction; fn gets the stores and may return a request.
  async function tx(names, mode, fn) {
    const d = await db();
    return new Promise((ok, no) => {
      const t = d.transaction(names, mode), r = fn(...[names].flat().map(n => t.objectStore(n)));
      t.oncomplete = () => ok(r?.result); t.onerror = t.onabort = () => no(t.error || new Error('db'));
    });
  }
  const one = (store, key) => tx(store, 'readonly', s => s.get(key));
  // Vector data is three times smaller when packed.
  const packs = key => /^(ofm|routes)\//.test(key), flow = (data, by) => new Response(new Blob([data]).stream().pipeThrough(by)).arrayBuffer();
  const open = async v => v.gz ? { ...v, data: await flow(v.data, new DecompressionStream('gzip')) } : v;
  async function get(key) {
    const kept = await one('kept', key); if (kept) return { ...await open(kept), kept: true };
    const v = await one('seen', key);
    if (v && Date.now() - v.used > 864e5) tx(['seen', 'seenInfo'], 'readwrite', (s, i) => { v.used = Date.now(); s.put(v, key); i.put([v.data.byteLength, v.used], key); }).catch(() => {});
    return v && open(v);
  }
  let writes = 0;
  // Returns the size on the phone.
  async function put(key, data, type, keep) {
    const gz = packs(key) && data.byteLength > 0; if (gz) data = await flow(data, new CompressionStream('gzip'));
    const now = Date.now(), v = { data, type, gz, at: now, used: now };
    if (keep) await tx(['kept', 'keptInfo', 'seen', 'seenInfo'], 'readwrite', (k, ki, s, si) => { k.put(v, key); ki.put(data.byteLength, key); s.delete(key); si.delete(key); });
    else { await tx(['seen', 'seenInfo'], 'readwrite', (s, i) => { s.put(v, key); i.put([data.byteLength, now], key); }); if (++writes % 200 === 0) await trim(); }
    return data.byteLength;
  }
  async function entries(store) {
    const d = await db();
    return new Promise((ok, no) => { const s = d.transaction(store).objectStore(store), k = s.getAllKeys(), v = s.getAll(); s.transaction.oncomplete = () => ok(k.result.map((key, i) => [key, v.result[i]])); s.transaction.onerror = () => no(s.transaction.error); });
  }
  async function trim(limit = LIMIT) {
    const all = await entries('seenInfo'); let sum = all.reduce((n, [, v]) => n + v[0], 0);
    if (sum <= limit) return sum;
    const drop = []; for (const [k, v] of all.sort((a, b) => a[1][1] - b[1][1])) { if (sum <= limit * 0.9) break; sum -= v[0]; drop.push(k); }
    await tx(['seen', 'seenInfo'], 'readwrite', (s, i) => { for (const k of drop) { s.delete(k); i.delete(k); } });
    return sum;
  }
  const clearSeen = () => tx(['seen', 'seenInfo'], 'readwrite', (s, i) => { s.clear(); i.clear(); });
  const areas = () => tx('areas', 'readonly', s => s.getAll());
  const putArea = a => tx('areas', 'readwrite', s => { s.put(a); });
  async function dropArea(id) {
    const all = await areas(), gone = all.find(a => a.id === id); if (!gone) return;
    const used = new Set(all.filter(a => a.id !== id).flatMap(a => a.keys));
    await tx(['kept', 'keptInfo', 'areas'], 'readwrite', (k, i, a) => { for (const key of gone.keys) if (!used.has(key)) { k.delete(key); i.delete(key); } a.delete(id); });
  }
  const has = async keys => { const d = new Set((await entries('keptInfo')).map(e => e[0])); return keys.filter(k => d.has(k)); };
  return { FRESH, keyOf, isPicture, get, put, one, entries, trim, clearSeen, areas, putArea, dropArea, has };
})();
