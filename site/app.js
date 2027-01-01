'use strict';
const SETS = { daily: 'CellGPX', archive: 'MyTracks', firebase: 'Firebase', google: 'Google My Maps', downloaded: 'Scaricati' };
const WAYS = { foot: 'A piedi', bike: 'Bici', car: 'Auto', moto: 'Moto', water: 'Acqua', ski: 'Sci' };
const DAYS = 30;                       // daily tracks shown by default
const $ = (s, el = document) => el.querySelector(s);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('tracce.' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('tracce.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
// Inside the CellGPX app: its bridge gives today's track straight from the phone, and offline.js keeps maps and tracks there.
const APP = window.CellGPX;
const dark = matchMedia('(prefers-color-scheme:dark)');
const css = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const nf = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 });
const nf0 = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 0 });
const monthName = new Intl.DateTimeFormat('it-IT', { month: 'long', timeZone: 'UTC' });
const longDay = new Intl.DateTimeFormat('it-IT', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const day = d => new Date(d + 'T00:00:00Z');

let tracks = [], byId = new Map(), limit = '', editsDone = {};
const findOf = t => plain([t.name, t.group, t.file, t.about, t.date, t.date && longDay.format(day(t.date)), ...(t.notes || []).map(n => n[2])].filter(Boolean).join(' '));
let shown = store.get('shown', {});    // id -> true/false, only where it differs from the default
let solo = null;                       // Set of ids: a temporary view, not saved
let selected = null, detail = null, bySet = {}, filtered = [];
const loaded = {};                     // set -> promise of its lines
const openGroups = new Set(store.get('open', []));

/* ---------- visibility ---------- */
const manyPlaces = t => /\/(Google сохранённые места|Закладки MAPS\.ME 2016-2020)\.gpx$/.test(t.file.normalize('NFC'));   // the places saved in Google Maps and MAPS.ME are a layer of their own, off at first
const byDefault = t => (t.set === 'archive' && !manyPlaces(t)) || ((t.set === 'daily' || t.set === 'firebase') && t.date >= limit);
const isOn = t => shown[t.id] ?? byDefault(t);
function turn(list, on) {
  for (const t of list) if (byDefault(t) === on) delete shown[t.id]; else shown[t.id] = on;
  store.set('shown', shown);
}
const visible = t => solo ? solo.has(t.id) : isOn(t);

/* ---------- ways of moving ---------- */
let ways = new Set(store.get('ways', Object.keys(WAYS)).filter(w => WAYS[w]));   // the ticked ones
const allWays = () => ways.size === Object.keys(WAYS).length;
// Downloaded tracks were not travelled, so this filter leaves them alone.
const wayOk = t => allWays() || t.set === 'downloaded' || t.live || Object.keys(t.by || {}).some(w => ways.has(w.split('-')[0]));
const kmOf = t => allWays() || !t.by ? t.km : Object.entries(t.by).reduce((s, [w, km]) => s + (ways.has(w.split('-')[0]) ? km : 0), 0);

/* ---------- filters ---------- */
const F = { q: $('#q'), from: $('#from'), to: $('#to'), kmin: $('#kmin'), kmax: $('#kmax'), inview: $('#inview'), noted: $('#noted') };
const plain = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
function passes() {
  const words = plain(F.q.value).split(/\s+/).filter(Boolean);
  const kmin = parseFloat(F.kmin.value), kmax = parseFloat(F.kmax.value), b = F.inview.checked ? map.getBounds() : null;
  return t => wayOk(t) && words.every(w => t.find.includes(w))
    && (!F.from.value || (t.date && t.date >= F.from.value)) && (!F.to.value || (t.date && t.date <= F.to.value))
    && !(t.km < kmin) && !(t.km > kmax) && (!F.noted.checked || t.notes || t.about)
    && (!b || (t.box[0] <= b.getEast() && t.box[2] >= b.getWest() && t.box[1] <= b.getNorth() && t.box[3] >= b.getSouth()));
}

/* ---------- map ---------- */
const g = l => ({ tiles: [0, 1, 2, 3].map(n => `https://mt${n}.google.com/vt/lyrs=${l}&x={x}&y={y}&z={z}`), max: 20, by: '© Google' });
const BASE = {
  'Google Rilievo': g('p'), 'Google Satellite': g('s'), 'Google Ibrido': g('y'),
  'Esri Satellite': { tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'], max: 19, by: '© Esri' },
  'OpenStreetMap': { tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], max: 19, by: '© OpenStreetMap' },
  'Topografica': { tiles: ['a', 'b', 'c'].map(s => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`), max: 17, by: '© OpenTopoMap, OpenStreetMap' },
  'Ciclabile': { tiles: ['a', 'b', 'c'].map(s => `https://${s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png`), max: 19, by: '© CyclOSM, OpenStreetMap' },
};
if (APP) BASE['Mappa offline'] = { vector: true };    // drawn by offline.js
const marked = kind => ({ tiles: [`https://tile.waymarkedtrails.org/${kind}/{z}/{x}/{y}.png`], max: 18, by: '© Waymarked Trails' });
const OVER = { 'Sentieri': marked('hiking'), 'Ciclovie': marked('cycling'), 'MTB': marked('mtb'), 'Piste da sci': marked('slopes') };
let base = store.get('base', 'Google Rilievo'), over = store.get('over', []).filter(n => OVER[n]);
if (!BASE[base]) base = 'Google Rilievo';

const view = store.get('view', null);
const map = new maplibregl.Map({
  container: 'map', center: view?.c ?? [10.65, 45.7], zoom: view?.z ?? 8, maxZoom: 19, dragRotate: false, pitchWithRotate: false,
  attributionControl: false, style: { version: 8, glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf', sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#dfe5de' } }] },
});
let mapReady = false;                  // the list works before the map is ready
const mapLoad = new Promise(r => map.once('load', r));
map.touchZoomRotate.disableRotation();
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
const locator = new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true });
map.addControl(locator, 'top-right');
map.addControl(new maplibregl.ScaleControl(), 'bottom-left');
map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');

function setRaster(kind, def) {
  if (!mapReady) return;
  if (map.getLayer(kind)) map.removeLayer(kind);
  if (map.getSource(kind)) map.removeSource(kind);
  if (!def || def.vector) return;
  map.addSource(kind, { type: 'raster', tiles: def.tiles, tileSize: 256, maxzoom: def.max, attribution: def.by });
  const above = (kind === 'base' && map.getStyle().layers.find(l => /^(over|sky)-/.test(l.id))?.id) || 'radio';
  map.addLayer({ id: kind, type: 'raster', source: kind }, map.getLayer(above) ? above : undefined);
}
const fc = (features = []) => ({ type: 'FeatureCollection', features });
const WIDTH = ['interpolate', ['linear'], ['zoom'], 6, 1.6, 12, 3.2, 16, 5];
const lineLayers = () => Object.keys(SETS).map(s => 'lines-' + s);
const LIVE = '#e4002b';
const lineColor = s => s === 'firebase' ? ['case', ['has', 'live'], LIVE, wayColor()] : s === 'downloaded' ? css('--downloaded') : wayColor();
const wayColor = () => $('#color').value === 'year'
  ? ['case', ['has', 'year'], ['interpolate', ['linear'], ['get', 'year'], 2013, '#5b2a86', 2017, '#2563eb', 2020, '#0b9a75', 2023, '#e0a100', 2026, '#d92626'], '#777']
  : ['match', ['get', 'way'], ...Object.keys(WAYS).flatMap(w => [w, css('--' + w)]), css('--other')];

