'use strict';
// Only inside CellGPX: the map that works without the network, areas downloaded for a trip, all my tracks on the phone.
// Map: OpenFreeMap (its terms allow offline areas up to 3000 tiles and 50 MB, 4 requests at a time). Relief: open terrain tiles on AWS.
// Routes: OpenStreetMap through Overpass, because ready pictures of the routes may not be downloaded in bulk.
const OFM = 'https://tiles.openfreemap.org/', DEM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/', OVERPASS = 'https://overpass-api.de/api/interpreter';
const mb = n => n < 1e6 ? '< 1 MB' : `${nf0.format(n / 1e6)} MB`;
const wait = ms => new Promise(r => setTimeout(r, ms));

/* ---------- is there a network that really answers ---------- */
let online = navigator.onLine, probing = 0;
async function probe() {
  if (probing) return; probing = 1;
  let ok = false;
  if (navigator.onLine) try { ok = (await fetch('devices.json?probe=' + Date.now(), { cache: 'no-store', signal: AbortSignal.timeout(6000) })).ok; } catch { /* no answer */ }
  probing = 0;
  if (ok !== online) { online = ok; netChanged(); }
}
addEventListener('online', probe);
addEventListener('offline', () => { if (online) { online = false; netChanged(); } });
let lastProbe = 0;
map.on('error', () => { if (online && Date.now() - lastProbe > 10000) { lastProbe = Date.now(); probe(); } });
setInterval(() => { if (!online && !document.hidden) probe(); }, 15000);
function netChanged() {
  if (!mapReady) return;
  // Pictures that did not come are asked for again; those of Google and Esri are not kept, so without the network they give way.
  setRaster('base', online || Tiles.keyOf(sample(BASE[base])) ? BASE[base] : null);
  for (const n of over) setRaster('over-' + n, OVER[n]);
  baseChanged();
  toast(online ? 'Di nuovo in rete' : 'Senza rete: mappa del telefono');
}
const sample = def => def.tiles ? def.tiles[0].replace('{z}', 1).replace('{x}', 1).replace('{y}', 1) : '';

/* ---------- the vector map under everything ---------- */
let vector;                            // promise: its layers are on the map
const vectorIds = [];
const script = src => new Promise((ok, no) => { document.head.append(el('script', { src, onload: ok, onerror: no })); });
async function addVector() {
  const [style] = await Promise.all([getJSON('mappa.json'), script('https://unpkg.com/maplibre-contour@0.2.0/dist/index.min.js')]);
  const dem = new mlcontour.DemSource({ url: DEM + '{z}/{x}/{y}.png', encoding: 'terrarium', maxzoom: 12, worker: true });
  dem.setupMaplibre(maplibregl);
  const planet = await getJSON(OFM + 'planet');
  map.addSource('off', { type: 'vector', tiles: planet.tiles, maxzoom: 14, attribution: '© OpenFreeMap, OpenMapTiles, OpenStreetMap' });
  map.addSource('off-dem', { type: 'raster-dem', tiles: [dem.sharedDemProtocolUrl], encoding: 'terrarium', tileSize: 256, maxzoom: 12 });
  map.addSource('off-lines', { type: 'vector', tiles: [dem.contourProtocolUrl({ overzoom: 1, thresholds: { 11: [100, 500], 13: [50, 250], 14: [20, 100] }, elevationKey: 'ele', levelKey: 'level', contourLayer: 'contours' })], maxzoom: 15 });
  const relief = [
    { id: 'off-hill', type: 'hillshade', source: 'off-dem', paint: { 'hillshade-exaggeration': 0.35, 'hillshade-shadow-color': '#4a4436' } },
    { id: 'off-contour', type: 'line', source: 'off-lines', 'source-layer': 'contours', minzoom: 11, paint: { 'line-color': '#a5713c', 'line-opacity': 0.45, 'line-width': ['match', ['get', 'level'], 1, 1.1, 0.5] } },
    { id: 'off-contour-label', type: 'symbol', source: 'off-lines', 'source-layer': 'contours', minzoom: 12, filter: ['>', ['get', 'level'], 0], layout: { 'symbol-placement': 'line', 'text-field': ['to-string', ['get', 'ele']], 'text-font': ['Noto Sans Regular'], 'text-size': 10 }, paint: { 'text-color': '#8a5a2b', 'text-halo-color': '#fff', 'text-halo-width': 1 } }];
  const at = style.findIndex(l => l.id === 'off-waterway_tunnel');
  style.splice(at, 0, ...relief);
  const above = map.getStyle().layers.find(l => l.id !== 'bg' && !l.id.startsWith('off-'))?.id;
  for (const l of style) { map.addLayer({ ...l, layout: { ...l.layout, visibility: 'none' } }, above); vectorIds.push(l.id); }
  addRoutes(above);
}
async function showVector(on) {
  if (!on && !vector) return;
  try { await (vector ??= mapLoad.then(addVector)); } catch (e) { console.error(e); vector = null; if (on) toast('Mappa offline non disponibile'); return; }
  for (const id of vectorIds) show(id, wantVector || on === 'peek');
}
let wantVector = false;
function baseChanged() { wantVector = !online || !!BASE[base].vector; showVector(wantVector); drawRoutes(); }

