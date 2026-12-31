#!/usr/bin/env python3
"""Builds the static map site from GPX and KML/KMZ files. Python standard library only.

  python3 scripts/build.py                          uses the repository folders, writes dist/
  python3 scripts/build.py --src archive=/some/dir  reads a set from another folder (may be repeated)

Source files are only read. In the archive, top-level folders starting with "_" are skipped.
"""
import argparse, hashlib, io, json, math, os, re, shutil, sys, zipfile
import xml.etree.ElementTree as ET
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone
from urllib.parse import quote

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import modes

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SETS = {'daily': 'tracks', 'archive': 'my_archive', 'firebase': 'firebase_tracks', 'google': 'my_google_maps', 'downloaded': 'downloaded_tracks'}
OVERVIEW_M = 8            # simplification of the overview lines, metres
FIRST_REAL_YEAR = 2013    # older timestamps in these files come from route editors, not from recordings; only 2007 has real ones
AUTO_NOTE = re.compile(r'\s*(Sosta di|Brief Stop|Stop\b|Posizione corrente|Altezza|Altitude|Elevation|Tempo|Time from|'
                       r'Velocit|Speed|Max\b|Min\b|GPS Logger|Statistics computed|Statistiche calcolate|Distan|Duration|Durata|Average|Total climb|Minimum|Maximum|Salita acc|Discesa acc|Direzione|Precisione|Start of |End of |Inizio di |Fine di |(?:luned|marted|mercoled|gioved|venerd|sabat|domenic)\w* \d+ \w+ \d{4}|\w+day, \w+ \d+, \d{4}|\d{1,2} \w{3} \d{4} at |\d{4}-\d\d-\d\d)', re.I)


MONTHS = {m: i + 1 for i, m in enumerate('gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre'.split())}
MONTHS |= {m: i + 1 for i, m in enumerate('january february march april may june july august september october november december'.split())}
STARTED = re.compile(r'(\d+) (\w+) (\d{4}),? \d+[:.]\d\d')     # date of a recording in a Google My Maps description
STARTED_EN = re.compile(r'day, (\w+) (\d+), (\d{4}) \d+:\d\d')


def started(name, about):
    if m := STARTED.search(about): day, month, year = m[1], m[2], m[3]
    elif m := STARTED_EN.search(about): month, day, year = m[1], m[2], m[3]
    elif m := re.fullmatch(r'(\d\d)\.(\d\d)\.(\d\d)', (name or '').strip()): return f'20{m[3]}-{m[2]}-{m[1]}'
    else: return None
    return f'{year}-{MONTHS[month.lower()]:02}-{int(day):02}' if month.lower() in MONTHS else None


# Icons a person chose for a place: Google My Maps numbers and names used in GPX <sym>.
ICONS = {'1502': '⭐', '1603': '🏠', '1633': '⛰️', '1634': '⛰️', '1644': '🅿️',
         'star': '⭐', 'house': '🏠', 'mountain pass': '⛰️', 'parking': '🅿️'}


# How the person moved: <type> of a track. Ferries are drawn like the way the person came to them.
KINDS = {'car', 'moto', 'foot', 'bike', 'ski', 'water', 'car-ferry', 'moto-ferry', 'bike-ferry', 'foot-ferry'}
PHONE = {'IN_VEHICLE': 'car', 'ON_FOOT': 'foot', 'ON_BICYCLE': 'bike', '0': 'car', '1': 'bike', '2': 'foot', '7': 'foot', '8': 'foot'}      # CellGPX writes it for every point


def local(tag):
    return tag.rsplit('}', 1)[-1]


def when(text):
    try:
        t = datetime.fromisoformat(text.strip().replace('Z', '+00:00'))
    except (ValueError, AttributeError):
        return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return int(t.timestamp()) if t.year >= FIRST_REAL_YEAR or t.year == 2007 else None


def clean(text):
    text = re.sub(r'<br\s*/?>|</(?:p|div)>', '\n', text or '', flags=re.I)
    text = re.sub(r'<[^>]+>', '', text).replace('\xa0', ' ')
    return re.sub(r'\n{3,}', '\n\n', text).strip()


