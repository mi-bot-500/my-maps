'use strict';
// Only inside CellGPX: marks where I am, titles and comments typed on the map, tracks shared from other programs.
// The app keeps every change on the phone and uploads it when there is a network; scripts/edits.py writes it into the GPX.
// Until the page is built with it, the change is shown from the phone.
const SHARED = 'downloaded_tracks/Dal telefono/';
const typedText = s => s.replace(/\r/g, '').replace(/[^\t\n\x20-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '').trim();
const editable = t => !t.live && /\.gpx$/i.test(t.file);
let edits = [];                        // changes that are not in the data of the page yet
const loadEdits = () => { edits = JSON.parse(APP.edits()).sort((a, b) => a.id - b.id); };

/* ---------- showing a change before it is in the files ---------- */
const boxOf = t => { const b = t.box, p = (t.notes || []).map(n => [n[0], n[1]]); t.box = p.reduce((a, [x, y]) => [Math.min(a[0], x), Math.min(a[1], y), Math.max(a[2], x), Math.max(a[3], y)], b); };
const r5 = v => Math.round(v * 1e5) / 1e5;
const sameNote = (n, e, text) => Math.abs(n[0] - e.lon) < 1.5e-5 && Math.abs(n[1] - e.lat) < 1.5e-5 && n[2] === text;
function change(t, e) {
  if (e.op === 'card') {
    if (e.name != null) t.name = e.name || (t.set === 'daily' ? '' : t.file.split('/').pop().replace(/\.gpx$/i, '').replace(/^\d{4}-\d\d-\d\d(-\d{4})?[-_ ]*/, '').replaceAll('_', ' '));
    if (e.about != null) t.about = e.about;
  } else if (e.op === 'add') { if (!(t.notes ??= []).some(n => sameNote(n, e, e.text))) t.notes.push([r5(e.lon), r5(e.lat), e.text]); if (t.box) boxOf(t); }
  else if (e.op === 'note' && t.notes) {
    const i = t.notes.findIndex(n => sameNote(n, e, e.old));
    if (i >= 0) e.text ? t.notes[i] = [t.notes[i][0], t.notes[i][1], e.text, ...t.notes[i].slice(3)] : t.notes.splice(i, 1);
    if (!t.notes.length) delete t.notes;
  }
  if (!t.live) t.find = findOf(t);
}
function removeTrack(t) {
  tracks.splice(tracks.indexOf(t), 1); byId.delete(t.id); bySet[t.set].splice(bySet[t.set].indexOf(t), 1);
  if (selected === t) select(null);
}
// Called when the list has come, and again by this file if the list was first.
window.mergeEdits = () => {
  loadEdits();
  const files = new Map(tracks.map(t => [t.file, t]));
  for (const e of [...edits]) if (e.id in editsDone) {
    if (editsDone[e.id]) toast('Modifica non riuscita: ' + (e.text || e.about || e.name || '').slice(0, 60));
    APP.dropEdit(String(e.id)); edits.splice(edits.indexOf(e), 1);
  }
  for (const e of edits) { const t = files.get(e.file); if (!t) continue; if (e.op === 'delete') { removeTrack(t); files.delete(e.file); } else change(t, e); }
};
// The marks of a day that is still going live only here.
window.dayNotes = t => {
  if (!t.live.phone) return;
  delete t.notes; for (const e of edits) if (e.file === `tracks/track-${t.date}.gpx`) change(t, e);
};
function save(e) {
  e.id = APP.addEdit(JSON.stringify(e)); if (!e.id) { toast('Non salvato: memoria del telefono piena?'); return false; }
  edits.push(e); toast(online ? 'Salvato' : 'Salvato, si invia con la rete'); return true;
}
function changed(t) {
  if (t.live) liveDays(t.live); else update();
  if (selected === t) { const top = $('#card').scrollTop; popup?.remove(); fillCard(t); $('#card').scrollTop = top; }
}
function edit(t, e) { e.file = t.live ? `tracks/track-${t.date}.gpx` : t.file; if (!save(e)) return false; if (!t.live) change(t, e); changed(t); return true; }

/* ---------- the window for typing ---------- */
const sheet = el('section', { id: 'edit', hidden: true }); sheet.setAttribute('role', 'dialog'); document.body.append(sheet);
let closeSheet = () => {};
// What is being typed survives a call, another program or a restart of the page.
const draft = { get: k => store.get('draft', {})[k], set(k, v) { store.set('draft', v ? { [k]: v } : {}); } };
// The Back key of the phone: first the typing window, then the menu, the card and the list. False: nothing was open.
window.goBack = () => {
  if (!sheet.hidden) $('.pair button', sheet).click();
  else if (!panel.hidden) $('#layers button').click();
  else if (popup?.isOpen()) popup.remove();
  else if (!$('#card').hidden) select(null);
  else if (!document.body.classList.contains('closed') && innerWidth < 768) side(false);
  else return false;
  return true;
};
function ask(head, info, fields, ok, more, key) {
  closeSheet(); const kept = key && draft.get(key);
  const inputs = fields.map(([label, value, rows]) => { const i = el(rows ? 'textarea' : 'input', { value: value || '' }); if (rows) i.rows = rows; i.autocapitalize = 'sentences'; return [label, i]; });
  if (kept) inputs.forEach(([, i], n) => { i.value = kept[n] ?? i.value; });
  if (key) for (const [, i] of inputs) i.oninput = () => draft.set(key, inputs.map(([, i]) => i.value));
  const yes = el('button', { className: 'main', textContent: 'Salva' }), no = el('button', { textContent: 'Annulla' });
  const dirty = () => inputs.some(([, i], n) => i.value !== (fields[n][1] || ''));
  const close = () => { sheet.hidden = true; closeSheet = () => {}; if (key) draft.set(key); };
  const leave = () => { sheet.hidden = true; closeSheet = () => {}; };
  closeSheet = leave;
  no.onclick = () => { if (!dirty() || confirm('Chiudere senza salvare?')) close(); };
  yes.onclick = () => { if (ok(...inputs.map(([, i]) => typedText(i.value))) !== false) close(); };
  sheet.setAttribute('aria-label', head);
  sheet.replaceChildren(el('h2', { textContent: head }), ...(info ? [el('small', { textContent: info })] : []), ...inputs.map(([l, i]) => el('label', {}, l, i)), el('div', { className: 'pair' }, no, ...(more ? [more(close)] : []), yes));
  sheet.hidden = false; inputs[inputs.length - 1][1].focus();
}

/* ---------- title and comment of a track, texts of its marks ---------- */
const editButton = el('button', { textContent: 'Modifica' }), dropButton = el('button', { textContent: 'Elimina' });
$('.actions').append(editButton, dropButton);
window.cardMore = t => { editButton.hidden = !editable(t); dropButton.hidden = !t.file?.startsWith(SHARED); $('[data-a=map]')?.toggleAttribute('hidden', !!t.live && !t.pts); };
editButton.onclick = ev => {
  ev.stopPropagation(); const t = selected;
  ask('Modifica', [t.date, t.time].filter(Boolean).join(' '), [['Nome', t.name], ['Commento', t.about, 5]], (name, about) => {
    name = name.replace(/\n/g, ' '); const e = { op: 'card' };
    if (name !== (t.name || '')) e.name = name; if (about !== (t.about || '')) e.about = about;
    return 'name' in e || 'about' in e ? edit(t, e) : true;
  }, null, 'card ' + t.file);
};
dropButton.onclick = ev => {
  ev.stopPropagation(); const t = selected;
  if (!confirm(`Eliminare «${title(t)}» dalla mappa?`)) return;
  if (!t.local || !APP.dropImport(t.importId, true)) if (!save({ op: 'delete', file: t.file })) return;       // already sent: it goes away there too
  if (t.local) APP.dropImport(t.importId, false);
  removeTrack(t); update();
};
function fillCard(t) {                 // the texts of the open card, without loading the track again
  $('#card h2').textContent = title(t);
  $('#card .text').replaceChildren(...(t.about ? [el('p', { textContent: t.about })] : []), ...(t.notes || []).map(n => {
    const b = el('button', { textContent: (n[3] ? n[3] + ' ' : '') + n[2] }); b.onclick = () => { map.easeTo({ center: [n[0], n[1]], zoom: Math.max(map.getZoom(), 14) }); say([n[0], n[1]], noteText(n[2], n[4], t, n)); }; return b; }));
}
const placeText = p => `${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`;
window.noteMore = (c, t, n) => {
  if (!editable(t) && !t.live?.phone) return;
  const b = el('button', { className: 'link', textContent: 'Modifica' }); b.style.display = 'block'; c.append(b);
  b.onclick = () => {
    popup?.remove();
    const send = text => edit(t, { op: 'note', lon: n[0], lat: n[1], old: n[2], text });
    ask('Modifica nota', placeText({ lon: n[0], lat: n[1] }), [['Testo', n[2], 4]], text => {
      if (!text) { toast('Il testo è vuoto. Per togliere la nota premi Elimina'); return false; }
      return text === n[2] || send(text);
    }, close => { const d = el('button', { textContent: 'Elimina' }); d.onclick = () => { if (confirm('Eliminare questa nota?') && send('')) close(); }; return d; }, `note ${t.file || t.date} ${n[0]} ${n[1]}`);
  };
};
const now = () => { const d = new Date(), z = -d.getTimezoneOffset(), p = v => String(v).padStart(2, '0'); return new Date(d - -z * 60000).toISOString().slice(0, 19) + (z < 0 ? '-' : '+') + p(Math.floor(Math.abs(z) / 60)) + ':' + p(Math.abs(z) % 60); };
window.pointMore = (c, p) => {
  const t = selected; if (!t || (!editable(t) && !t.live?.phone)) return;
  const b = el('button', { className: 'link', textContent: 'Aggiungi nota qui' }); b.style.display = 'block'; c.append(b);
  b.onclick = () => { popup?.remove(); ask('Nuova nota', placeText(p), [['Testo', '', 4]], text => {
    if (!text) { toast('Scrivi o detta il testo'); return false; }
    return edit(t, { op: 'add', lon: r5(p.lon), lat: r5(p.lat), ...(p.ele !== undefined ? { ele: p.ele } : {}), ...(p.t ? { time: new Date(p.t * 1000).toISOString().slice(0, 19) + 'Z' } : {}), text });
  }, null, `new ${t.file || t.date} ${p.lat} ${p.lon}`); };
};

/* ---------- a mark where I am ---------- */
let hereAt = 0, hereAcc = 0, hereEle;
locator.on('geolocate', e => { hereAt = Date.now(); hereAcc = e.coords.accuracy; hereEle = e.coords.altitude ?? undefined; });
function whereNow() {
  const live = tracks.find(t => t.live?.phone && t.id === `live-${t.live.id}`), p = live?.pts[live.pts.length - 1];
  const phone = here && Date.now() - hereAt < 60000 ? { lat: here.lat, lon: here.lon, acc: hereAcc, ele: hereEle, at: hereAt } : null;
  const line = p && { lat: p.lat, lon: p.lon, acc: p.acc, ele: p.ele, at: p.t * 1000 };
  return phone && (!line || phone.acc <= 50 || phone.at > line.at + 30000) ? phone : line && Date.now() - line.at < 15 * 60000 ? line : phone;
}
const markButton = el('button', { className: 'fab mark', textContent: '📍' }); markButton.setAttribute('aria-label', 'Segna qui');
map.addControl({ onAdd: () => markButton, onRemove: () => markButton.remove() }, 'top-right');
let asking = false;
markButton.onclick = async () => {
  if (asking) return;
  let p = whereNow();
  if (!p) {                            // no recording and no blue dot: ask the phone itself
    asking = true; toast('Cerco la posizione…');
    p = await new Promise(ok => navigator.geolocation.getCurrentPosition(({ coords: c, timestamp }) => ok({ lat: c.latitude, lon: c.longitude, acc: c.accuracy, ele: c.altitude ?? undefined, at: timestamp }), () => ok(null), { enableHighAccuracy: true, timeout: 20000, maximumAge: 10000 }));
    asking = false;
  }
  if (!p) return toast('Posizione non trovata: riprova all’aperto');
  const time = now(), old = Math.round((Date.now() - p.at) / 60000);
  ask('Segna qui', [placeText(p), p.acc ? `± ${Math.round(p.acc)} m` : '', old > 1 ? `${old} min fa` : ''].filter(Boolean).join(' · '), [['Nota', '', 4]], text => {
    text ||= 'Segno delle ' + time.slice(11, 16);
    const e = { op: 'add', file: `tracks/track-${time.slice(0, 10)}.gpx`, lon: r5(p.lon), lat: r5(p.lat), ...(p.ele != null ? { ele: Math.round(p.ele) } : {}), time, text };
    if (!save(e)) return false;
    const t = tracks.find(t => t.live?.phone && t.date === e.file.slice(13, 23)); if (t) changed(t); else drawLoose();
  }, null, 'mark');
};
// Marks of a day without a line on the map yet.
function drawLoose() {
  const s = map.getSource('loose'); if (!s) return;
  s.setData(fc(edits.filter(e => e.op === 'add' && !tracks.some(t => t.file === e.file || (t.live?.phone && `tracks/track-${t.date}.gpx` === e.file))).map(e => ({ type: 'Feature', properties: { text: e.text }, geometry: { type: 'Point', coordinates: [e.lon, e.lat] } }))));
}
mapLoad.then(() => wait(0)).then(() => {
  map.addSource('loose', { type: 'geojson', data: fc() });
  map.addLayer({ id: 'loose', type: 'circle', source: 'loose', paint: { 'circle-radius': 6, 'circle-color': '#ffd43b', 'circle-stroke-color': '#1c2623', 'circle-stroke-width': 1.5 } });
  map.on('click', 'loose', e => say(e.features[0].geometry.coordinates, e.features[0].properties.text));
  drawLoose(); setInterval(() => { if (!document.hidden) drawLoose(); }, 10000);
});

/* ---------- tracks shared from other programs ---------- */
const trackId = async file => [...new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(file + '#0')))].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 10);     // the same as in build.py
function readShared(text) {
  const d = new DOMParser().parseFromString(text, 'text/xml'), all = (n, x) => [...n.getElementsByTagNameNS('*', x)], one = (n, x) => all(n, x)[0]?.textContent.trim();
  const ok = p => Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180 && (p.lat || p.lon);
  const pt = p => { const ele = parseFloat(one(p, 'ele')), t = Date.parse(one(p, 'time')) / 1000; return { lat: +p.getAttribute('lat'), lon: +p.getAttribute('lon'), ...(isFinite(ele) ? { ele: Math.round(ele) } : {}), ...(t ? { t } : {}) }; };
  const place = s => { const [lon, lat, ele] = s.split(',').map(Number); return { lat, lon, ...(ele ? { ele: Math.round(ele) } : {}) }; };
  const lines = [...[...all(d, 'trkseg'), ...all(d, 'rte')].map(s => [...all(s, 'trkpt'), ...all(s, 'rtept')].map(pt)), ...all(d, 'LineString').map(l => (one(l, 'coordinates') || '').split(/\s+/).filter(Boolean).map(place)), ...all(d, 'Track').map(l => all(l, 'coord').map(c => place(c.textContent.trim().replace(/\s+/g, ','))))].map(l => l.filter(ok)).filter(l => l.length > 1);
  const notes = [...all(d, 'wpt').map(w => [pt(w), [...new Set(['name', 'cmt', 'desc'].map(x => one(w, x)).filter(Boolean))].join('\n')]), ...all(d, 'Placemark').filter(m => all(m, 'Point').length).map(m => [place(one(all(m, 'Point')[0], 'coordinates') || ''), [one(m, 'name'), one(m, 'description')].filter(Boolean).join('\n')])]
    .filter(([p, x]) => ok(p) && x).map(([p, x]) => [r5(p.lon), r5(p.lat), x]);
  return { broken: all(d, 'parsererror').length > 0, lines, notes, about: d.documentElement.localName === 'kml' ? [...all(d, 'LineString').map(l => l.closest('Placemark'))].filter(Boolean).map(m => one(m, 'description')).filter(Boolean).join('\n') : '' };
}
// KML has no place for later changes, and a cut off file cannot be changed: such a track is written as a new GPX.
const esc = s => typedText(String(s)).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const asGpx = (name, { lines, notes, about }) => '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="CellGPX" xmlns="http://www.topografix.com/GPX/1/1">\n'
  + notes.map(([lon, lat, x]) => { const [first, ...rest] = x.split('\n'); return `  <wpt lat="${lat}" lon="${lon}"><name>${esc(first)}</name>${rest.length ? `<desc>${esc(rest.join('\n'))}</desc>` : ''}</wpt>\n`; }).join('')
  + (lines.length ? `  <trk><name>${esc(name)}</name>${about ? `<desc>${esc(about)}</desc>` : ''}\n${lines.map(l => `    <trkseg>\n${l.map(p => `      <trkpt lat="${p.lat}" lon="${p.lon}">${p.ele !== undefined ? `<ele>${p.ele}</ele>` : ''}${p.t ? `<time>${new Date(p.t * 1000).toISOString().slice(0, 19)}Z</time>` : ''}</trkpt>\n`).join('')}    </trkseg>\n`).join('')}  </trk>\n` : '') + '</gpx>\n';