// The icon a person chose for a place, drawn as a picture because the map has no emoji font.
map.on('styleimagemissing', ({ id }) => {
  const c = el('canvas', { width: 56, height: 56 }), x = c.getContext('2d');
  x.beginPath(); x.arc(28, 28, 25, 0, 7); x.fillStyle = '#fff'; x.fill(); x.lineWidth = 3; x.strokeStyle = '#1c2623'; x.stroke();
  x.font = '30px sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(id, 28, 30);
  if (!map.hasImage(id)) map.addImage(id, x.getImageData(0, 0, 56, 56), { pixelRatio: 2 });
});
function addLayers() {
  for (const s of Object.keys(SETS).reverse()) map.addSource(s, { type: 'geojson', data: fc(), tolerance: 0.5 });
  map.addSource('radio', { type: 'geojson', data: fc() }); map.addSource('heat', { type: 'geojson', data: fc(), tolerance: 0.5 });
  map.addLayer({ id: 'radio', type: 'fill', source: 'radio', layout: { visibility: 'none' }, paint: { 'fill-color': ['match', ['get', 'c'], ...SIGNAL.flatMap(([k, , color]) => [k, color]), '#000'], 'fill-opacity': 0.55, 'fill-outline-color': 'rgba(0,0,0,0)' } });
  map.addLayer({ id: 'radio-edge', type: 'line', source: 'radio', layout: { visibility: 'none' }, paint: { 'line-color': ['match', ['get', 'c'], ...SIGNAL.flatMap(([k, , color]) => [k, color]), '#000'], 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 2.5, 12, 1], 'line-opacity': 0.8 } });
  // Every passage adds a thin transparent coat: the more often, the stronger.
  const heat = (id, color, opacity, a, b, c) => map.addLayer({ id, type: 'line', source: 'heat', layout: { visibility: 'none', 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': color, 'line-opacity': opacity, 'line-blur': ['interpolate', ['linear'], ['zoom'], 6, 1, 14, 4], 'line-width': ['interpolate', ['linear'], ['zoom'], 6, a, 12, b, 16, c] } });
  heat('heat-wide', '#ffb300', 0.35, 3, 7, 16); heat('heat-core', '#c1121f', 0.1, 2, 5, 11);
  map.addLayer({ id: 'case-downloaded', type: 'line', source: 'downloaded', layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': '#4a3b00', 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 2.8, 12, 5, 16, 7], 'line-opacity': 0.75 } });
  for (const s of ['downloaded', 'google', 'daily', 'archive', 'firebase']) map.addLayer({
    id: 'lines-' + s, type: 'line', source: s, layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': lineColor(s), 'line-width': WIDTH, 'line-opacity': 0.8 } });
  map.addSource('poi', { type: 'geojson', data: fc(), attribution: '© OpenStreetMap' });
  for (const k of Object.keys(POI).reverse()) map.addLayer({ id: 'poi-' + k, type: 'symbol', source: 'poi', minzoom: POI[k][2], filter: ['==', ['get', 'k'], k],
    layout: { visibility: 'none', 'icon-image': POI[k][0], 'icon-size': 0.8, 'icon-padding': 0 } });
  for (const s of ['sel', 'dot', 'notes']) map.addSource(s, { type: 'geojson', data: fc() });
  const wide = d => ['interpolate', ['linear'], ['zoom'], 6, 3 + d, 12, 5 + d, 16, 7 + d];
  map.addLayer({ id: 'sel-case', type: 'line', source: 'sel', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#fff', 'line-width': wide(4) } });
  map.addLayer({ id: 'sel', type: 'line', source: 'sel', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#e11d48', 'line-width': wide(0) } });
  map.addLayer({ id: 'notes', type: 'circle', source: 'notes', paint: { 'circle-radius': 6, 'circle-color': '#ffd43b', 'circle-stroke-color': '#1c2623', 'circle-stroke-width': 1.5 } });
  map.addLayer({ id: 'icons', type: 'symbol', source: 'notes', filter: ['has', 'icon'], layout: { 'icon-image': ['get', 'icon'], 'icon-allow-overlap': true } });
  map.addLayer({ id: 'dot', type: 'circle', source: 'dot', paint: { 'circle-radius': 6, 'circle-color': '#fff', 'circle-stroke-color': '#e11d48', 'circle-stroke-width': 3 } });
}

function decode(str) {
  const out = []; let i = 0, lat = 0, lon = 0;
  const next = () => { let b, shift = 0, r = 0; do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << shift; shift += 5; } while (b >= 32); return r & 1 ? ~(r >> 1) : r >> 1; };
  while (i < str.length) { lat += next(); lon += next(); out.push([lon / 1e5, lat / 1e5]); }
  return out;
}
// The site lets files live 10 minutes in the cache: asking whether they changed keeps the lists and the lines of one version.
const getJSON = async url => { const r = await fetch(url, url.startsWith('data/') ? { cache: 'no-cache' } : {}); if (!r.ok) throw new Error(`${url}: ${r.status}`); return r.json(); };
function loadSet(s) {
  return loaded[s] ??= getJSON(`data/${s}.json`).then(lines => {
    for (const t of tracks) if (t.set === s && !t.live && !t.local) {
      const parts = new Map();
      (lines[t.id] || []).forEach((l, i) => { const w = t.ways?.[i] || ''; parts.has(w) ? parts.get(w).push(l) : parts.set(w, [l]); });
      t.geo = [...parts].map(([way, list]) => ({ type: 'Feature', properties: { id: t.id, way, ...(t.date ? { year: +t.date.slice(0, 4) } : {}) },
        geometry: { type: 'MultiLineString', coordinates: list.map(decode) } }));
    }
  }).catch(e => { delete loaded[s]; toast('Errore di caricamento: ' + SETS[s]); throw e; });
}
/* ---------- extra maps: mobile coverage and places travelled often ---------- */
// Classes of the CellGPX study: a SIM covers a place when at least half of the measurements there are usable.
const SIGNAL = [['S', 'Vodafone e TIM', '#5f9e6e'], ['V', 'Solo Vodafone', '#e02020'], ['T', 'Solo TIM', '#1f6fd6'], ['B', 'Nessuna', '#222222']];
let extra = store.get('extra', []).filter(n => ['radio', 'heat'].includes(n)).slice(0, 1), radioData;      // one at a time
const show = (id, on) => map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
// The usual lines would cover these maps, so they step aside; a selected track stays.
function drawExtra() { for (const id of ['case-downloaded', ...lineLayers()]) show(id, !extra.length); drawRadio(); drawHeat(); draw(); }
async function drawRadio() {
  const on = extra.includes('radio');
  if (on && !radioData) {
    radioData = getJSON('data/radio.json').then(d => map.getSource('radio').setData(fc(d.places.map(([x, y, days, v, t, nv, nt]) => {
      const w = x * d.cell / d.kx, e = (x + 1) * d.cell / d.kx, s = y * d.cell / d.ky, n = (y + 1) * d.cell / d.ky;
      return { type: 'Feature', properties: { c: v >= 50 ? (t >= 50 ? 'S' : 'V') : t >= 50 ? 'T' : 'B', days, v, t, nv, nt }, geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] } };
    }))));
    radioData.catch(() => { radioData = null; toast('Errore di caricamento: segnale mobile'); });
  }
  show('radio', on); show('radio-edge', on);
}
async function drawHeat() {
  const on = extra.includes('heat');
  for (const id of ['heat-wide', 'heat-core']) show(id, on);
  if (!on) return;
  // All my dated tracks that pass the filters, also those not ticked in the list; planned routes have no date.
  await Promise.all(['daily', 'archive'].map(s => loadSet(s).catch(() => {})));
  const list = filtered.filter(t => ['daily', 'archive'].includes(t.set) && t.date && t.geo && (!solo || solo.has(t.id))), key = [...ways, ...list.map(t => t.id)].join();
  if (drawn.heat !== key) { drawn.heat = key; map.getSource('heat').setData(fc(list.flatMap(t => t.geo.filter(f => allWays() || ways.has(f.properties.way))))); }
}
/* ---------- useful places of OpenStreetMap ---------- */
const POI = { hut: ['🛏️', 'Rifugi', 9], shelter: ['🛖', 'Bivacchi e ripari', 10], pass: ['⛰️', 'Passi', 10], water: ['💧', 'Acqua', 12], parking: ['🅿️', 'Parcheggi sentieri', 11] };
let poi = store.get('poi', []).filter(k => POI[k]), poiSquares;
const poiLoaded = new Map();           // square -> its places
async function drawPoi() {
  for (const k in POI) show('poi-' + k, poi.includes(k));
  if (!poi.length || map.getZoom() < Math.min(...poi.map(k => POI[k][2]))) return;
  try {
    poiSquares ??= getJSON('data/poi.json').then(l => new Set(l)); const have = await poiSquares, b = map.getBounds(), want = [];
    for (let a = Math.floor(b.getSouth()); a <= b.getNorth(); a++) for (let o = Math.floor(b.getWest()); o <= b.getEast(); o++) if (have.has(`${a}_${o}`) && !poiLoaded.has(`${a}_${o}`)) want.push(`${a}_${o}`);
    if (!want.length) return;
    for (const q of want) poiLoaded.set(q, []);
    await Promise.all(want.map(async q => { try { poiLoaded.set(q, await getJSON(`data/poi/${q}.json`)); } catch (e) { poiLoaded.delete(q); throw e; } }));
  } catch { poiSquares = poiSquares && await poiSquares.catch(() => null) ? poiSquares : null; toast('Errore di caricamento: punti utili'); }
  map.getSource('poi').setData(fc([...poiLoaded.values()].flat().map(([k, lon, lat, name, x]) => ({ type: 'Feature', properties: { k: k === 'spring' ? 'water' : k, spring: k === 'spring', name, ...x }, geometry: { type: 'Point', coordinates: [lon, lat] } }))));
}
function sayPoi(f) {
  const p = f.properties, [lon, lat] = f.geometry.coordinates, c = el('div'), row = (...x) => c.append(el('div', {}, ...x));
  const what = p.k === 'water' ? (p.spring ? 'Sorgente, potabilità non indicata' : 'Acqua potabile') : { hut: 'Rifugio', shelter: 'Bivacco o riparo', pass: 'Passo', parking: 'Parcheggio vicino a un sentiero' }[p.k];
  c.append(el('strong', { textContent: p.name || what }));
  if (p.name) row(what);
  if (p.ele) row(`Quota: ${parseFloat(p.ele) || p.ele} m`);
  if (p.fee) row(p.fee === 'no' ? 'Gratuito' : 'A pagamento');
  if (p.seasonal && p.seasonal !== 'no') row('Solo in certe stagioni');
  if (p.hours) row(`Orari: ${p.hours}`);
  if (p.phone) row(el('a', { href: 'tel:' + p.phone.split(';')[0].replace(/[^+\d]/g, ''), textContent: p.phone }));
  if (/^https?:\/\//.test(p.web || '')) row(el('a', { href: p.web, target: '_blank', rel: 'noopener', textContent: 'Sito web' }));
  row(el('a', { href: `https://www.google.com/maps?q=${lat.toFixed(5)},${lon.toFixed(5)}`, target: '_blank', rel: 'noopener', textContent: 'Apri in Google Maps' }));
  say([lon, lat], c);
}

/* ---------- weather: rain radar and snow ---------- */
let sky = store.get('sky', []).filter(n => ['rain', 'snow'].includes(n));
const under = () => map.getLayer('radio') ? 'radio' : undefined;
const RAIN = { frames: [], at: 0, timer: 0, all: false };
const rainTime = el('b'), rainPlay = el('button', { textContent: '▶' }), rainBar = el('input', { type: 'range', min: 0, step: 1 });
rainPlay.setAttribute('aria-label', 'Animazione della pioggia'); rainBar.setAttribute('aria-label', 'Ora del radar');
const rainId = f => 'sky-rain-' + f.time;
function rainStop() { clearTimeout(RAIN.timer); RAIN.timer = 0; rainPlay.textContent = '▶'; }
function rainShow(i) {
  RAIN.at = i; const now = RAIN.frames[i]; if (!now) return;
  RAIN.frames.forEach((f, n) => {
    const id = rainId(f);
    if ((RAIN.all || n === i) && !map.getSource(id)) {
      // The free radar has tiles up to zoom 7 and a limit of requests: large tiles keep them few.
      map.addSource(id, { type: 'raster', tiles: [`${RAIN.host}${f.path}/512/{z}/{x}/{y}/2/1_0.png`], tileSize: 512, maxzoom: 7, attribution: '<a href="https://www.rainviewer.com/" target="_blank" rel="noopener">RainViewer</a>' });
      map.addLayer({ id, type: 'raster', source: id, paint: { 'raster-opacity': 0, 'raster-opacity-transition': { duration: 0 }, 'raster-fade-duration': 0 } }, under());
    }
    if (map.getLayer(id)) map.setPaintProperty(id, 'raster-opacity', n === i ? 0.7 : 0);
  });
  rainBar.max = RAIN.frames.length - 1; rainBar.value = i;
  rainTime.textContent = new Date(now.time * 1000).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
}
rainBar.oninput = () => { rainStop(); RAIN.all = true; rainShow(+rainBar.value); };
rainPlay.onclick = () => {
  if (RAIN.timer) return rainStop();
  if (!RAIN.frames.length) return;
  RAIN.all = true; rainPlay.textContent = '⏸';
  const step = () => { const last = RAIN.at >= RAIN.frames.length - 1; rainShow(last ? 0 : RAIN.at + 1); RAIN.timer = setTimeout(step, RAIN.at === RAIN.frames.length - 1 ? 2000 : 600); };
  step();
};
async function drawRain() {
  if (!sky.includes('rain')) { rainStop(); for (const f of RAIN.frames) if (map.getSource(rainId(f))) { map.removeLayer(rainId(f)); map.removeSource(rainId(f)); } Object.assign(RAIN, { frames: [], at: 0, all: false }); return; }
  try {
    const d = await getJSON('https://api.rainviewer.com/public/weather-maps.json');
    if (!sky.includes('rain') || RAIN.timer) return;                       // switched off or playing meanwhile
    const latest = RAIN.at >= RAIN.frames.length - 1, seen = RAIN.frames[RAIN.at]?.time, frames = d.radar.past;
    for (const f of RAIN.frames) if (!frames.some(n => n.time === f.time) && map.getSource(rainId(f))) { map.removeLayer(rainId(f)); map.removeSource(rainId(f)); }
    Object.assign(RAIN, { host: d.host, frames });
    const same = frames.findIndex(f => f.time === seen);
    rainShow(latest || same < 0 ? frames.length - 1 : same);
  } catch { rainTime.textContent = '–'; toast('Radar della pioggia non disponibile'); }
}
setInterval(() => { if (mapReady && sky.includes('rain') && !document.hidden) drawRain(); }, 300000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && mapReady && sky.includes('rain')) drawRain(); });

// Snow of the NASA satellites, about 400 m a pixel. Clouds hide the ground, so every pixel takes the latest day it was seen clearly.
const SNOW_DAYS = 8, snowUrl = (sat, ago, tile) => `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_${sat}_NDSI_Snow_Cover/default/${new Date(Date.now() - ago * 864e5).toISOString().slice(0, 10)}/GoogleMapsCompatible_Level8/${tile}.png`;
async function snowPixels(url, signal) {
  const r = await fetch(url, { signal }); if (r.status === 404 || r.status === 400) return null; if (!r.ok) throw new Error(r.status);
  // Cloud and bare ground differ only in the colour of transparent pixels: without the tRNS part of the PNG they become readable.
  const b = new Uint8Array(await r.arrayBuffer()), v = new DataView(b.buffer), keep = [b.subarray(0, 8)];
  for (let i = 8; i < b.length;) { const n = v.getUint32(i) + 12; if (String.fromCharCode(...b.subarray(i + 4, i + 8)) !== 'tRNS') keep.push(b.subarray(i, i + n)); i += n; }
  const img = await createImageBitmap(new Blob(keep, { type: 'image/png' }), { colorSpaceConversion: 'none' });
  const x = el('canvas', { width: 256, height: 256 }).getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
  return x.getImageData(0, 0, 256, 256).data;
}
maplibregl.addProtocol('neve', async ({ url }, { signal }) => {
  const [z, x, y] = url.slice(7).split('/'), c = el('canvas', { width: 256, height: 256 }), g = c.getContext('2d'), out = g.createImageData(256, 256), known = new Uint8Array(65536);
  let left = 65536, answers = 0;
  for (let ago = 0; ago < SNOW_DAYS && left > 600; ago++) {
    const day = await Promise.all(['NOAA21', 'NOAA20'].map(sat => snowPixels(snowUrl(sat, ago, `${z}/${y}/${x}`), signal).then(p => { answers++; return p; }).catch(e => { if (signal.aborted) throw e; return null; })));
    for (const p of day) if (p) for (let i = 0, k = 0; i < 65536; i++, k += 4) {
      if (known[i]) continue;
      const r = p[k], gr = p[k + 1], bl = p[k + 2];
      const ground = (r === 0 && gr === 255 && bl === 0) || (r === 0 && gr === 0 && bl === 255), index = (r === 240 && gr <= 240) || (r === 255 && gr === 0 && bl === 0);
      if (!ground && !index) continue;                                     // cloud, night or no data
      known[i] = 1; left--;
      if (index && (gr < 210 || (gr === 210 && bl >= 147))) out.data.set(gr <= 150 ? [60, 150, 255, 160] : [150, 215, 255, 150], k);    // index from 40: snow; from 70: a full cover
    }
  }
  if (!answers) throw new Error('snow');
  g.putImageData(out, 0, 0);
  return { data: await createImageBitmap(c) };
});
function drawSnow() {
  const on = sky.includes('snow'), has = map.getLayer('sky-snow');
  if (!on && has) { map.removeLayer('sky-snow'); map.removeSource('sky-snow'); }
  if (!on || has) return;
  map.addSource('sky-snow', { type: 'raster', tiles: ['neve://{z}/{x}/{y}'], tileSize: 256, maxzoom: 8, attribution: 'NASA GIBS' });
  map.addLayer({ id: 'sky-snow', type: 'raster', source: 'sky-snow' }, map.getStyle().layers.find(l => l.id.startsWith('sky-rain'))?.id || under());
}
function legend() {
  const parts = [], swatch = (name, color) => { const c = el('span', { textContent: name }); c.style.setProperty('--c', color); return c; };
  if (sky.includes('rain')) parts.push(el('div', { className: 'rain' }, el('strong', { textContent: 'Pioggia' }), rainPlay, rainBar, rainTime));
  if (sky.includes('snow')) parts.push(el('strong', { textContent: 'Neve, ultimi 8 giorni' }), swatch('parziale', '#96d7ff'), swatch('piena', '#3c96ff'));
  if (extra.includes('radio')) parts.push(el('strong', { textContent: 'Segnale mobile' }), ...SIGNAL.map(([, name, color]) => { const c = el('span', { textContent: name }); c.style.setProperty('--c', color); return c; }));
  if (extra.includes('heat')) parts.push(el('strong', { textContent: 'Zone frequenti' }), el('em', { textContent: 'una volta → spesso' }));
  $('#legend').replaceChildren(...parts); $('#legend').hidden = !parts.length;
}
const drawn = {};
async function draw() {
  if (!mapReady) return;
  await Promise.all(Object.keys(SETS).map(async s => {
    if (filtered.some(t => t.set === s && visible(t))) try { await loadSet(s); } catch { return; }
    const list = filtered.filter(t => t.set === s && t.geo && visible(t)), key = [...ways, ...list.map(t => t.id + (t.live ? ':' + t.pts.length : ''))].join();
    if (drawn[s] !== key) { drawn[s] = key; map.getSource(s).setData(fc(list.flatMap(t => t.geo.filter(f => allWays() || s === 'downloaded' || f.properties.live || ways.has(f.properties.way))))); }
  }));
  for (const t of tracks) if (t.pin) filtered.includes(t) && visible(t) && !extra.length ? t.pin.addTo(map) : t.pin.remove();
  if (extra.includes('heat')) drawHeat();
  // Points without a line, for example places of a Google map.
  const notes = filtered.filter(t => t.notes && visible(t) && (t.id === selected?.id || !t.km || F.noted.checked || t.live));
  if (selected?.notes && !notes.includes(selected)) notes.push(selected);
  map.getSource('notes').setData(fc(notes.flatMap(t => t.notes.map(n => ({ type: 'Feature', properties: { id: t.id, text: n[2], ...(n[3] ? { icon: n[3] } : {}), ...(n[4] ? { url: n[4] } : {}) }, geometry: { type: 'Point', coordinates: [n[0], n[1]] } })))));
}

/* ---------- list ---------- */
const title = t => [t.date, t.time, t.name].filter(Boolean).join(' ') || t.id;   // like the file name: date first
function tree(list) {
  const root = new Map();
  for (const t of list) {
    const path = [t.set];
    if (t.device) path.push(t.device);
    else if (t.date) path.push(t.date.slice(0, 4), t.date.slice(0, 7)); else if (t.year) path.push(t.year, 'Senza data'); else path.push(t.set === 'archive' ? 'Senza data' : t.group || t.file.split('/').slice(1, -1).join(' / ') || 'Senza data');
    let node = root, key = '';
    path.forEach((p, i) => {
      key += '/' + p;
      if (!node.has(p)) node.set(p, { key, name: i === 0 ? SETS[p] : /^\d{4}-\d\d$/.test(p) ? monthName.format(day(p + '-01')) : p, level: i, all: [], kids: new Map(), items: [] });
      const n = node.get(p); n.all.push(t); if (i === path.length - 1) n.items.push(t); node = n.kids;
    });
  }
  return root;
}
const box = (list, label) => {
  const on = list.filter(visible).length;
  const c = el('input', { type: 'checkbox', checked: on === list.length, indeterminate: on > 0 && on < list.length });
  c.setAttribute('aria-label', 'Mostra ' + label);
  c.onchange = () => { const v = c.checked; if (solo) { for (const t of list) v ? solo.add(t.id) : solo.delete(t.id); } else turn(list, v); update(); };
  return c;
};
function renderNode(n, searching) {
  const out = document.createDocumentFragment(), open = searching && n.level < 2 ? true : openGroups.has(n.key);
  const name = el('button', { className: 'name' }, n.name, el('small', { textContent: `${n.all.length} · ${nf0.format(n.all.reduce((s, t) => s + kmOf(t), 0))} km` }));
  name.setAttribute('aria-expanded', open);
  name.onclick = () => { openGroups.has(n.key) ? openGroups.delete(n.key) : openGroups.add(n.key); store.set('open', [...openGroups]); renderList(); };
  out.append(el('div', { className: 'head l' + n.level }, box(n.all, n.name), name));
  if (open) {
    for (const k of n.kids.values()) out.append(renderNode(k, searching));
    for (const t of n.items) {
      const b = el('button', { className: 'name', title: title(t) }, el('span', { textContent: title(t) }), el('small', { textContent: (t.notes || t.about ? '💬 ' : '') + nf.format(kmOf(t)) + ' km' }));
      b.onclick = () => { select(t, true); if (innerWidth < 768) side(false); };
      out.append(el('div', { className: 'item' + (t === selected ? ' sel' : '') }, box([t], title(t)), b));
    }
  }
  return out;
}
function renderList() {
  const list = $('#list'), top = list.scrollTop, focus = document.activeElement?.closest?.('#list') && [...list.querySelectorAll('button,input')].indexOf(document.activeElement);
  const nodes = [...tree(filtered).entries()].sort((a, b) => Object.keys(SETS).indexOf(a[0]) - Object.keys(SETS).indexOf(b[0]));
  list.replaceChildren(...nodes.map(([, n]) => renderNode(n, !!F.q.value.trim())));
  if (!nodes.length) list.append(el('p', { className: 'empty', textContent: 'Nessuna traccia con questi filtri.' }));
  list.scrollTop = top;
  if (focus !== false && focus >= 0) list.querySelectorAll('button,input')[focus]?.focus({ preventScroll: true });
}
function renderSets() {
  $('#sets').replaceChildren(...Object.entries(SETS).filter(([s]) => bySet[s]?.length).map(([s, name]) => {
    const on = bySet[s].filter(visible).length;
    const b = el('button', {}, name, el('small', { textContent: on && on < bySet[s].length ? `${on}/${bySet[s].length}` : bySet[s].length }));
    b.style.setProperty('--c', s === 'downloaded' ? 'var(--downloaded)' : 'var(--dim)');
    b.setAttribute('aria-pressed', on === bySet[s].length ? 'true' : on ? 'mixed' : 'false');
    b.onclick = () => { solo = null; turn(bySet[s], on < bySet[s].length); update(); };
    return b;
  }));
}
function update() {
  filtered = tracks.filter(passes());
  const vis = filtered.filter(visible);
  $('#stats').textContent = `${nf0.format(vis.length)} sulla mappa · ${nf0.format(vis.reduce((s, t) => s + kmOf(t), 0))} km`;
  const n = ['from', 'to', 'kmin', 'kmax'].filter(k => F[k].value).length + F.inview.checked + F.noted.checked;
  $('#active').textContent = n ? `(${n} attivi)` : '';
  $('#solo').hidden = !solo;
  if (solo) $('#solo span').textContent = solo.size === 1 ? 'Vista: una sola traccia' : `Vista: ${solo.size} tracce`;
  if (savedBox) savedBox.checked = tracks.some(t => manyPlaces(t) && visible(t));
  renderSets(); renderList(); return draw();
}
const bounds = list => list.reduce((b, t) => b.extend([t.box[0], t.box[1]]).extend([t.box[2], t.box[3]]), new maplibregl.LngLatBounds());
function fit(list) {
  if (!list.length) return;
  const wide = innerWidth >= 768, left = wide && !document.body.classList.contains('closed') ? 380 : 20;
  map.fitBounds(bounds(list), { padding: { left: left + 20, right: 70, top: 60, bottom: $('#card').hidden ? 50 : Math.min($('#card').offsetHeight + 40, innerHeight / 2) }, maxZoom: 15, duration: 600 });
}
function showOnly(list) { solo = new Set(list.map(t => t.id)); update(); fit(list); }

/* ---------- one track ---------- */
const inflate = a => { let v = 0; return a.map(d => v += d); };
const chip = (way, text) => { const c = el('span', { textContent: text }); c.style.setProperty('--c', `var(--${way})`); return c; };
function metaOf(t) {
  const h = t.sec && t.sec < 86400 * 2 ? `${Math.floor(t.sec / 3600)} h ${String(Math.floor(t.sec % 3600 / 60)).padStart(2, '0')} min` : t.sec ? `${Math.round(t.sec / 86400)} giorni` : '';
  return [t.date && longDay.format(day(t.date)), t.group, nf.format(t.km) + ' km', h, t.up ? `↗ ${nf0.format(t.up)} m` : '', SETS[t.set]].filter(Boolean).join(' · ');
}
async function select(t, move) {
  if (!mapReady) await mapLoad;
  selected = t; detail = null; hash(t ? 't=' + t.id : '');
  $('#card').hidden = !t; map.getSource('dot').setData(fc()); renderList(); popup?.remove();
  if (!t) { map.getSource('sel').setData(fc()); draw(); return; }
  if (!solo && !visible(t)) turn([t], true); else solo?.add(t.id);
  const f = $('#card');
  $('h2', f).textContent = title(t);
  $('.meta', f).textContent = metaOf(t);
  $('.ways', f).replaceChildren(...Object.entries(t.by || {}).map(([w, km]) => { const [way, ferry] = w.split('-'); return chip(way, `${ferry ? 'Traghetto' : WAYS[way]} ${nf.format(km)} km`); }));
  $('.weather', f).hidden = true;
  $('#profile').replaceChildren();
  $('.text', f).replaceChildren(...(t.about ? [el('p', { textContent: t.about })] : []), ...(t.notes || []).map(n => {
    const b = el('button', { textContent: (n[3] ? n[3] + ' ' : '') + n[2] }); b.onclick = () => { map.easeTo({ center: [n[0], n[1]], zoom: Math.max(map.getZoom(), 14) }); say([n[0], n[1]], noteText(n[2], n[4], t, n)); }; return b; }));
  for (const a of ['gpx', 'share']) $(`[data-a=${a}]`, f).hidden = !!t.live || !!t.local;      // a day still going has no file and no lasting address
  window.cardMore?.(t);
  if (!t.live) { $('[data-a=gpx]', f).href = t.gpx; $('[data-a=gpx]', f).setAttribute('download', t.file.split('/').pop()); }
  f.scrollTop = 0;
  if (move) fit([t]);
  update();
  try {
    if (t.live) return follow(t);
    const segs = t.local || (await getJSON(`data/t/${t.id}.json`)).map(s => ({ lat: inflate(s.lat), lon: inflate(s.lon), ele: s.ele && inflate(s.ele), t: s.t && inflate(s.t) }));
    if (selected !== t) return;
    detail = []; let km = 0;
    segs.forEach((s, k) => s.lat.forEach((_, i) => {
      const p = { lat: s.lat[i] / 1e5, lon: s.lon[i] / 1e5, ele: s.ele?.[i], t: s.t?.[i], k };
      const q = detail[detail.length - 1];
      if (q && q.k === k) km += Math.hypot((p.lat - q.lat) * 110.54, (p.lon - q.lon) * 111.32 * Math.cos(p.lat * Math.PI / 180));
      p.km = km; detail.push(p);
    }));
    map.getSource('sel').setData(fc(segs.map(s => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: s.lat.map((v, i) => [s.lon[i] / 1e5, v / 1e5]) } }))));
    profile(); weather(t);
  } catch { if (selected === t) toast('Dettagli non disponibili'); }
}
/* ---------- devices that write to Firebase: today's line, live ---------- */
// The finished days arrive as GPX (scripts/firebase.py), or, with "days" in devices.json, are already in another set. Here are the days that have no file yet: today and, until the nightly build, yesterday.
const DB = (location.hostname === 'localhost' && new URLSearchParams(location.search).get('fdb')) || 'https://replygpx-default-rtdb.europe-west1.firebasedatabase.app';
const romeDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Rome' }), dayOf = t => romeDay.format(t * 1000);
const PAUSE = 3 * 3600;                // a longer silence starts a new line, as in the files
const agoText = s => s < 60 ? 'meno di un minuto fa' : s < 3600 ? `${Math.floor(s / 60)} min fa` : `${Math.floor(s / 3600)} h ${Math.floor(s % 3600 / 60)} min fa`;
const gone = (a, b) => Math.hypot((b.lat - a.lat) * 110.54, (b.lon - a.lon) * 111.32 * Math.cos(a.lat * Math.PI / 180));
let devices = [];
function listen(d) {
  d.stream?.close(); d.heard = Date.now();
  d.stream = new EventSource(`${DB}/${d.path}.json?orderBy=${encodeURIComponent('"$key"')}&startAt=${encodeURIComponent(`"${Math.floor(Date.now() / 1000) - (d.back || 2) * 86400}"`)}`);
  const put = (key, v) => {
    const t = Number(key), p = v && { t, lat: Number(v.lat), lon: Number(v.lon), acc: Number(v.acc), batt: Number(v.batt), spd: Number(v.spd), ele: typeof v.alt === 'number' ? Math.round(v.alt) : undefined };
    if (!t) return;
    if (p && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180 && (p.lat || p.lon) && !(p.lat === 45 && p.lon === 10)) d.points.set(t, p); else d.points.delete(t);
  };
  const take = whole => e => {
    d.heard = Date.now();
    const { path, data } = JSON.parse(e.data), key = path.split('/')[1];
    if (key) put(key, data); else { if (whole) d.points.clear(); for (const k in data || {}) put(k, data[k]); }
    liveDays(d);
  };
  d.stream.addEventListener('put', take(true)); d.stream.addEventListener('patch', take(false));
  d.stream.addEventListener('keep-alive', () => { d.heard = Date.now(); });
}
function liveDays(d) {
  const days = new Map(), today = dayOf(Date.now() / 1000), first = dayOf(Date.now() / 1000 - ((d.back || 2) - 1) * 86400);
  for (const p of [...d.points.values()].sort((a, b) => a.t - b.t)) { const k = dayOf(p.t); if (k >= first && (!d.saved.has(k) || (d.days && k === today))) days.has(k) ? days.get(k).push(p) : days.set(k, [p]); }
  for (const t of tracks.filter(t => t.live === d)) if (!days.has(t.date)) {
    t.pin?.remove(); tracks.splice(tracks.indexOf(t), 1); byId.delete(t.id); bySet.firebase.splice(bySet.firebase.indexOf(t), 1); if (selected === t) select(null);
  }
  for (const [date, pts] of [...days].sort()) {
    let t = tracks.find(t => t.live === d && t.date === date);
    if (!t) {
      t = { set: 'firebase', device: d.name, live: d, date, file: '', ways: [] };
      tracks.unshift(t); (bySet.firebase ??= []).unshift(t);
    }
    byId.delete(t.id); t.id = date === today ? `live-${d.id}` : `live-${d.id}-${date}`; byId.set(t.id, t);      // today's tick stays from one day to the next
    t.name = d.name + (date === today ? ', oggi' : ''); t.find = plain([t.name, 'firebase', date, longDay.format(day(date))].join(' '));
    t.pts = pts; window.dayNotes?.(t); t.segs = []; t.km = 0;
    pts.forEach((p, i) => { const q = pts[i - 1]; if (!q || p.t - q.t > PAUSE) t.segs.push([p]); else { t.segs[t.segs.length - 1].push(p); t.km += gone(q, p); } });
    t.sec = pts[pts.length - 1].t - pts[0].t;
    t.box = [Math.min(...pts.map(p => p.lon)), Math.min(...pts.map(p => p.lat)), Math.max(...pts.map(p => p.lon)), Math.max(...pts.map(p => p.lat))];
    t.geo = [{ type: 'Feature', properties: { id: t.id, live: 1, year: +date.slice(0, 4) }, geometry: { type: 'MultiLineString', coordinates: t.segs.filter(s => s.length > 1).map(s => s.map(p => [p.lon, p.lat])) } }];
    if (date === today) livePin(t, d); else { t.pin?.remove(); t.pin = null; }
    if (selected === t) { $('#card h2').textContent = title(t); $('#card .meta').textContent = metaOf(t); follow(t); }
  }
  update();
}
function livePin(t, d) {
  const last = t.pts[t.pts.length - 1];
  if (!t.pin) {
    const b = el('button', { className: 'live' }, el('i'), el('span')); b.setAttribute('aria-label', d.name + ', ultima posizione');
    b.onclick = e => { e.stopPropagation(); sayLive(t, d); };
    t.pin = new maplibregl.Marker({ element: b });
  }
  t.pin.setLngLat([last.lon, last.lat]); age(t, d);
}
function age(t, d) {
  const s = Math.max(0, Date.now() / 1000 - t.pts[t.pts.length - 1].t), e = t.pin.getElement();
  $('span', e).textContent = `${d.name}, ${agoText(s)}`; e.classList.toggle('old', s > 600);
}
function sayLive(t, d) {
  const p = t.pts[t.pts.length - 1], c = el('div', {}, el('strong', { textContent: d.name })), row = (...x) => c.append(el('div', {}, ...x));
  row(`${clock(p)}, ${agoText(Math.max(0, Date.now() / 1000 - p.t))}`);
  const more = [p.spd >= 0 && `${nf.format(p.spd * 3.6)} km/h`, p.ele !== undefined && `quota ${p.ele} m`, p.batt >= 0 && `batteria ${Math.round(p.batt)}%`, p.acc > 0 && `precisione ${Math.round(p.acc)} m`].filter(Boolean).join(' · ');
  if (more) row(more);
  // Only the link: whoever gets it presses it and sees the point.
  const share = el('button', { textContent: 'Condividi' }), copy = el('button', { textContent: 'Copia coordinate' });
  share.onclick = () => send(mapsLink(p.lat, p.lon)); copy.onclick = () => clip(`${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`);
  c.append(el('div', { className: 'pair' }, share, copy));
  row(el('a', { href: mapsLink(p.lat, p.lon), target: '_blank', rel: 'noopener', textContent: 'Apri in Google Maps' }));
  if (d.page) row(el('a', { href: d.page, textContent: 'Pagina di ricerca' }));
  const b = el('button', { className: 'link', textContent: 'Percorso di oggi' }); b.onclick = () => select(t, true); row(b);
  say([p.lon, p.lat], c);
}
// The selected live line with its points, drawn again after every new point.
function follow(t) {
  detail = []; let km = 0;
  t.segs.forEach((s, k) => s.forEach((p, i) => { if (i) km += gone(s[i - 1], p); detail.push({ lat: p.lat, lon: p.lon, ele: p.ele, t: p.t, km, k }); }));
  map.getSource('sel').setData(fc(t.segs.filter(s => s.length > 1).map(s => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: s.map(p => [p.lon, p.lat]) } }))));
  profile();
}
// The map runs on the phone that records: its points come from the app at once and without the network.
function followPhone(d) {
  d.phone = true; let last = 0;
  const ask = () => {
    if (document.hidden) return;
    const list = JSON.parse(APP.points(last)); if (!list.length) return;
    for (const [t, lat, lon, alt, acc, spd] of list) { d.points.set(t, { t, lat, lon, ele: alt == null ? undefined : Math.round(alt), acc: acc ?? undefined, spd: spd ?? undefined }); last = Math.max(last, t); }
    liveDays(d);
  };
  ask(); setInterval(ask, 2000);
}
// Mayachok_M: only whoever has the key sees it. The link of the app (#m=key) leaves it in this browser, nothing of it is in the page or on GitHub.
function closedDevices() {
  const given = /^#m=([\w-]{0,64})$/.exec(location.hash);
  try {
    if (given) { if (given[1]) localStorage.setItem('closed-m', given[1]); else localStorage.removeItem('closed-m'); history.replaceState(null, '', location.pathname + location.search); }
    const key = localStorage.getItem('closed-m');
    return key ? [{ id: 'm', name: 'M', path: `m/${key}/p`, back: 7 }] : [];
  } catch { return []; }
}
async function startLive() {
  try { devices = await getJSON('devices.json'); } catch { return; }
  devices.push(...closedDevices());
  for (const d of devices) { d.points = new Map(); d.saved = new Set(tracks.filter(t => d.days ? t.set === d.days : t.set === 'firebase' && t.device === d.name).map(t => t.date)); if (APP && d.days) followPhone(d); else if (!document.hidden) listen(d); }
  setInterval(() => {
    if (document.hidden) return;
    for (const d of devices) if (!d.phone && (!d.stream || Date.now() - d.heard > 75000 || d.stream.readyState === 2)) listen(d);
    for (const t of tracks) if (t.pin) t.date === dayOf(Date.now() / 1000) ? age(t, t.live) : liveDays(t.live);
  }, 15000);
  // In the background the phone would keep the connection and spend battery.
  document.addEventListener('visibilitychange', () => { for (const d of devices) if (!d.phone) if (document.hidden) { d.stream?.close(); d.stream = null; } else listen(d); });
}
/* ---------- weather of the day ---------- */
const HOUR = 3600, isoDay = s => new Date(s * 1000).toISOString().slice(0, 10), weatherOf = new Map();
// Where I was in every hour: the place rounded to about 10 km, like the weather data, and the height.
function hoursOf(t) {
  const hours = new Map(), timed = detail.filter(p => p.t);
  if (timed.length) {
    let q = null;
    for (const p of timed) { const h = Math.floor(p.t / HOUR) * HOUR, x = hours.get(h) || { h, km: 0, pts: [] }; if (q) x.km += p.km - q.km; x.pts.push(p); hours.set(h, x); q = p; }
  } else {                             // only the date is known: the daytime at the middle of the track
    const p = detail[detail.length >> 1], start = day(t.date) / 1000 - Math.round(p.lon / 15) * HOUR;
    for (let i = 8; i < 20; i++) hours.set(start + i * HOUR, { h: start + i * HOUR, km: 1, pts: [p] });
  }
  const all = [...hours.values()], moved = all.filter(x => x.km >= 0.3);   // a daily track also has the hours at home
  return (moved.length ? moved : all).map(({ h, pts }) => {
    const p = pts[pts.length >> 1], ele = pts.map(p => p.ele).filter(e => e > -100 && e < 6000);
    return { h, lat: p.lat.toFixed(1), lon: p.lon.toFixed(1), ele: ele.length ? Math.round(ele.reduce((a, b) => a + b, 0) / ele.length / 100) * 100 : null };
  });
}
async function askWeather(t) {
  const hours = hoursOf(t), from = Math.min(...hours.map(x => x.h)), to = Math.max(...hours.map(x => x.h)) + HOUR;
  if (to - from > 7 * 24 * HOUR) return null;
  const places = new Map(); for (const x of hours) { x.key = [x.lat, x.lon, x.ele].join(); places.set(x.key, x); }
  const list = [...places.values()], col = k => list.map(x => x[k]).join();
  // The archive is complete only some days later; the forecast service also keeps the last days.
  const host = Date.now() / 1000 - to < 10 * 24 * HOUR ? 'https://api.open-meteo.com/v1/forecast' : 'https://archive-api.open-meteo.com/v1/archive';
  const height = list.every(x => x.ele !== null) ? '&elevation=' + col('ele') : '';
  const r = await getJSON(`${host}?latitude=${col('lat')}&longitude=${col('lon')}${height}&start_date=${list.map(() => isoDay(from)).join()}&end_date=${list.map(() => isoDay(to)).join()}&hourly=temperature_2m,precipitation,wind_speed_10m,weather_code&timeformat=unixtime&timezone=GMT`);
  const at = new Map([r].flat().map((d, i) => [list[i].key, { ...d.hourly, i0: d.hourly.time[0] }]));
  const temp = [], wind = [], codes = []; let rain = 0, snowy = 0, wet = 0;
  for (const x of hours) {
    const d = at.get(x.key), i = (x.h - d.i0) / HOUR;
    if (d.temperature_2m[i] == null) continue;
    temp.push(d.temperature_2m[i]); wind.push(d.wind_speed_10m[i]); codes.push(d.weather_code[i]);
    const mm = d.precipitation[i + 1] || 0; rain += mm;                    // a value is the sum of the hour before it
    if (mm >= 0.1) { wet++; const c = d.weather_code[i + 1]; if ((c >= 71 && c <= 77) || c === 85 || c === 86) snowy++; }
  }
  if (!temp.length) return null;
  const share = test => codes.filter(test).length / codes.length, lo = Math.round(Math.min(...temp)), hi = Math.round(Math.max(...temp));
  const sky = rain >= 0.3 ? (codes.some(c => c >= 95) ? '⛈️ Temporale' : snowy > wet / 2 ? '🌨️ Neve' : '🌧️ Pioggia') + ` ${nf.format(rain)} mm`
    : share(c => c === 45 || c === 48) >= 0.5 ? '🌫️ Nebbia' : share(c => c <= 1) >= 0.5 ? '☀️ Sereno' : share(c => c >= 3) > 0.5 ? '☁️ Coperto' : '⛅ Variabile';
  return `${sky} · ${lo === hi ? lo : `${lo}…${hi}`} °C · vento fino a ${nf0.format(Math.max(...wind))} km/h`;
}
async function weather(t) {
  if (!t.date || t.set === 'downloaded' || !detail.length) return;         // those were not my days
  const p = $('#card .weather'), fill = text => { if (selected === t) { p.replaceChildren(text + ' ', el('a', { href: 'https://open-meteo.com/', target: '_blank', rel: 'noopener', textContent: 'Open-Meteo' })); p.hidden = false; } };
  if (!weatherOf.has(t.id)) weatherOf.set(t.id, askWeather(t));
  try { const text = await weatherOf.get(t.id); if (text) fill(text); } catch { weatherOf.delete(t.id); fill('Meteo non disponibile'); }
}
function profile() {
  const pts = detail.filter(p => p.ele !== undefined), W = 400, H = 110, L = 34, B = 16;
  if (pts.length < 2 || !pts[pts.length - 1].km) return;
  let lo = Infinity, hi = -Infinity; for (const p of pts) { lo = Math.min(lo, p.ele); hi = Math.max(hi, p.ele); }
  if (hi - lo < 5) return;
  const total = pts[pts.length - 1].km, x = p => L + p.km / total * (W - L - 4), y = e => 8 + (hi - e) / (hi - lo) * (H - B - 10);
  const step = Math.max(1, Math.floor(pts.length / 800)), some = pts.filter((_, i) => i % step === 0 || i === pts.length - 1);
  const ns = (tag, a, text) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const k in a) e.setAttribute(k, a[k]); if (text) e.textContent = text; return e; };
  const d = some.map((p, i) => (i ? 'L' : 'M') + x(p).toFixed(1) + ' ' + y(p.ele).toFixed(1)).join('');
  const cur = ns('line', { y1: 4, y2: H - B, stroke: '#e11d48', visibility: 'hidden' });
  const svg = ns('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': `Profilo altimetrico, da ${lo} a ${hi} metri` });
  svg.append(ns('path', { d: d + `L${x(some[some.length - 1])} ${H - B}L${L} ${H - B}Z`, fill: '#e11d48', opacity: .15 }), ns('path', { d, fill: 'none', stroke: '#e11d48', 'stroke-width': 1.5 }),
    ns('text', { x: 0, y: 14 }, hi + ' m'), ns('text', { x: 0, y: H - B }, lo + ' m'), ns('text', { x: L, y: H - 3 }, '0'), ns('text', { x: W - 4, y: H - 3, 'text-anchor': 'end' }, nf.format(total) + ' km'), cur);
  svg.onpointermove = e => {
    const r = svg.getBoundingClientRect(), km = ((e.clientX - r.left) / r.width * W - L) / (W - L - 4) * total;
    let a = 0, b = pts.length - 1; while (a < b) { const m = a + b >> 1; pts[m].km < km ? a = m + 1 : b = m; }
    const p = pts[a]; cur.setAttribute('x1', x(p)); cur.setAttribute('x2', x(p)); cur.setAttribute('visibility', 'visible'); point(p);
  };
  svg.onpointerleave = () => { cur.setAttribute('visibility', 'hidden'); map.getSource('dot').setData(fc()); popup?.remove(); };
  $('#profile').replaceChildren(svg);
}
let popup;
const noteText = (text, url, t, n) => {
  const c = el('div', {}, el('div', { textContent: text }));
  if (url) c.append(el('a', { href: url, target: '_blank', rel: 'noopener', textContent: 'Google Maps' }));
  if (t && n) window.noteMore?.(c, t, n);             // edits.js
  return c;
};
function say(at, content, opts = {}) {
  popup?.remove();
  const box = el('div', { className: 'pop' }); box.append(content);
  popup = new maplibregl.Popup({ maxWidth: '280px', offset: 10, focusAfterOpen: false, ...opts }).setLngLat(at).setDOMContent(box).addTo(map);
}
const clock = p => p.t ? new Date(p.t * 1000).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
const about = p => [clock(p), p.ele !== undefined ? p.ele + ' m' : '', nf.format(p.km) + ' km'].filter(Boolean).join(' · ');
function point(p, copy) {
  map.getSource('dot').setData(fc([{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } }]));
  const c = el('div', {}, about(p));
  if (copy) { const b = el('button', { className: 'link', textContent: 'Copia coordinate' }); b.style.display = 'block'; b.onclick = () => clip(`lat="${p.lat.toFixed(5)}" lon="${p.lon.toFixed(5)}"`); c.append(b); window.pointMore?.(c, p); }
  say([p.lon, p.lat], c, { closeButton: !!copy });
}
function nearest(ll) {
  let best = null, min = Infinity; const k = Math.cos(ll.lat * Math.PI / 180);
  for (const p of detail || []) { const d = (p.lat - ll.lat) ** 2 + ((p.lon - ll.lng) * k) ** 2; if (d < min) { min = d; best = p; } }
  return best;
}