def human(text):
    """The lines typed by a person, without the statistics added by apps."""
    return '\n'.join(x for x in clean(text).split('\n') if x.strip() and not AUTO_NOTE.match(x))


def note(lon, lat, name, *texts, icon=None):
    parts = []
    if AUTO_NOTE.match(name or ''):
        return None
    for t in (name, *texts):
        t = human(t)
        if t and t not in parts:
            parts.append(t)
    return [round(lon, 5), round(lat, 5), '\n'.join(parts), *([icon] if icon else [])] if parts else None


class Own(str):
    """A title typed on the map; it stands above the name of the file."""


def waypoint(f, at):
    """The note of a <wpt>. A mark written on the map (type "nota") is taken word for word."""
    lon, lat, icon = float(at['lon']), float(at['lat']), ICONS.get((f.get('sym') or '').strip().lower())
    if f.get('type') != 'nota': return note(lon, lat, f.get('name'), f.get('cmt'), f.get('desc'), icon=icon)
    text = '\n'.join(x for x in (f.get('name'), f.get('desc')) if x)
    return [round(lon, 5), round(lat, 5), text, *([icon] if icon else [])] if text else None


def rescue(data):
    """A recording cut off in the middle or with a broken header: keeps every complete point."""
    text = re.sub(r'<(/?)[\w-]+:', r'<\1', data.decode('utf-8', 'replace'))
    text = re.sub(r'\s[\w-]+:([\w-]+=)', r' \1', text)
    find = lambda tag, t: ''.join(m[0] for m in re.finditer(rf'<{tag}\b[^>]*?/>|<{tag}\b.*?</{tag}>', t, re.S))
    segs = ''.join(f'<trkseg>{find("trkpt", t)}</trkseg>' for t in text.split('<trkseg')[1:])
    typed = re.search(r'<mappa\b[^>]*/>', text)                               # title and comment typed on the map
    typed = f'<metadata>{typed[0]}</metadata>' if typed else ''
    first = re.search(r'<trk>.*?(?=<trkseg|</trk>)', text, re.S) if typed else None
    return f'<gpx>{typed}{find("wpt", text)}<trk>{find("desc", first[0]) if first else ""}{segs}</trk></gpx>'


class Seg(list):
    kind = None


def moving(segs):
    """-> [(way of moving or None, segment)]: from the file, or worked out where the file does not say."""
    if any(getattr(s, 'kind', None) for s in segs): return [(getattr(s, 'kind', None), s) for s in segs]
    return modes.legs(segs, hint=lambda p: p[4] if len(p) > 4 else None, join=True)


def read_gpx(data):
    """-> [(title, [segments of (lat, lon, ele, time, way of moving or phone's guess)], notes, about)]; all tracks of a file make one entry."""
    try: root = ET.fromstring(data)
    except ET.ParseError: root = ET.fromstring(rescue(data))
    segs, notes, about, kind = [], [], [], None
    own = next((x.attrib for m in root if local(m.tag) == 'metadata' for x in m.iter() if local(x.tag) == 'mappa'), {})
    for el in root.iter():
        tag = local(el.tag)
        if tag in ('trk', 'rte'):
            kind = next((c.text for c in el if local(c.tag) == 'type' and c.text in KINDS), None)
        if tag in ('trkseg', 'rte'):
            seg = []
            for p in el:
                if local(p.tag) not in ('trkpt', 'rtept'):
                    continue
                ele = t = guess = None
                for c in p:
                    if local(c.tag) == 'ele':
                        try: ele = float(c.text)
                        except (TypeError, ValueError): pass
                    elif local(c.tag) == 'time':
                        t = when(c.text)
                    elif local(c.tag) == 'extensions' and not kind:
                        guess = next((PHONE.get(x.get('type')) for x in c if local(x.tag) == 'activity'), None)
                try: lat, lon = float(p.get('lat')), float(p.get('lon'))
                except (TypeError, ValueError): continue
                if -90 <= lat <= 90 and -180 <= lon <= 180 and (lat or lon):
                    seg.append((lat, lon, ele, t, kind or guess))
            if len(seg) > 1:
                segs.append(Seg(seg)); segs[-1].kind = kind
        elif tag == 'wpt':
            f = {local(c.tag): c.text for c in el}
            n = waypoint(f, el.attrib)
            url = next((c.get('href') for c in el if local(c.tag) == 'link'), None) or ''
            if n and url.startswith('https://maps.google.com/'): n += [None] * (4 - len(n)) + [url]
            if n and n not in notes: notes.append(n)
        elif tag in ('trk', 'metadata'):
            for c in el:
                if local(c.tag) in ('desc', 'cmt') and human(c.text):
                    about.append(human(c.text))
    if own.get('comment') == 'desc':       # typed on the map: the <desc> of the first line, word for word
        at = next((x for x in root if local(x.tag) == 'trk'), None)
        if at is None: at = next(x for x in root if local(x.tag) == 'metadata')
        about = [next((c.text or '' for c in at if local(c.tag) == 'desc'), '')]
    return [(Own(own['title']) if own.get('title') else None, segs, notes, '\n'.join(dict.fromkeys(about)))] if segs or notes else []