const COLUMN = (l, k, scale) => l.map(p => (p[k] ?? NaN) * scale);
async function takeImports() {
  let last = null, note = '';
  for (const m of JSON.parse(APP.imports())) {
    let t = tracks.find(t => t.importId === m.id); if (t) continue;
    if (m.kept && tracks.some(t => t.file === SHARED + m.name)) { APP.dropImport(m.id, false); continue; }       // the page has it now
    let got; try { got = readShared(APP.importText(m.id)); } catch { got = { lines: [], notes: [] }; }
    if (!got.lines.length && !got.notes.length) { APP.dropImport(m.id, false); note = 'Nessuna traccia in ' + m.name; continue; }
    let km = 0, up = 0, base = null;
    for (const l of got.lines) l.forEach((p, i) => { if (i) km += gone(l[i - 1], p); if (p.ele !== undefined) { if (base === null || p.ele < base) base = p.ele; else if (p.ele - base >= 10) { up += p.ele - base; base = p.ele; } } });
    const at = [...got.lines.flat(), ...got.notes.map(n => ({ lon: n[0], lat: n[1] }))], box = at.reduce((b, p) => [Math.min(b[0], p.lon), Math.min(b[1], p.lat), Math.max(b[2], p.lon), Math.max(b[3], p.lat)], [180, 90, -180, -90]);
    const twin = !m.kept && km && tracks.find(t => !t.live && Math.abs(t.km - km) <= Math.max(0.1, km * 0.01) && t.box.every((v, i) => Math.abs(v - box[i]) < 3e-4));
    if (twin) { APP.dropImport(m.id, false); last = twin; note = 'Questa traccia c’è già'; continue; }
    let name = m.name;
    if (!m.kept) {
      const stem = m.name.normalize('NFC').replace(/\.(gpx|kml)$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^[. ]+/, '').slice(0, 90).trim() || 'Traccia';
      for (let i = 1; ; i++) { name = `${stem}${i > 1 ? ' ' + i : ''}.gpx`; if (![...tracks, ...edits].some(t => t.file.toLowerCase() === (SHARED + name).toLowerCase())) break; }      // also not a name whose removal is on its way
      if (!APP.keepImport(m.id, name, /\.kml$/i.test(m.name) || got.broken ? asGpx(stem, got) : '')) { note = 'Non salvato'; continue; }
    }
    t = { id: await trackId(SHARED + name), set: 'downloaded', importId: m.id, file: SHARED + name, name: name.replace(/\.\w+$/, '').replaceAll('_', ' '), km: Math.round(km * 10) / 10, box, ...(up ? { up: Math.round(up) } : {}), ...(got.notes.length ? { notes: got.notes } : {}), ...(got.about ? { about: got.about } : {}),
      local: got.lines.map(l => ({ lat: COLUMN(l, 'lat', 1e5), lon: COLUMN(l, 'lon', 1e5), ...(l.some(p => p.ele !== undefined) ? { ele: l.map(p => p.ele) } : {}) })) };
    t.geo = [{ type: 'Feature', properties: { id: t.id, way: '' }, geometry: { type: 'MultiLineString', coordinates: got.lines.map(l => l.map(p => [p.lon, p.lat])) } }];
    t.find = findOf(t); for (const e of edits) if (e.file === t.file && e.op !== 'delete') change(t, e);
    tracks.push(t); byId.set(t.id, t); (bySet.downloaded ??= []).push(t);
    if (!m.kept) last = t;
  }
  if (last) { window.sharedOpen = true; solo?.add(last.id); if (!visible(last)) turn([last], true); update(); await select(last, true); } else update();
  if (note) toast(note);
}
let taking = Promise.resolve();
window.newImports = () => { if (window.listLoaded) taking = taking.then(takeImports).catch(e => console.error(e)); };