/* ---------- routes of downloaded areas, for the layers of the menu ---------- */
const ROUTE = { 'Sentieri': '#c8102e', 'Ciclovie': '#1f4fd6', 'MTB': '#b45309', 'Piste da sci': '#0c7bb8' }, SQUARE = 5;      // 1/5 of a degree
const kindOf = t => t.route === 'hiking' || t.route === 'foot' ? 'Sentieri' : t.route === 'bicycle' ? 'Ciclovie' : t.route === 'mtb' ? 'MTB' : t.route === 'ski' || t.route === 'piste' || t['piste:type'] ? 'Piste da sci' : null;
const PISTE = { novice: '#1a9641', easy: '#1f6fd6', intermediate: '#e02020', advanced: '#111', expert: '#111', freeride: '#e0a100' };
function addRoutes(above) {
  map.addSource('off-routes', { type: 'geojson', data: fc() });
  for (const [name, color] of Object.entries(ROUTE)) {
    const id = 'off-route-' + name, filter = ['==', ['get', 'k'], name], layout = { visibility: 'none', 'line-join': 'round', 'line-cap': 'round' };
    map.addLayer({ id, type: 'line', source: 'off-routes', filter, layout, paint: { 'line-color': ['coalesce', ['get', 'c'], color], 'line-opacity': 0.75, 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1.2, 13, 2.6, 17, 6], 'line-offset': { 'Ciclovie': 2, 'MTB': -2 }[name] || 0 } }, above);
    map.addLayer({ id: id + '-t', type: 'symbol', source: 'off-routes', filter: ['all', filter, ['has', 'n']], minzoom: 12, layout: { visibility: 'none', 'symbol-placement': 'line', 'symbol-spacing': 250, 'text-field': ['get', 'n'], 'text-font': ['Noto Sans Bold'], 'text-size': 11 }, paint: { 'text-color': color, 'text-halo-color': '#fff', 'text-halo-width': 1.6 } }, above);
  }
}
let routesOnMap = '';
async function drawRoutes() {
  if (!vector || !map.getSource('off-routes')) return;
  for (const name in ROUTE) for (const s of ['', '-t']) show('off-route-' + name + s, !online && over.includes(name));
  if (online || !over.some(n => ROUTE[n]) || map.getZoom() < 8) return;
  const b = map.getBounds(), keys = [];
  for (let a = Math.floor(b.getSouth() * SQUARE); a <= b.getNorth() * SQUARE; a++) for (let o = Math.floor(b.getWest() * SQUARE); o <= b.getEast() * SQUARE; o++) keys.push(`routes/${a}_${o}`);
  if (routesOnMap === keys.join() || keys.length > 200) return;
  routesOnMap = keys.join();
  const parts = await Promise.all(keys.map(k => Tiles.get(k)));
  if (routesOnMap === keys.join()) map.getSource('off-routes').setData(fc(parts.filter(p => p?.data.byteLength).flatMap(p => JSON.parse(new TextDecoder().decode(p.data)))));
}
map.on('moveend', () => { if (!online) drawRoutes(); });
async function fetchRoutes(key, signal) {
  const [a, o] = key.slice(7).split('_').map(Number), b = [a / SQUARE, o / SQUARE, (a + 1) / SQUARE, (o + 1) / SQUARE].map(v => v.toFixed(3)).join();
  const q = `[out:json][timeout:90];relation[type=route][route~"^(hiking|foot|bicycle|mtb|ski|piste)$"](${b})->.r;.r out body;way(r.r)(${b});out ids geom(${b}) qt;way["piste:type"](${b});out tags geom(${b}) qt;`;
  const r = await fetch(OVERPASS, { method: 'POST', body: new URLSearchParams({ data: q }), signal });
  if (!r.ok) throw new Error('overpass ' + r.status);
  const d = await r.json(); if (/error|timed out/i.test(d.remark || '')) throw new Error(d.remark);
  const names = new Map();             // way -> kind -> signs of its routes
  const add = (id, k, n) => { if (!names.has(id)) names.set(id, new Map()); const m = names.get(id); if (!m.has(k)) m.set(k, new Set()); if (n) m.get(k).add(n); };
  for (const e of d.elements) if (e.type === 'relation') { const k = kindOf(e.tags); if (k) for (const m of e.members) if (m.type === 'way') add(m.ref, k, e.tags.ref || e.tags.name); }
  const lines = new Map(), pistes = new Map();
  for (const e of d.elements) if (e.type === 'way') { lines.set(e.id, e.geometry); if (e.tags?.['piste:type']) { add(e.id, 'Piste da sci', e.tags['piste:name'] || e.tags['piste:ref'] || e.tags.name); pistes.set(e.id, PISTE[e.tags['piste:difficulty']]); } }
  const out = [], r5 = v => Math.round(v * 1e5) / 1e5;
  for (const [id, g] of lines) {
    const parts = [[]]; for (const p of g || []) p ? parts[parts.length - 1].push([r5(p.lon), r5(p.lat)]) : parts.push([]);
    const geometry = { type: 'MultiLineString', coordinates: parts.filter(s => s.length > 1) };
    if (geometry.coordinates.length) for (const [k, n] of names.get(id) || []) out.push({ type: 'Feature', properties: { k, ...(n.size ? { n: [...n].slice(0, 4).join(' · ') } : {}), ...(k === 'Piste da sci' && pistes.get(id) ? { c: pistes.get(id) } : {}) }, geometry });
  }
  return new TextEncoder().encode(JSON.stringify(out)).buffer;
}