def read_kml(data):
    """Every line of a KML is a separate entry; its points become notes of one common entry."""
    out, notes = [], []
    for pm in ET.fromstring(data).iter():
        if local(pm.tag) != 'Placemark':
            continue
        f = {local(c.tag): c.text for c in pm}
        segs = []
        for el in pm.iter():
            if local(el.tag) not in ('LineString', 'Point'):
                continue
            text = next((c.text for c in el if local(c.tag) == 'coordinates'), '') or ''
            pts = []
            for c in text.split():
                v = c.split(',')
                try: pts.append((float(v[1]), float(v[0]), float(v[2]) if len(v) > 2 and float(v[2]) else None, None))
                except (ValueError, IndexError): pass
            if local(el.tag) == 'LineString' and len(pts) > 1:
                segs.append(pts)
            elif local(el.tag) == 'Point' and pts:
                m = re.search(r'icon-(\d+)', f.get('styleUrl') or '')
                n = note(pts[0][1], pts[0][0], f.get('name'), f.get('description'), icon=ICONS.get(m[1]) if m else None)
                if n and n not in notes: notes.append(n)
        if segs:
            out.append((clean(f.get('name')) or None, segs, [], human(f.get('description')), started(clean(f.get('name')), clean(f.get('description')))))
    if notes:
        out.append((None, [], notes, ''))
    return out


def metres(a, b):
    p, q = math.radians(a[0]), math.radians(b[0])
    h = math.sin((q - p) / 2) ** 2 + math.cos(p) * math.cos(q) * math.sin(math.radians(b[1] - a[1]) / 2) ** 2
    return 12742000 * math.asin(min(1, math.sqrt(h)))


def simplify(seg, eps):
    """Douglas-Peucker, returns the kept points."""
    k = math.cos(math.radians(seg[0][0])) * 111320
    xy = [(p[1] * k, p[0] * 110540) for p in seg]
    keep, todo = {0, len(seg) - 1}, [(0, len(seg) - 1)]
    while todo:
        i, j = todo.pop()
        (ax, ay), (bx, by) = xy[i], xy[j]
        dx, dy = bx - ax, by - ay
        ll, far, at = dx * dx + dy * dy, eps, None
        for n in range(i + 1, j):
            px, py = xy[n][0] - ax, xy[n][1] - ay
            u = max(0, min(1, (px * dx + py * dy) / ll)) if ll else 0
            d = math.hypot(px - u * dx, py - u * dy)
            if d > far: far, at = d, n
        if at is not None:
            keep.add(at); todo += [(i, at), (at, j)]
    return [seg[i] for i in sorted(keep)]


def polyline(seg):
    """Google encoded polyline, precision 5."""
    out, last = [], (0, 0)
    for p in seg:
        cur = (round(p[0] * 1e5), round(p[1] * 1e5))
        for v in (cur[0] - last[0], cur[1] - last[1]):
            v = ~(v << 1) if v < 0 else v << 1
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1f)) + 63)); v >>= 5
            out.append(chr(v + 63))
        last = cur
    return ''.join(out)


def climb(segs):
    """Total ascent; changes under 10 m are treated as GPS noise."""
    total, base = 0, None
    for seg in segs:
        for p in seg:
            if p[2] is None: continue
            if base is None or p[2] < base: base = p[2]
            elif p[2] - base >= 10: total += p[2] - base; base = p[2]
    return round(total)