/* ---------- map events ---------- */
const poiLayers = () => Object.keys(POI).map(k => 'poi-' + k);
const around = (p, r) => [[p.x - r, p.y - r], [p.x + r, p.y + r]];
map.on('click', e => {
  if (!mapReady) return;
  const n = map.queryRenderedFeatures(around(e.point, 8), { layers: ['notes', 'icons'] })[0];
  if (n) { const t = byId.get(n.properties.id); return say(n.geometry.coordinates, noteText(n.properties.text, n.properties.url, t, t?.notes?.find(x => x[2] === n.properties.text && gone({ lon: x[0], lat: x[1] }, { lon: n.geometry.coordinates[0], lat: n.geometry.coordinates[1] }) < 0.05))); }
  const place = map.queryRenderedFeatures(around(e.point, 4), { layers: poiLayers() })[0];
  if (place) return sayPoi(place);
  if (detail && map.queryRenderedFeatures(around(e.point, 6), { layers: ['sel'] }).length) return point(nearest(e.lngLat), true);
  const ids = [...new Set(map.queryRenderedFeatures(around(e.point, 7), { layers: lineLayers() }).map(f => f.properties.id))].filter(i => byId.has(i));
  if (ids.length === 1) return select(byId.get(ids[0]));
  if (!ids.length) {
    const r = extra.includes('radio') && map.queryRenderedFeatures(e.point, { layers: ['radio'] })[0]?.properties;
    if (r) say(e.lngLat, el('div', {}, el('strong', { textContent: SIGNAL.find(([k]) => k === r.c)[1] }), el('div', { textContent: `Segnale buono: Vodafone ${r.v}% · TIM ${r.t}%` }), el('div', { textContent: `Senza rete: Vodafone ${r.nv}% · TIM ${r.nt}%` }), el('div', { textContent: `Giorni di misura: ${r.days}` })));
    return;
  }
  const list = ids.map(i => byId.get(i)).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const c = el('div', {}, el('strong', { textContent: `${list.length} tracce qui` }));
  for (const t of list) { const b = el('button', { className: 'pick', textContent: `${title(t)} · ${nf.format(t.km)} km` }); b.onclick = () => select(t); c.append(b); }
  say(e.lngLat, c);
});
if (matchMedia('(hover:hover)').matches) map.on('mousemove', e => {
  if (!mapReady) return;
  map.getCanvas().style.cursor = map.queryRenderedFeatures(around(e.point, 5), { layers: [...lineLayers(), ...poiLayers(), 'sel', 'notes'] }).length ? 'pointer' : '';
});
let viewTimer;
map.on('moveend', () => {
  store.set('view', { c: map.getCenter().toArray(), z: map.getZoom() });
  if (mapReady && poi.length) drawPoi();
  if (F.inview.checked) { clearTimeout(viewTimer); viewTimer = setTimeout(update, 150); }
});

