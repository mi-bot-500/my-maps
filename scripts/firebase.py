#!/usr/bin/env python3
"""Saves the finished days of the Firebase devices as GPX, one file per device and day. Python standard library only.

The devices are listed in site/devices.json. A day is saved when the database has more points than the last time
(stato.json remembers how many), so late points are added and a file edited or removed by hand is left alone.
Nothing is changed or deleted in the database.
"""
import json, os, re, sys, urllib.parse, urllib.request
from datetime import datetime, timedelta
from xml.sax.saxutils import quoteattr
from zoneinfo import ZoneInfo

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.environ.get('FIREBASE_DB', 'https://replygpx-default-rtdb.europe-west1.firebasedatabase.app')
OUT = os.environ.get('FIREBASE_OUT', os.path.join(ROOT, 'firebase_tracks'))
ROME = ZoneInfo('Europe/Rome')
LATE = 14               # days during which late points are still collected
GAP = 3 * 3600          # a longer pause starts a new line, as on the page of the board
POINT = re.compile(r'[ \t]*<trkpt\b.*?</trkpt>\n?', re.S)


def fetch(path, since):
    q = {'orderBy': '"$key"'}
    if since: q['startAt'] = f'"{since}"'
    with urllib.request.urlopen(f'{DB}/{path}.json?{urllib.parse.urlencode(q)}', timeout=60) as r:
        return json.load(r) or {}


def point(t, p):
    lat, lon = p.get('lat'), p.get('lon')
    if not all(isinstance(v, (int, float)) for v in (lat, lon)) or not (abs(lat) <= 90 and abs(lon) <= 180): return None
    if (lat, lon) in ((0, 0), (45, 10)): return None          # no position; trial points of the first day
    more = ' '.join(f'{k}={quoteattr(str(v))}' for k, v in sorted(p.items()) if k not in ('lat', 'lon', 'alt', 'k') and re.fullmatch(r'[a-z]\w*', k) and isinstance(v, (int, float, str)))
    alt = p.get('alt')
    ele = f'<ele>{alt}</ele>' if isinstance(alt, (int, float)) else ''
    return (f'      <trkpt lat="{lat}" lon="{lon}">{ele}<time>{datetime.fromtimestamp(t, ROME).isoformat()}</time>'
            + (f'<extensions><sensors {more}/></extensions>' if more else '') + '</trkpt>\n')


def save(path, name, points):
    """points: {seconds: text}. Keeps the points and the head of a file that is already there."""
    head = f'<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="my-maps firebase" xmlns="http://www.topografix.com/GPX/1/1">\n  <trk>\n    <name>{name}</name>\n'
    if os.path.exists(path):
        with open(path, encoding='utf-8') as f: old = f.read()
        head = old.split('<trkseg', 1)[0].rstrip() + '\n'
        for m in POINT.finditer(old):
            t = re.search(r'<time>([^<]+)', m[0])
            if t: points[int(datetime.fromisoformat(t[1].replace('Z', '+00:00')).timestamp())] = '      ' + m[0].strip() + '\n'
    body, last = '    <trkseg>\n', None
    for t in sorted(points):
        if last and t - last > GAP: body += '    </trkseg>\n    <trkseg>\n'
        body += points[t]; last = t
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + '.tmp', 'w', encoding='utf-8') as f: f.write(head + body + '    </trkseg>\n  </trk>\n</gpx>\n')
    os.replace(path + '.tmp', path)


def main():
    with open(os.path.join(ROOT, 'site', 'devices.json'), encoding='utf-8') as f: devices = json.load(f)
    memory = os.path.join(OUT, 'stato.json')
    state = json.load(open(memory, encoding='utf-8')) if os.path.exists(memory) else {}
    today = datetime.now(ROME).replace(hour=0, minute=0, second=0, microsecond=0)
    failed = False
    for d in devices:
        if 'days' in d: continue        # its days already come as full tracks: no second copy
        seen = state.setdefault(d['id'], {})
        try: raw = fetch(d['path'], int((today - timedelta(days=LATE)).timestamp()) if seen else None)
        except Exception as e: print(d['name'], '- not read:', e, file=sys.stderr); failed = True; continue
        days = {}
        for key, p in raw.items():
            if not key.isdigit() or int(key) >= today.timestamp() or not isinstance(p, dict): continue
            text = point(int(key), p)
            if text: days.setdefault(datetime.fromtimestamp(int(key), ROME).strftime('%Y-%m-%d'), {})[int(key)] = text
        for date, points in sorted(days.items()):
            n = len(points)
            if n < 2 or n <= seen.get(date, 0): continue
            save(os.path.join(OUT, d['name'], f"{date} {d['name']}.gpx"), f"{date} {d['name']}", points)
            seen[date] = n; print(d['name'], date, n, 'points')
    os.makedirs(OUT, exist_ok=True)
    with open(memory, 'w', encoding='utf-8') as f: json.dump(state, f, ensure_ascii=False, indent=1, sort_keys=True); f.write('\n')
    sys.exit(failed)


if __name__ == '__main__': main()