/* ---------- areas ---------- */
const X = (lon, z) => (lon + 180) / 360 * 2 ** z, Y = (lat, z) => (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * 2 ** z;
const MAX14 = 900, SIDE_KM = 2;
function boxTiles([w, s, e, n], z, into = new Set()) {
  const max = 2 ** z - 1, c = v => Math.max(0, Math.min(max, Math.floor(v)));
  for (let x = c(X(w, z)); x <= c(X(e, z)); x++) for (let y = c(Y(n, z)); y <= c(Y(s, z)); y++) into.add(`${z}/${x}/${y}`);
  return into;
}
const near = ([lon, lat]) => { const dy = SIDE_KM / 110.54, dx = SIDE_KM / (111.32 * Math.cos(lat * Math.PI / 180)); return [lon - dx, lat - dy, lon + dx, lat + dy]; };
// Boxes: the screen, or one small box around every step of a track.
function plan(boxes) {
  const keys = [], z14 = new Set(); for (const b of boxes) boxTiles(b, 14, z14);
  for (let z = 0; z < 14; z++) { const s = new Set(); for (const b of boxes) boxTiles(b, z, s); for (const t of s) { keys.push('ofm/' + t); if (z <= 12) keys.push('dem/' + t + '.png'); } }
  for (const t of z14) keys.push('ofm/' + t);
  const sq = new Set(); for (const [w, s, e, n] of boxes) for (let a = Math.floor(s * SQUARE); a <= n * SQUARE; a++) for (let o = Math.floor(w * SQUARE); o <= e * SQUARE; o++) sq.add(`routes/${a}_${o}`);
  keys.push(...sq);
  for (const f of ['Regular', 'Italic', 'Bold']) for (const r of ['0-255', '256-511', '8192-8447', '9472-9727']) keys.push(`font/Noto%20Sans%20${f}/${r}.pbf`);
  return { keys, size14: z14.size };
}
let job = null;                        // the download going on
async function run(area) {
  if (job) return toast('Un altro scaricamento è in corso');
  const stop = new AbortController(); job = { area, stop, done: 0, all: area.keys.length }; drawOffline();
  try {
    const have = new Set(await Tiles.has(area.keys)), todo = area.keys.filter(k => !have.has(k)); job.done = have.size;
    const planet = await (await fetch(OFM + 'planet')).json(), url = k => k.startsWith('ofm/') ? planet.tiles[0].replace('{z}/{x}/{y}', k.slice(4)) : k.startsWith('dem/') ? DEM + k.slice(4) : OFM + 'fonts/' + k.slice(5);
    let bytes = 0, failed = 0;
    const load = async k => {
      for (let i = 0; ; i++) try {
        let data, type = 'application/x-protobuf';
        if (k.startsWith('routes/')) data = await fetchRoutes(k, stop.signal);
        else {
          const r = await fetch(url(k), { headers: { Accept: 'application/x-area' }, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(30000)]) });
          if (!r.ok && r.status !== 404) throw new Error(r.status);
          data = r.ok ? await r.arrayBuffer() : new ArrayBuffer(0); if (k.startsWith('dem/')) type = 'image/png';
        }
        const size = await Tiles.put(k, data, type, true); area.size += size; if (k.startsWith('ofm/')) bytes += size;
        job.done++; return;
      } catch (e) {
        if (stop.signal.aborted || e.name === 'QuotaExceededError') throw e;
        if (i >= 2) { failed++; return; }
        await wait(k.startsWith('routes/') ? 15000 * (i + 1) : 2000 * (i + 1));
      }
    };
    const worker = async list => { while (list.length) { if (bytes > 50e6) throw new Error('grande'); if (failed > 20) throw new Error('rete'); await load(list.shift()); drawOffline(); } };
    const routes = todo.filter(k => k.startsWith('routes/')), rest = todo.filter(k => !k.startsWith('routes/'));
    const results = await Promise.allSettled([worker(rest), worker(rest), worker(rest), worker(rest), worker(routes)]);
    const bad = results.find(r => r.status === 'rejected'); if (bad) throw bad.reason;
    if (failed) throw new Error('rete');
    area.ready = true; toast('Zona scaricata: ' + area.name);
  } catch (e) {
    console.warn('area', e);
    toast(stop.signal.aborted ? 'Interrotto' : e.message === 'grande' ? 'Limite di 50 MB: scarica il resto a parte' : e.name === 'QuotaExceededError' ? 'Memoria del telefono piena' : 'Rete debole: premi Riprendi più tardi');
  }
  await Tiles.putArea(area).catch(() => {}); job = null; routesOnMap = ''; drawOffline();
}
const shortDay = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short' });
// The largest place on the screen, from the vector map: it lies under the pictures, so nothing flickers.
async function placeName(b) {
  await showVector('peek'); if (!map.getSource('off')) return;
  for (let i = 0; i < 12 && (i < 1 || !map.isSourceLoaded('off')); i++) await wait(500);
  const c = map.getCenter(), found = map.querySourceFeatures('off', { sourceLayer: 'place' }), w = { city: 0, town: 1, village: 2, hamlet: 3 };
  if (!wantVector) showVector(false);
  const [best] = found.filter(f => f.properties.class in w && f.geometry.type === 'Point' && b[0] < f.geometry.coordinates[0] && f.geometry.coordinates[0] < b[2] && b[1] < f.geometry.coordinates[1] && f.geometry.coordinates[1] < b[3])
    .map(f => ({ n: f.properties['name:it'] || f.properties.name, s: w[f.properties.class] * 10 + Math.hypot(f.geometry.coordinates[0] - c.lng, f.geometry.coordinates[1] - c.lat) })).sort((x, y) => x.s - y.s);
  return best?.n;
}
async function startArea(name, boxes, big) {
  if (job) return toast('Un altro scaricamento è in corso');
  if (!online) return toast('Serve la rete per scaricare');
  const p = plan(boxes);
  if (p.size14 > MAX14) return toast(big);
  const box = boxes.reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
  const label = name || `${await placeName(box) || 'Zona'}, ${shortDay.format(new Date())}`;
  const area = { id: Date.now(), name: label, box, keys: p.keys, size: 0, ready: false };
  await Tiles.putArea(area); await run(area);
}
const screenBox = () => { const b = map.getBounds(); return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]; };
async function trackArea(t) {
  const steps = []; let q;             // detail has every point of the selected track; a box every 300 m is enough
  for (const p of detail || []) if (!q || p.k !== q.k || gone(q, p) > 0.3) { steps.push(near([p.lon, p.lat])); q = p; }
  if (!steps.length) return toast('Dettagli non disponibili');
  await startArea(title(t), steps, 'Traccia troppo lunga: scarica la mappa per zone');
}

