#!/usr/bin/env python3
"""Writes into the GPX files what was typed on the map inside CellGPX. Python standard library only.

The app uploads one small file per change, edits/<id>.json:
  {"file": "my_archive/2023/x.gpx", "op": "card", "name": "...", "about": "..."}      title and comment, only the changed ones
  {"file": ..., "op": "add", "lon":, "lat":, "ele":, "time": "...", "text": "..."}    a new mark
  {"file": ..., "op": "note", "lon":, "lat":, "old": "...", "text": "..."}            another text of a mark, empty: remove it
  {"file": ..., "op": "delete"}                                                       only a file shared from the phone
A change is applied once and then its file goes away; edits/log.json remembers the ids, the page tells them to the app.
A change of a file that has not arrived yet (today's track) waits. The points of a track are never touched.
"""
import glob, hashlib, json, os, re, sys, time
import xml.parsers.expat as expat
from xml.sax.saxutils import escape, quoteattr

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build

ROOT = os.environ.get('EDITS_ROOT', build.ROOT)
SHARED = 'downloaded_tracks/Dal telefono/'
ALLOWED = re.compile(r'(tracks|my_archive|firebase_tracks|downloaded_tracks)/(?!.*(^|/)\.\.?(/|$)).+\.gpx', re.I)
WAIT_DAYS, KEEP_LOG, KEEP_DAYS = 7, 2000, 30


class Node:
    def __init__(self, tag, attrs, start): self.tag, self.attrs, self.start, self.kids, self.text = tag, attrs, start, [], ''; self.full = False


def outline(data):
    """The file as a tree with byte offsets; the points of the lines are left out."""
    p, top = expat.ParserCreate(), Node('', {}, 0); stack = [top]
    p.buffer_text = True
    def start(tag, attrs): n = Node(tag, attrs, p.CurrentByteIndex); stack[-1].kids.append(n); stack[-1].full = True; stack.append(n)
    def end(tag):
        n = stack.pop(); at = p.CurrentByteIndex
        single = data[at - 2:at] == b'/>' and not n.full and not n.text       # <x/>: the parser stands behind it
        n.close, n.end = at, at if single else data.index(b'>', at) + 1
        if build.local(tag) in ('trkpt', 'rtept'): stack[-1].kids.pop()
    def text(t): stack[-1].text += t
    p.StartElementHandler, p.EndElementHandler, p.CharacterDataHandler = start, end, text
    p.Parse(data, True)
    return top.kids[0]


class Gpx:
    """Text changes at byte offsets, so everything else in the file stays as it was."""
    def __init__(self, data):
        self.data, self.root, self.changes = data, outline(data), []
        m = re.match(rb'[^>]*?encoding=["\']([\w-]+)', data[:200]); self.enc = m[1].decode() if m else 'utf-8'
        self.ns = self.root.tag[:-len(build.local(self.root.tag))]

    def kids(self, node, *tags): return [k for k in node.kids if build.local(k.tag) in tags]
    def put(self, a, b, xml): self.changes.append((a, b, xml.encode(self.enc, 'xmlcharrefreplace')))
    def el(self, tag, text): return f'<{self.ns}{tag}>{escape(text)}</{self.ns}{tag}>'

    def open_end(self, n):
        """Offset just after the opening tag."""
        i, quote = n.start, None
        while True:
            c = self.data[i:i + 1]
            if quote: quote = None if c == quote else quote
            elif c in (b'"', b"'"): quote = c
            elif c == b'>': break
            i += 1
        if self.data[i - 1:i] == b'/': raise ValueError('empty element')
        return i + 1

    def inside(self, n, after=()):
        """Offset for a new child: after the last of the given ones, or first."""
        prev = [k for k in n.kids if build.local(k.tag) in after]
        return prev[-1].end if prev else self.open_end(n)

    def result(self):
        out, at = [], 0
        for a, b, xml in sorted(self.changes, key=lambda c: (c[0], c[1])):
            if a < at: raise ValueError('overlapping changes')
            out += [self.data[at:a], xml]; at = b
        return b''.join(out + [self.data[at:]])


def opened(data):
    """The same file with <metadata/>, <trk/> or <wpt .../> written as a pair of tags."""
    return re.sub(rb'<((?:\w+:)?(?:metadata|wpt|trk))((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|\'[^\']*\'))*)\s*/>', rb'<\1\2></\1>', data)


def valid(text): return re.sub('[^\t\n\x20-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]', '', text or '').strip()