/* ---------- small things ---------- */
let toastTimer;
function toast(text) { const t = $('#toast'); t.textContent = text; t.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 2200); }
const clip = async text => { try { await navigator.clipboard.writeText(text); toast('Copiato'); } catch { prompt('Copia:', text); } };
// The phone's own window with the people and programs; where there is none, the link is copied.
const send = (url, title) => { if (APP) return APP.share(title ? `${title}\n${url}` : url); if (navigator.share && matchMedia('(pointer:coarse)').matches) navigator.share(title ? { title, url } : { url }).catch(e => { if (e.name !== 'AbortError') clip(url); }); else clip(url); };
const mapsLink = (lat, lon) => `https://www.google.com/maps?q=${lat.toFixed(6)},${lon.toFixed(6)}`;
function side(open) { document.body.classList.toggle('closed', !open); if (innerWidth >= 768) store.set('side', open); }
function hash(h) { history.replaceState(null, '', h ? '#' + h : location.pathname + location.search); }
function fromHash() {
  const p = new URLSearchParams(location.hash.slice(1)), t = byId.get(p.get('t'));
  if (t && t !== selected) { solo = new Set([t.id]); select(t, true); return true; }
}
$('#open').onclick = () => { side(true); $('#close').focus(); };
$('#close').onclick = () => { side(false); $('#open').focus(); };
$('#solo button').onclick = () => { solo = null; update(); };
$('#card .icon').onclick = () => select(null);
$('.actions').onclick = async e => {
  const a = e.target.dataset.a, t = selected;
  if (a === 'gpx' && APP) { e.preventDefault(); APP.download(new URL(t.gpx, location).href, t.file.split('/').pop()); return; }
  if (a === 'gpx' && new URL(t.gpx, location).origin !== location.origin) {      // a file of another site would open instead of being saved
    e.preventDefault();
    try {
      const r = await fetch(t.gpx); if (!r.ok) throw new Error(r.status);
      const url = URL.createObjectURL(await r.blob()); el('a', { href: url, download: t.file.split('/').pop() }).click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch { toast('Download non riuscito'); }
  }
  if (a === 'fit') fit([t]);
  if (a === 'solo') showOnly([t]);
  if (a === 'share') send(`${location.origin}${location.pathname}#t=${t.id}`, title(t));
};
let typing;
for (const i of Object.values(F)) i.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(update, i === F.q ? 150 : 0); });
$('#reset').onclick = () => { for (const i of Object.values(F)) i.type === 'checkbox' ? i.checked = false : i.value = '';
  for (const i of document.querySelectorAll('#ways input')) if (!i.checked) i.click();
  update();
};
$('#color').value = store.get('color', 'way') === 'year' ? 'year' : 'way';
$('#ways').replaceChildren(...Object.entries(WAYS).map(([w, name]) => {
  const i = el('input', { type: 'checkbox', checked: ways.has(w) }), l = el('label', {}, i, name);
  l.style.setProperty('--c', `var(--${w})`);
  i.onchange = () => { i.checked ? ways.add(w) : ways.delete(w); store.set('ways', [...ways]); update(); };
  return l;
}));
const recolor = () => { if (mapReady) for (const s in SETS) map.setPaintProperty('lines-' + s, 'line-color', lineColor(s)); };
$('#color').onchange = e => { store.set('color', e.target.value); recolor(); };
dark.addEventListener('change', recolor);
addEventListener('keydown', e => { if (e.key === 'Escape' && selected) select(null); });
addEventListener('hashchange', fromHash);