/* ---------- the screen stays on while the map is open ---------- */
// A map forgotten on a table must not empty the battery: without a touch and without moving the screen may go out after half an hour.
{
  const QUIET = 30 * 60000; let on = store.get('awake', true), used = Date.now(), spot = null, now = null;
  const tell = v => { if (v !== now) { now = v; APP.keepOn(v); } };
  const look = () => {
    const p = whereNow(); if (p && (!spot || gone(spot, p) > 0.1)) { spot = p; used = Date.now(); }
    tell(on && Date.now() - used < QUIET);
  };
  panel.append(el('hr')); tick(panel, on, 'Schermo sempre acceso', v => { on = v; store.set('awake', v); used = Date.now(); look(); });
  for (const e of ['touchstart', 'pointerdown', 'keydown']) addEventListener(e, () => { used = Date.now(); tell(on); }, { passive: true, capture: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { used = Date.now(); now = null; look(); } });
  setInterval(() => { if (!document.hidden) look(); }, 30000); look();
  window.quietTest = ms => { used = Date.now() - ms; spot = whereNow(); look(); return now; };
}
// The map stays in memory when another program is used: after some hours it takes the new tracks.
{
  const born = Date.now();
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - born > 3 * 3600e3 && sheet.hidden && !job) location.reload(); });
}
window.unsent = () => { const n = APP.unsent?.() || 0; return n ? `Da inviare a GitHub: ${n}` : ''; };
if (window.listLoaded) { mergeEdits(); update(); newImports(); } else { const w = setInterval(() => { if (window.listLoaded) { clearInterval(w); newImports(); } }, 200); }