def with_metadata(data):
    g = Gpx(data)
    if not g.kids(g.root, 'metadata'): g.put(g.open_end(g.root), g.open_end(g.root), f'\n  <{g.ns}metadata></{g.ns}metadata>')
    return g.result()


def card(data, name, about):
    data = with_metadata(data); g = Gpx(data); meta = g.kids(g.root, 'metadata')[0]
    ext = g.kids(meta, 'extensions'); own = [k for e in ext for k in g.kids(e, 'mappa')]
    attrs = {k: v for o in own for k, v in o.attrs.items() if k in ('title', 'comment')}
    if name is not None: attrs.pop('title', None); attrs.update({'title': name} if name else {})
    if about is not None:
        attrs['comment'] = 'desc'
        # The comment is the <desc> of the first line, where other programs show it too; what a program has written there moves to <cmt>.
        trk = g.kids(g.root, 'trk'); at = trk[0] if trk else meta; old = g.kids(at, 'desc'); cmt = g.kids(at, 'cmt')
        auto = '\n'.join(x for o in old for x in build.clean(o.text).split('\n') if x.strip() and build.AUTO_NOTE.match(x))
        for o in old: g.put(o.start, o.end, '')
        if auto:
            for c in cmt: g.put(c.start, c.end, '')
            auto = '\n'.join(filter(None, [*(c.text.strip() for c in cmt), auto]))
        place = g.inside(at, ('name',) if auto or not cmt else ('name', 'cmt'))
        g.put(place, place, (g.el('cmt', auto) if auto else '') + g.el('desc', about))
    tag = '<mappa xmlns="https://mi-bot-500.github.io/my-maps/"' + ''.join(f' {k}={quoteattr(v)}' for k, v in sorted(attrs.items())) + '/>'
    for o in own: g.put(o.start, o.end, '')
    if ext: g.put(ext[0].close, ext[0].close, tag)
    else: g.put(meta.close, meta.close, f'<{g.ns}extensions>{tag}</{g.ns}extensions>')
    return g.result()


def texts(g, text):
    first, _, rest = text.partition('\n')
    return g.el('name', first) + (g.el('desc', rest) if rest else '')


def add(data, e):
    g = Gpx(data); lat, lon = float(e['lat']), float(e['lon'])
    for w in g.kids(g.root, 'wpt'):                       # already here
        old = build.waypoint({build.local(k.tag): k.text for k in w.kids}, w.attrs)
        if old and old[:3] == [round(lon, 5), round(lat, 5), valid(e['text'])]: return data
    if not (abs(lat) <= 90 and abs(lon) <= 180): raise ValueError('bad place')
    ele = f'<{g.ns}ele>{float(e["ele"]):.0f}</{g.ns}ele>' if e.get('ele') is not None else ''
    when = g.el('time', e['time']) if re.fullmatch(r'[\dT:+.Z-]{16,35}', e.get('time') or '') else ''
    at = g.inside(g.root, ('metadata', 'wpt'))
    if not g.kids(g.root, 'metadata', 'wpt') and (first := g.kids(g.root, 'trk', 'rte')): at = first[0].start      # GPX 1.0 has its fields before
    g.put(at, at, f'\n  <{g.ns}wpt lat="{lat:.6f}" lon="{lon:.6f}">{ele}{when}{texts(g, valid(e["text"]))}{g.el("type", "nota")}</{g.ns}wpt>\n  ')
    return g.result()


def note(data, e):
    g, text = Gpx(data), valid(e['text'])
    for w in g.kids(g.root, 'wpt'):
        old = build.waypoint({build.local(k.tag): k.text for k in w.kids}, w.attrs)
        if not old or old[0] != round(e['lon'], 5) or old[1] != round(e['lat'], 5) or old[2] != e['old']: continue
        if not text: g.put(w.start, w.end, ''); return g.result()
        auto = '\n'.join(x for k in g.kids(w, 'desc', 'cmt') for x in build.clean(k.text).split('\n') if x.strip() and build.AUTO_NOTE.match(x))
        if any(k.text == 'nota' for k in g.kids(w, 'type')): auto = '\n'.join(k.text for k in g.kids(w, 'cmt'))
        for k in g.kids(w, 'name', 'desc', 'cmt', 'type'): g.put(k.start, k.end, '')
        at = g.inside(w, ('ele', 'time', 'magvar', 'geoidheight'))
        g.put(at, at, texts(g, text).replace(f'</{g.ns}name>', f'</{g.ns}name>' + (g.el('cmt', auto) if auto else ''), 1))
        tail = g.kids(w, 'fix', 'sat', 'hdop', 'vdop', 'pdop', 'ageofdgpsdata', 'dgpsid', 'extensions'); end = tail[0].start if tail else w.close
        g.put(end, end, g.el('type', 'nota'))
        return g.result()
    raise ValueError('mark not found')