/* ---------- all my tracks on the phone ---------- */
let tracksLeft = null, syncing = false;
async function keepTracks() {
  if (syncing || !online || !navigator.serviceWorker.controller) return; syncing = true;
  try {
    const want = await getJSON('data/files.json'), have = store.get('files', {}), todo = Object.keys(want).filter(f => have[f] !== want[f]).sort((a, b) => a.startsWith('data/t/') - b.startsWith('data/t/'));
    // The first page was loaded before the service worker, so the libraries are asked for once more.
    for (const e of document.querySelectorAll('script[src*="unpkg.com"], link[href*="unpkg.com"]')) await (await fetch(e.src || e.href)).arrayBuffer();
    await showVector('peek'); if (!wantVector) showVector(false);
    const cache = await caches.open('tracce-1');
    for (const f in have) if (!want[f]) { await cache.delete(f, { ignoreSearch: true }); delete have[f]; }
    tracksLeft = todo.length; drawOffline(); let n = 0, bad = 0;
    const worker = async () => { while (todo.length && bad < 5) { const f = todo.shift(); try { const r = await fetch(`${f}?h=${want[f]}`); if (!r.ok) throw 0; await r.arrayBuffer(); have[f] = want[f]; tracksLeft--; if (++n % 50 === 0) { store.set('files', have); drawOffline(); } } catch { bad++; } } };
    await Promise.all([1, 2, 3, 4, 5, 6].map(worker)); store.set('files', have);
  } catch { /* next time */ }
  syncing = false; drawOffline();
}

