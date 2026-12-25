#!/usr/bin/env python3
"""Collects useful mountain places from OpenStreetMap into poi/<lat>_<lon>.json, one file per square degree.

Run by hand when the places should be refreshed (about 20 minutes, the public servers are slow):
  python3 scripts/poi.py            only the missing squares
  python3 scripts/poi.py --all      every square again; an old file stays until its new one has arrived
  python3 scripts/poi.py 45_10      only these squares
Data: (c) OpenStreetMap contributors, ODbL.
"""
import json, math, os, sys, time, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'poi')
SERVERS = ['https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter']
SQUARES = [(a, o) for a in range(44, 48) for o in range(6, 14)] + [(a, o) for a in range(41, 44) for o in range(10, 15)]   # Alps, northern and central Italy
QUERY = '''[out:json][timeout:80][bbox:%s,%s,%s,%s];
(nwr["amenity"="drinking_water"]["access"!~"^(private|no)$"];node["natural"="spring"]["drinking_water"!="no"];
nwr["tourism"~"^(alpine_hut|wilderness_hut)$"];nwr["amenity"="shelter"]["shelter_type"~"^(basic_hut|weather_shelter|lean_to)$"];
node["mountain_pass"="yes"];node["natural"="saddle"]["name"];
nwr["amenity"="parking"]["access"!~"^(private|customers|no|permit)$"]["parking"!~"^(underground|multi-storey|street_side|lane|on_street|rooftop)$"];);
out center qt;
way["highway"="path"]["sac_scale"];
out skel geom qt;'''


def kind(t):
    if t.get('tourism') == 'alpine_hut': return 'hut'
    if t.get('tourism') == 'wilderness_hut' or t.get('amenity') == 'shelter': return 'shelter'
    if t.get('mountain_pass') == 'yes' or t.get('natural') == 'saddle': return 'pass'
    if t.get('amenity') == 'drinking_water': return 'water'
    if t.get('natural') == 'spring': return 'water' if t.get('drinking_water') == 'yes' else 'spring'
    return 'parking'


def ask(a, o, size=0.5):
    """All elements of one quarter of a square."""
    data = urllib.parse.urlencode({'data': QUERY % (a, o, a + size, o + size)}).encode()
    for n in range(8):
        try:
            req = urllib.request.Request(SERVERS[0 if n < 4 else n % len(SERVERS)], data, {'User-Agent': 'my-maps-poi/1.0'})
            with urllib.request.urlopen(req, timeout=100) as r: d = json.load(r)
            if d.get('remark'): raise ValueError(d['remark'])      # the server gave up: the list is not complete
            return d['elements']
        except Exception as e:
            print(f'{a}_{o} try {n + 1}: {str(e)[:90]}', flush=True); time.sleep(5 * 2 ** min(n, 4))


def square(key):
    a, o = key; out = os.path.join(OUT, f'{a}_{o}.json')
    parts = [ask(a + y, o + x) for y in (0, 0.5) for x in (0, 0.5)]
    if None in parts: return f'{a}_{o} FAILED'
    found, near = [], {}                                           # near: points of the mountain paths, by squares of about 300 m
    for e in (e for p in parts for e in p):
        if 'tags' in e: found.append(e); continue
        for g in e.get('geometry', []): near.setdefault((int(g['lat'] / .003), int(g['lon'] / .003)), []).append((g['lat'], g['lon']))
    def by_path(la, lo):
        k = math.cos(math.radians(la)); y, x = int(la / .003), int(lo / .003)
        return any(math.hypot(la - p, (lo - q) * k) * 111320 < 250 for i in (-1, 0, 1) for j in (-1, 0, 1, -2, 2) for p, q in near.get((y + i, x + j), ()))
    seen, places = set(), []
    for e in found:
        t, c = e['tags'], e.get('center', e)
        if (e['type'], e['id']) in seen or not (a <= c['lat'] < a + 1 and o <= c['lon'] < o + 1): continue
        seen.add((e['type'], e['id'])); k = kind(t)
        if k == 'parking' and not by_path(c['lat'], c['lon']): continue       # only those where a mountain path starts
        extra = {'ele': t.get('ele'), 'seasonal': t.get('seasonal')}
        if k in ('hut', 'shelter'): extra |= {'phone': t.get('phone') or t.get('contact:phone'), 'web': t.get('website') or t.get('contact:website'), 'hours': t.get('opening_hours')}
        if k == 'parking': extra = {'fee': t.get('fee'), 'ele': None}
        place = [k, round(c['lon'], 5), round(c['lat'], 5), t.get('name', '')]
        extra = {x: v for x, v in extra.items() if v}
        places.append(place + [extra] if extra else place)
    places.sort(key=lambda p: (p[0], p[1], p[2]))
    with open(out + '.new', 'w', encoding='utf-8') as f: json.dump(places, f, ensure_ascii=False, separators=(',', ':'))
    os.replace(out + '.new', out)
    return f'{a}_{o} {len(places)}'


if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True); args = sys.argv[1:]
    todo = [tuple(map(int, x.split('_'))) for x in args if x != '--all'] or SQUARES
    if not args: todo = [k for k in todo if not os.path.exists(os.path.join(OUT, '%d_%d.json' % k))]
    with ThreadPoolExecutor(2) as pool:
        for line in pool.map(square, todo): print(line, flush=True)