def points(data): return re.findall(rb'<(?:\w+:)?(?:trkpt|rtept)\b.*?(?:/>|</(?:\w+:)?(?:trkpt|rtept)>)', data, re.S)


def apply(e):
    """-> True when done, False when the file is not here yet."""
    if not ALLOWED.fullmatch(e['file']): raise ValueError('file not allowed')
    path = os.path.join(ROOT, e['file'])
    if not os.path.isfile(path):
        day = re.fullmatch(r'tracks/track-(\d{4})(-\d\d-\d\d)\.gpx', e['file'])
        if time.time() - int(e['id']) / 1000 < WAIT_DAYS * 86400: return False
        if not day or e['op'] == 'delete': raise ValueError('no such file')
        path = os.path.join(ROOT, 'my_archive', day[1], f'{day[1]}{day[2]} Note.gpx')     # that day has left no track: the marks are kept
        if not os.path.isfile(path):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, 'w') as f: f.write('<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="CellGPX" xmlns="http://www.topografix.com/GPX/1/1">\n  <metadata></metadata>\n</gpx>\n')
    if e['op'] == 'delete':
        if not e['file'].startswith(SHARED): raise ValueError('only files shared from the phone')
        os.remove(path); return True
    with open(path, 'rb') as f: old = f.read()
    data = opened(old)
    if e['op'] == 'card': new = card(data, None if e.get('name') is None else valid(e['name']).replace('\n', ' '), None if e.get('about') is None else valid(e['about']))
    elif e['op'] == 'add': new = add(data, e)
    elif e['op'] == 'note': new = note(data, e)
    else: raise ValueError('unknown change')
    outline(new)                                          # still a correct file
    if points(new) != points(old): raise ValueError('the points would change')
    with open(path + '.tmp', 'wb') as f: f.write(new)
    os.replace(path + '.tmp', path)
    return True


def blob(path):
    with open(path, 'rb') as f: b = f.read()
    return hashlib.sha1(b'blob %d\0' % len(b) + b).hexdigest()


def read(path):
    try:
        with open(path, encoding='utf-8') as f: v = json.load(f)
        return v if isinstance(v, dict) else {}
    except (FileNotFoundError, ValueError): return {}


def write(path, v):
    with open(path + '.tmp', 'w', encoding='utf-8') as f: json.dump(v, f, ensure_ascii=False, indent=0)
    os.replace(path + '.tmp', path)


def remember(days, e):
    """The phone may send a day again, longer and without what was typed here: the changes of the last days are kept."""
    if not e['file'].startswith('tracks/') or not os.path.isfile(os.path.join(ROOT, e['file'])): return
    d = days.setdefault(e['file'], {'edits': []})
    if all(x['id'] != e['id'] for x in d['edits']): d['edits'].append(e)
    d['sha'] = blob(os.path.join(ROOT, e['file']))


def restore(days):
    for file, d in list(days.items()):
        path = os.path.join(ROOT, file)
        if max(int(e['id']) for e in d['edits']) / 1000 < time.time() - KEEP_DAYS * 86400: del days[file]; continue
        if not os.path.isfile(path) or blob(path) == d.get('sha'): continue
        for e in d['edits']:
            try: apply(e)
            except ValueError as x: print('again', e['id'], x)
        d['sha'] = blob(path); print('written again', file)


def main():
    folder = os.path.join(ROOT, 'edits'); memory = os.path.join(folder, 'log.json')
    log, kept = read(memory), os.path.join(folder, 'days.json')
    days = read(kept); before = json.dumps(days); restore(days)
    for path in sorted(glob.glob(os.path.join(glob.escape(folder), '[0-9]*.json'))):
        n = os.path.basename(path)[:-5]
        if n not in log:
            try:
                with open(path, encoding='utf-8') as f: e = json.load(f)
                e['id'] = n
                if not apply(e): print('waits', n); continue
                log[n] = ''; remember(days, e)
            except Exception as x:
                log[n] = f'{type(x).__name__}: {x}'[:200]
                os.makedirs(folder + '/rifiutate', exist_ok=True); os.replace(path, f'{folder}/rifiutate/{n}.json')     # the text is not lost
            print('done', n, log[n])
        if os.path.exists(path): os.remove(path)
    if log:
        write(memory, dict(sorted(log.items())[-KEEP_LOG:]))
    if json.dumps(days) != before: write(kept, days)


if __name__ == '__main__':
    main()