/* ---------- menu ---------- */
const offBox = el('div'), areaButton = el('button', { className: 'wide', textContent: 'Scarica questa zona' }), offInfo = el('small'), offList = el('div'), seenRow = el('div', { className: 'row2' });
{
  const last = [...panel.querySelectorAll('input[name=base]')].pop().closest('label');       // the menu shows maps first
  const hr = el('hr'); last.after(hr, el('small', { textContent: 'Senza rete' }), offBox);
  offBox.append(areaButton, offInfo, offList, seenRow);
}
areaButton.onclick = () => startArea('', [screenBox()], 'Zona troppo grande: ingrandisci la mappa');
let offTimer = 0;
function drawOffline() { if (!offTimer) offTimer = setTimeout(() => { offTimer = 0; renderOffline().catch(e => console.warn(e)); }, 400); }
async function renderOffline() {
  if (panel.hidden) return;
  const n = plan([screenBox()]).size14, all = await Tiles.areas(), seen = (await Tiles.entries('seenInfo')).reduce((s, [, v]) => s + v[0], 0) + APP.oldMapBytes();
  areaButton.disabled = !!job || n > MAX14 || !online;
  offInfo.textContent = [job ? '' : n > MAX14 ? 'Ingrandisci la mappa per scaricare la zona' : `Mappa, rilievo, sentieri, ciclovie, MTB e piste: circa ${mb(8e6 + n * AVERAGE)}`,
    tracksLeft ? `Tracce: ancora ${tracksLeft} da salvare` : tracksLeft === 0 ? 'Tracce: tutte sul telefono' : '', window.unsent?.() || ''].filter(Boolean).join('\n');
  offList.replaceChildren(...all.sort((a, b) => b.id - a.id).map(a => {
    const mine = job?.area.id === a.id, go = el('button', { className: 'link name', textContent: a.name }), end = el('button', { className: 'icon', textContent: '✕' });
    go.onclick = () => { panel.hidden = true; map.fitBounds(a.box, { padding: 30 }); };
    end.setAttribute('aria-label', (mine ? 'Interrompi ' : 'Elimina ') + a.name);
    end.onclick = async () => { if (mine) return job.stop.abort(); if (confirm(`Eliminare la mappa scaricata «${a.name}»?`)) { await Tiles.dropArea(a.id); routesOnMap = ''; drawOffline(); } };
    const resume = el('button', { className: 'link', textContent: 'Riprendi' }); resume.onclick = () => run(a);
    return el('div', { className: 'row2' }, go, mine ? el('small', { textContent: `${Math.floor(100 * job.done / job.all)}%` }) : a.ready ? el('small', { textContent: mb(a.size) }) : resume, end);
  }));
  const clear = el('button', { className: 'link', textContent: 'Svuota' });
  clear.onclick = async () => { await Tiles.clearSeen(); APP.clearOldMap(); toast('Fatto: zone e tracce restano'); drawOffline(); };
  seenRow.replaceChildren(el('small', { textContent: `Mappe viste: ${mb(seen)}` }), clear);
}
const AVERAGE = 32e3;                  // bytes of a square of about 1.7 km with everything that belongs to it
$('#layers button').addEventListener('click', drawOffline);
map.on('moveend', drawOffline);
{ // the same for one track
  const b = el('button', { textContent: 'Scarica mappa' }); b.dataset.a = 'map'; $('.actions').append(b);
  b.onclick = e => { e.stopPropagation(); trackArea(selected); };
}