const panel = $('#layers div');
$('#layers button').onclick = e => { panel.hidden = !panel.hidden; e.currentTarget.setAttribute('aria-expanded', !panel.hidden); };
for (const name in BASE) { const i = el('input', { type: 'radio', name: 'base', checked: name === base }); i.onchange = () => { base = name; store.set('base', name); setRaster('base', BASE[name]); window.baseChanged?.(); }; panel.append(el('label', {}, i, ' ' + name)); }
const group = name => { const d = el('div', { className: 'group' }); panel.append(el('hr'), el('small', { textContent: name }), d); return d; };
const tick = (where, on, name, change) => { const i = el('input', { type: 'checkbox', checked: on }); i.onchange = () => change(i.checked); where.append(el('label', {}, i, ' ' + name)); return i; };
const toggled = (list, name, on) => on ? [...list, name] : list.filter(n => n !== name);
let where = group('Percorsi');
for (const name in OVER) tick(where, over.includes(name), name, on => { over = toggled(over, name, on); store.set('over', over); setRaster('over-' + name, on && OVER[name]); });
where = group('Punti utili');
for (const k in POI) tick(where, poi.includes(k), `${POI[k][0]} ${POI[k][1]}`, on => {
  poi = toggled(poi, k, on); store.set('poi', poi); if (mapReady) drawPoi();
  if (on && map.getZoom() < POI[k][2]) toast('Ingrandisci la mappa per vedere questi punti');
});
where = group('Meteo');
for (const [id, name, run] of [['rain', '🌧️ Pioggia', () => drawRain()], ['snow', '❄️ Neve', () => drawSnow()]]) tick(where, sky.includes(id), name, on => { sky = toggled(sky, id, on); store.set('sky', sky); legend(); if (mapReady) run(); });
where = group('Dalle mie tracce');
const extraBoxes = {};
for (const [id, name] of [['radio', 'Segnale mobile'], ['heat', 'Zone frequenti']]) {
  extraBoxes[id] = tick(where, extra.includes(id), name, on => { extra = on ? [id] : []; for (const k in extraBoxes) extraBoxes[k].checked = extra.includes(k); store.set('extra', extra); legend(); popup?.remove(); if (mapReady) drawExtra(); });
}
let savedBox;
function addSaved() {
  const list = tracks.filter(manyPlaces);
  if (list.length) savedBox = tick(where, false, '⭐ Luoghi salvati', on => { if (solo) for (const t of list) on ? solo.add(t.id) : solo.delete(t.id); else turn(list, on); update(); });
}
legend();
const place = el('button', { className: 'link', textContent: 'Condividi il centro della mappa' });
place.onclick = () => { const c = map.getCenter(); send(mapsLink(c.lat, c.lng)); };
panel.append(el('hr'), place);