def deltas(values, scale=1):
    out, last = [], 0
    for v in values:
        v = last if v is None else round(v * scale)
        out.append(v - last); last = v
    return out


def process(job):
    set_name, path, rel = job
    try:
        with open(path, 'rb') as f: data = f.read()
        if path.lower().endswith('.gpx'):
            entries = read_gpx(data)
        else:
            if data[:2] == b'PK':
                with zipfile.ZipFile(io.BytesIO(data)) as z:
                    data = z.read(next(n for n in z.namelist() if n.lower().endswith('.kml')))
            entries = read_kml(data)
    except Exception as e:
        return rel, None, f'{type(e).__name__}: {e}'

    stem, out = os.path.splitext(os.path.basename(rel))[0], []
    named = re.match(r'(\d{4}-\d\d-\d\d)(?:-(\d\d)(\d\d))?(?:[-_ ]+(.*))?$', stem)
    daily = re.match(r'track-(\d{4}-\d\d-\d\d)(.*)$', stem)
    if set_name == 'daily' and not daily:
        set_name = 'archive'
    for n, (title, segs, notes, about, *began) in enumerate(entries):
        tid = hashlib.sha1(f'{rel}#{n}'.encode()).hexdigest()[:10]
        times = [p[3] for s in segs for p in s if p[3]]
        t = {'id': tid, 'set': set_name, 'file': rel}
        if daily:
            t['date'], t['name'] = daily[1], ''
        elif named and set_name != 'downloaded':
            t['date'] = named[1]
            if named[2]: t['time'] = f'{named[2]}:{named[3]}'
            t['name'] = (named[4] or '').replace('_', ' ')
        else:
            t['name'] = title if title and len(entries) > 1 else stem.replace('_', ' ')
            if times and set_name != 'downloaded':
                t['date'] = datetime.fromtimestamp(min(times), timezone.utc).strftime('%Y-%m-%d')
        if isinstance(title, Own): t['name'] = str(title)
        if began and began[0]: t['date'] = began[0]
        if set_name == 'firebase' and rel.count('/') > 1: t['device'] = rel.split('/')[1]
        if 'date' not in t and (y := re.match(r'my_archive/(\d{4})/', rel)): t['year'] = y[1]
        if len(entries) > 1 or not path.lower().endswith('.gpx'): t['group'] = stem
        t['km'] = round(sum(metres(a, b) for s in segs for a, b in zip(s, s[1:])) / 1000, 1)
        if len(times) > 1: t['sec'] = max(times) - min(times)
        if any(p[2] is not None for s in segs for p in s): t['up'] = climb(segs)
        if about: t['about'] = about
        ways = [(m, s) for m, s in (moving(segs) if set_name != 'downloaded' else [(None, s) for s in segs]) if len(s) > 1]
        if any(m for m, _ in ways):
            t['ways'] = [(m or '').split('-')[0] for m, _ in ways]
            by = {}
            for m, s in ways: by[m or ''] = by.get(m or '', 0) + sum(metres(a, b) for a, b in zip(s, s[1:])) / 1000
            t['by'] = {m: round(v, 1) for m, v in sorted(by.items(), key=lambda x: -x[1]) if m and v >= .05}
        if notes: t['notes'] = notes
        pts = [(p[1], p[0]) for s in segs for p in s] + [(p[0], p[1]) for p in notes]
        t['box'] = [round(f(p[i] for p in pts), 5) for f, i in ((min, 0), (min, 1), (max, 0), (max, 1))]
        detail = [{'lat': deltas([p[0] for p in s], 1e5), 'lon': deltas([p[1] for p in s], 1e5),
                   **({'ele': deltas([p[2] for p in s])} if any(p[2] is not None for p in s) else {}),
                   **({'t': deltas([p[3] for p in s])} if any(p[3] for p in s) else {})} for s in segs]
        # A delta list starts from zero, so points before the first known value would show 0.
        for s, d in zip(segs, detail):
            for key, i in (('ele', 2), ('t', 3)):
                if key in d and s[0][i] is None:
                    first = next(k for k, p in enumerate(s) if p[i] is not None)
                    d[key][0], d[key][first] = d[key][first], 0
        out.append((t, [polyline(simplify(s, OVERVIEW_M)) for _, s in ways], detail))
    return rel, out, None if out else 'no points'