/* ---------- me on the map ---------- */
// The recorded line ends at the last point, up to 10 seconds ago: a thin line joins it to where I am now.
let here = null;
function drawHead() {
  if (!map.getSource('head')) return;
  const t = tracks.find(t => t.live?.phone && t.id === `live-${t.live.id}`), p = t?.pts[t.pts.length - 1];
  const ok = p && here && visible(t) && !extra.length && Date.now() / 1000 - p.t < 180 && gone(p, here) < 0.5;
  map.getSource('head').setData(fc(ok ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[p.lon, p.lat], [here.lon, here.lat]] } }] : []));
}
locator.on('geolocate', e => { here = { lat: e.coords.latitude, lon: e.coords.longitude }; drawHead(); });
setInterval(() => { if (!document.hidden) drawHead(); }, 2000);

mapLoad.then(() => wait(0)).then(() => {
  map.addSource('head', { type: 'geojson', data: fc() });
  map.addLayer({ id: 'head', type: 'line', source: 'head', layout: { 'line-cap': 'round' }, paint: { 'line-color': LIVE, 'line-width': WIDTH, 'line-opacity': 0.8 } });
  if (!location.hash && !window.sharedOpen && (!APP.imports || JSON.parse(APP.imports()).every(m => m.kept))) locator.trigger();      // a shared track is looked at first
  if (online) baseChanged(); else netChanged();
  Tiles.trim().catch(() => {}); navigator.storage?.persist?.();
});
navigator.serviceWorker?.ready.then(() => setTimeout(keepTracks, 5000));
addEventListener('online', () => setTimeout(keepTracks, 5000));