let tx = 0, ty = 0;                    // swipe from the left edge opens the list, swipe left closes it
addEventListener('touchstart', e => { tx = e.touches[0].clientX; ty = e.touches[0].clientY; }, { passive: true });
addEventListener('touchend', e => {
  const dx = e.changedTouches[0].clientX - tx, dy = Math.abs(e.changedTouches[0].clientY - ty);
  if (dy > 60) return;
  if (tx < 30 && dx > 70) side(true); else if (dx < -70 && e.target.closest?.('#side')) side(false);
}, { passive: true });

side(innerWidth >= 768 && store.get('side', true));
mapLoad.then(() => { addLayers(); mapReady = true; setRaster('base', BASE[base]); for (const n of over) setRaster('over-' + n, OVER[n]); drawExtra(); drawPoi(); drawSnow(); drawRain(); });
getJSON('data/index.json').then(async index => {
  tracks = index.tracks; byId = new Map(tracks.map(t => [t.id, t]));
  for (const t of tracks) {
    (bySet[t.set] ??= []).push(t);
    t.find = findOf(t);
  }
  limit = new Date(Date.now() - DAYS * 864e5).toISOString().slice(0, 10);
  editsDone = index.edits || {}; window.listLoaded = true; window.mergeEdits?.();
  addSaved(); update(); startLive();
  window.listReady = performance.now();
  await mapLoad;
  if (!fromHash()) await draw();
  window.ready = performance.now();
}).catch(e => { console.error(e); $('#stats').textContent = 'Impossibile caricare le tracce. Ricarica la pagina.'; side(true); });

if ('serviceWorker' in navigator && location.hostname !== 'localhost') navigator.serviceWorker.register(APP ? 'sw.js?app' : 'sw.js');
if (APP) for (const src of ['tiles.js', 'offline.js', ...(APP.edits ? ['edits.js'] : [])])      // CellGPX 1.5 has no edits
  document.head.append(el('script', { src, async: false }));