CELL, KX, KY = 250, 111320 * math.cos(math.radians(45.6)), 111320     # the grid of the CellGPX coverage study


def radio(path):
    """Mobile coverage of one CellGPX day: {square: [Vodafone usable, TIM usable, Vodafone absent, TIM absent]}, shares 0..1.

    Usable is LTE or 5G with RSRP from -115 and SINR from 0; the phone leaves out a negative SINR. Without service the
    operator is missing or replaced by another one, so a SIM that is not named has no signal.
    """
    with open(path, encoding='utf-8', errors='replace') as f: text = f.read()
    squares = {}
    for lat, lon, rest in re.findall(r'<trkpt lat="([^"]*)" lon="([^"]*)">(.*?)</trkpt>', text, re.S):
        sims, foreign, seen = {}, False, False
        for x in re.findall(r'<radio ([^>]*)/>', rest):
            x, seen = dict(re.findall(r'(\w+)="([^"]*)"', x)), True
            op = x.get('op', '').lower()
            if 'vodafone' in op: sims['V'] = x
            elif 'tim' in op.split(): sims['T'] = x
            elif op and x.get('rsrp'): foreign = True
        if not seen or (foreign and not sims): continue
        def usable(x):
            try: return x['rat'] in ('LTE', 'NR') and float(x['rsrp']) >= -115 and float(x['sinr']) >= 0
            except (KeyError, TypeError, ValueError): return False
        key = math.floor(float(lon) * KX / CELL), math.floor(float(lat) * KY / CELL)
        squares.setdefault(key, []).append((usable(sims.get('V')), usable(sims.get('T')), 'V' not in sims, 'T' not in sims))
    return {k: [sum(c) / len(v) for c in zip(*v)] for k, v in squares.items()}


def files(folder, own):
    for base, dirs, names in os.walk(folder):
        if base == folder: dirs[:] = [d for d in dirs if d[0] != '.' and not (own and d[0] == '_')]
        dirs.sort()
        for n in sorted(names):
            if n.lower().endswith(('.gpx', '.kml', '.kmz')) and not n.startswith('.'):
                yield os.path.join(base, n)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--src', action='append', default=[], metavar='SET=DIR')
    ap.add_argument('--out', default=os.path.join(ROOT, 'dist'))
    ap.add_argument('--raw-base', default='', help='URL of the repository files, for the download button')
    a = ap.parse_args()
    out = os.path.abspath(a.out)
    if os.path.exists(out) and os.listdir(out) and not os.path.exists(os.path.join(out, '.built')):
        sys.exit(f'{out} is not a folder made by this script, not touching it.')

    jobs, sources = [], {}
    given = [s.split('=', 1) for s in a.src]
    for name, folder in given or [(k, os.path.join(ROOT, v)) for k, v in SETS.items()]:
        if name not in SETS: sys.exit(f'Unknown set: {name}')
        for p in files(folder, name == 'archive'):
            rel = SETS[name] + '/' + os.path.relpath(p, folder).replace(os.sep, '/')
            if rel in sources: sys.exit(f'Same path twice: {rel}')
            sources[rel] = p; jobs.append((name, p, rel))

    tmp = out + '.tmp'
    shutil.rmtree(tmp, ignore_errors=True)
    shutil.copytree(os.path.join(ROOT, 'site'), tmp)
    # A version in the address: after an update the browser must not join the new page with an old script from its cache.
    page = os.path.join(tmp, 'index.html')
    with open(page, encoding='utf-8') as f: html = f.read()
    app = os.path.join(tmp, 'app.js')
    with open(app, encoding='utf-8') as f: code = f.read()
    for name in ('tiles.js', 'offline.js', 'edits.js'):
        with open(os.path.join(tmp, name), 'rb') as f: code = code.replace(f"'{name}'", f"'{name}?v={hashlib.sha1(f.read()).hexdigest()[:8]}'")
    with open(app, 'w', encoding='utf-8') as f: f.write(code)
    for name in ('app.js', 'style.css'):
        with open(os.path.join(tmp, name), 'rb') as f: html = html.replace(f'"{name}"', f'"{name}?v={hashlib.sha1(f.read()).hexdigest()[:8]}"')
    with open(page, 'w', encoding='utf-8') as f: f.write(html)
    os.makedirs(tmp + '/data/t')
    dump = lambda path, v: open(os.path.join(tmp, path), 'w', encoding='utf-8').write(json.dumps(v, ensure_ascii=False, separators=(',', ':')))
    tracks, lines, skipped, built = [], {k: {} for k in SETS}, [], []
    with ProcessPoolExecutor() as pool:
        for rel, entries, err in pool.map(process, jobs, chunksize=4):
            if err: skipped.append((rel, err))
            built += entries or []
        places = {}
        for day in pool.map(radio, [p for name, p, _ in jobs if name == 'daily'], chunksize=4):
            for k, v in day.items(): places.setdefault(k, []).append(v)
    for t, line, detail in built:
        rel = t['file']
        t['gpx'] = a.raw_base.rstrip('/') + '/' + quote(rel) if a.raw_base else 'src/' + quote(rel)
        tracks.append(t); lines[t['set']][t['id']] = line
        dump(f"data/t/{t['id']}.json", detail)
    if len({t['id'] for t in tracks}) != len(tracks): sys.exit('Track id collision')
    if not a.raw_base:      # local preview: links to the originals
        for rel, p in sources.items():
            q = os.path.join(tmp, 'src', rel); os.makedirs(os.path.dirname(q), exist_ok=True); os.symlink(os.path.abspath(p), q)
    tracks.sort(key=lambda t: (t.get('date', ''), t.get('time', ''), t['name']), reverse=True)
    try:      # changes made on the map: the app forgets those that are in the files now
        with open(os.path.join(ROOT, 'edits', 'log.json'), encoding='utf-8') as f: edits = json.load(f)
    except (FileNotFoundError, ValueError): edits = {}
    dump('data/index.json', {'built': datetime.now(timezone.utc).isoformat(timespec='seconds'), 'tracks': tracks, 'edits': edits})
    # Places from OpenStreetMap, collected by poi.py. The list spares the page requests for squares that do not exist.
    poi = os.path.join(ROOT, 'poi'); squares = sorted(n[:-5] for n in os.listdir(poi) if n.endswith('.json')) if os.path.isdir(poi) else []
    dump('data/poi.json', squares)
    for n in squares: os.makedirs(os.path.join(tmp, 'data/poi'), exist_ok=True); shutil.copy(os.path.join(poi, n + '.json'), os.path.join(tmp, 'data/poi'))
    # Every day weighs the same, so a long stay does not outweigh the other days.
    dump('data/radio.json', {'cell': CELL, 'kx': KX, 'ky': KY, 'places': [[*k, len(d), *(round(100 * sum(c) / len(d)) for c in zip(*d))] for k, d in sorted(places.items())]})
    for k, v in lines.items(): dump(f'data/{k}.json', v)
    # What the CellGPX app keeps on the phone: it fetches only the files whose sum has changed.
    sums = {}
    for folder, _, names in os.walk(os.path.join(tmp, 'data')):
        for n in names:
            p = os.path.join(folder, n)
            with open(p, 'rb') as f: sums[os.path.relpath(p, tmp).replace(os.sep, '/')] = hashlib.sha1(f.read()).hexdigest()[:8]
    for n, p in [('./', 'index.html')] + [(n, n) for n in ('app.js', 'style.css', 'tiles.js', 'offline.js', 'edits.js', 'mappa.json', 'devices.json')]:
        with open(os.path.join(tmp, p), 'rb') as f: sums[n] = hashlib.sha1(f.read()).hexdigest()[:8]
    dump('data/files.json', dict(sorted(sums.items())))
    open(tmp + '/.built', 'w').close()
    if os.path.exists(out): shutil.rmtree(out)
    os.rename(tmp, out)
    for k in SETS: print(f'{k:11}{sum(t["set"] == k for t in tracks):5} tracks')
    print(f'radio      {len(places):5} places')
    for rel, err in skipped: print('skipped', rel, '-', err)


if __name__ == '__main__':
    main()
