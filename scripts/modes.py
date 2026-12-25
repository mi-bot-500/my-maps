"""How a recording was made: by car, on foot, by bike, on skis or on water. Python standard library only.

legs(segs, ...) works on segments of (lat, lon, ele, time, ...) and returns [(mode, segment)]:
the same points in the same order, cut where the way of moving changes. Modes: car, moto, foot, bike, ski, water; car-ferry is a car on a ferry.
"""
import json, math, os
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
MODES = ('foot', 'bike', 'car')
# Upper edges of the speed classes (km/h) and -log P(speed | mode), one row per mode; learnt from
# CellGPX days, where the phone itself wrote what the person was doing.
EDGES = (2, 4, 5.5, 7, 9, 12, 16, 21, 27, 35, 50, 1e9)
COST = json.load(open(os.path.join(HERE, 'modes.json')))['cost'] if os.path.exists(os.path.join(HERE, 'modes.json')) else None
SWITCH = 9.0            # cost of changing the mode in the middle of a recording
BREAK = 3.0             # the same after a stop or a gap longer than ten minutes
LAKES = None


def metres(a, b):
    k = math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot(a[0] - b[0], (a[1] - b[1]) * k) * 111195


def lakes():
    global LAKES
    if LAKES is None:
        LAKES = []
        for ring in json.load(open(os.path.join(HERE, 'lakes.json'))):
            LAKES.append((min(p[1] for p in ring), max(p[1] for p in ring), min(p[0] for p in ring), max(p[0] for p in ring), ring))
    return LAKES


def on_water(p, shore=60):
    """Inside a lake and not within `shore` metres of the bank, where the roads are."""
    for a, b, c, d, ring in lakes():
        if not (a < p[0] < b and c < p[1] < d): continue
        k, inside, near = math.cos(math.radians(p[0])), False, 1e9
        for (x1, y1), (x2, y2) in zip(ring, ring[1:]):
            if (y1 > p[0]) != (y2 > p[0]) and p[1] < (x2 - x1) * (p[0] - y1) / (y2 - y1) + x1: inside = not inside
            ax, ay, dx, dy = (x1 - p[1]) * k, y1 - p[0], (x2 - x1) * k, y2 - y1
            u = max(0, min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy))) if dx or dy else 0
            near = min(near, math.hypot(ax + u * dx, ay + u * dy))
        if inside and near * 111195 > shore: return True
    return False


def bins(pts):
    """One entry a minute: [first index, last index, speed, metres, minutes since the entry before]."""
    out, last = [], None
    for i, p in enumerate(pts):
        m = p[3] // 60
        if out and out[-1][5] == m: out[-1][1] = i
        else: out.append([i, i, 0.0, 0.0, m - out[-1][5] if out else 0, m])
        if last is not None and p[3] - last[3] < 8: continue
        if last is not None:
            d, t = metres(last, p), p[3] - last[3]
            if d / t < 70: out[-1][2] += t; out[-1][3] += d
        last = p
    for b in out: b[2] = b[3] / b[2] * 3.6 if b[2] else 0.0
    return out


def speed_class(v):
    return next(i for i, e in enumerate(EDGES) if v < e)


def lifts(pts):
    """Ski lifts: at least 90 m up, steeper than any road and faster than anyone climbs on foot."""
    q, last = [], None
    for i, p in enumerate(pts):
        if p[2] is not None and (last is None or p[3] - last >= 20): q.append((i, p)); last = p[3]
    out, i = [], 0
    while i < len(q) - 1:
        j, way = i, 0.0
        while j + 1 < len(q) and q[j + 1][1][2] >= q[j][1][2] - 2 and q[j + 1][1][3] - q[j][1][3] < 240:
            way += metres(q[j][1], q[j + 1][1]); j += 1
        up, dt = q[j][1][2] - q[i][1][2], q[j][1][3] - q[i][1][3]
        if up >= 90 and dt >= 80 and 0.55 <= up / dt <= 8 and up / max(way, 1) > 0.13: out.append((q[i][0], q[j][0]))
        i = max(j, i + 1)
    return out


def tidy(B, mode, pts):
    """Nobody changes a bike for a car while moving: such neighbours are one ride, named after its longer part."""
    def pause(k):       # minutes of standing around the border between k-1 and k
        n = B[k][4] - 1
        for step, x in ((-1, k - 1), (1, k)):
            while 0 <= x < len(B) and B[x][2] < 2: n += max(1, B[x][4]); x += step
        return n
    parts, a = [], 0
    for k in range(1, len(B) + 1):
        if k == len(B) or mode[k] != mode[a]: parts.append([mode[a], a, k, sum(b[3] for b in B[a:k])]); a = k
    for n, p in enumerate(parts):       # slow bits at the foot of the slopes are still skiing
        if p[0] == 'bike' and p[3] < 7000 and any(0 <= x < len(parts) and parts[x][0] == 'ski' for x in (n - 1, n + 1)): p[0] = 'ski'
    def outing(n):      # a loop back to the parked car, or the end or start of a ride with stops: a real bike
        _, a, z, m = parts[n]
        v = sorted(b[2] for b in B[a:z] if b[2] >= 4)
        if not v or v[len(v) // 2] >= 20: return False
        if m > 2000 and metres(pts[B[a][0]], pts[B[z - 1][1]]) < 400: return True
        for step in (-1, 1):
            x = n + step
            while 0 <= x < len(parts) and parts[x][0] == 'foot': x += step
            if abs(x - n) > 1 and 0 <= x < len(parts) and parts[x][0] == 'bike': return True
        return False
    sure = {n for n in range(len(parts)) if parts[n][0] == 'bike' and outing(n)}
    n = 0
    while n < len(parts):
        z = n
        while n not in sure and z + 1 not in sure and parts[z][0] in ('bike', 'car') and z + 1 < len(parts) and parts[z + 1][0] in ('bike', 'car') and pause(parts[z + 1][1]) < 4: z += 1
        if z > n:
            km = {m: sum(p[3] for p in parts[n:z + 1] if p[0] == m) for m in ('bike', 'car')}
            for p in parts[n:z + 1]: p[0] = max(km, key=km.get)
        n = z + 1
    if any(p[0] == 'ski' for p in parts):       # a bus or a ski train, not a bike
        for p in parts:
            if p[0] == 'bike': p[0] = 'car'
    for m, a, z, _ in parts:
        for k in range(a, z): mode[k] = m


def rides(B, mode, pts, hint):
    """Slow stretches of a bike ride are the bike too; a real walk of ten minutes or more stays a walk."""
    def cut():
        out, a = [], 0
        for k in range(1, len(B) + 1):
            if k == len(B) or mode[k] != mode[a]: out.append((mode[a], a, k)); a = k
        return out
    way = lambda a, z: sum(b[3] for b in B[a:z])
    def speeds(a, z): return sorted(b[2] for b in B[a:z] if b[2] >= 4) or [0]
    # a downhill in the middle of a ride is not a car
    parts = cut()
    for n, (m, a, z) in enumerate(parts):
        v = speeds(a, z)
        if m == 'car' and way(a, z) < 10000 and v[-1] < 42 and v[len(v) // 2] < 28:
            near = [next((parts[x][0] for x in span if parts[x][0] != 'foot'), None) for span in (range(n - 1, -1, -1), range(n + 1, len(parts)))]
            if near == ['bike', 'bike']:
                for k in range(a, z): mode[k] = 'bike'
    parts, n = cut(), 0
    while n < len(parts):
        z = n
        while z < len(parts) and parts[z][0] in ('bike', 'foot'): z += 1
        chain = parts[n:z]; n = max(z, n + 1)
        bikes = [(a, e) for m, a, e in chain if m == 'bike']
        if not bikes or max(way(a, e) for a, e in bikes) < 1000: continue
        # the phone saw no bike at all: jumps of the GPS in a town
        said = [x for p in pts[B[bikes[0][0]][0]:B[bikes[-1][1] - 1][1] + 1] if (x := hint(p))] if hint else []
        if len(said) >= 4 and said.count('bike') * 10 < len(said):
            for a, e in bikes:
                for k in range(a, e): mode[k] = 'car' if said.count('car') > said.count('foot') else 'foot'
            continue
        # a short fast ride one way, before or after a walk: a car on a small road
        v = sorted(b[2] for a, e in bikes for b in B[a:e] if b[2] >= 4)
        if sum(way(a, e) for a, e in bikes) < 15000 and v[len(v) // 2] >= 19.5:
            for a, e in bikes:
                for k in range(a, e): mode[k] = 'car'
            continue
        new = {}
        for m, a, e in chain:
            if m != 'foot': continue
            fast = []
            for k in range(a, e):
                w = B[k][2]
                said = [x for x in (hint(p) for p in pts[B[k][0]:B[k][1] + 1]) if x] if hint else []
                fast.append(8.5 < w < 45 and said.count('foot') * 2 <= len(said))
            walk = a
            for k in range(a, e + 1):
                if k == e or fast[k - a]:
                    if walk < k and B[k - 1][5] - B[walk][5] < 10 or walk < k and way(walk, k) < 300:
                        for x in range(walk, k): new[x] = 'bike'
                    if k < e: new[k] = 'bike'
                    walk = k + 1
        if sum(way(a, e) for a, e in bikes) + sum(B[k][3] for k in new) < 4000: continue
        for k in new: mode[k] = 'bike'
        # rides of a minute or two inside a walk are GPS jumps
        for m, a, e in cut():
            if m == 'bike' and chain[0][1] <= a and e <= chain[-1][2] and way(a, e) < 600 and e - a < 5 and (a and mode[a - 1] == 'foot') and (e < len(B) and mode[e] == 'foot'):
                for k in range(a, e): mode[k] = 'foot'


def legs(segs, hint=None, vehicle='car', only=None, join=False):
    """hint(point) may give 'foot', 'bike' or 'car' as told by the phone; join=True repeats the border point, so that
    the drawn line has no gaps; `only` is one mode for everything on land."""
    pts = [p for s in segs for p in s if p[3]]
    if len(pts) < 2: return [(only, s) for s in segs]
    if any(b[3] < a[3] for a, b in zip(pts, pts[1:])): pts.sort(key=lambda p: p[3])
    B = bins(pts)
    wet = [on_water(pts[(b[0] + b[1]) // 2]) for b in B]
    # Water: at least four minutes, short breaks are filled.
    runs, i = [], 0
    while i < len(B):
        if not wet[i]: i += 1; continue
        j = i
        while True:
            n = next((k for k in range(j + 1, min(j + 6, len(B))) if wet[k] and B[k][5] - B[j][5] <= 15), None)
            if n is None: break
            j = n
        if B[j][5] - B[i][5] >= 4: runs.append((i, j))
        i = j + 1
    mode = [None] * len(B)
    for i, j in runs:
        way = sum(b[3] for b in B[i:j + 1]); net = max(metres(pts[B[i][0]], pts[k]) for k in range(B[i][0], B[j][1] + 1, max(1, (B[j][1] - B[i][0]) // 200)))
        for k in range(i, j + 1): mode[k] = 'water' if way > 2.4 * net and way > 2500 else 'slow' if way / max(1, sum(b[2] >= 2 for b in B[i:j + 1])) < 165 else 'ferry'
    # Skiing: from the first lift of a winter day to the end of the last descent.
    month = datetime.fromtimestamp(pts[0][3], timezone.utc).month
    if month in (11, 12, 1, 2, 3, 4, 5) and only is None:    # in May only on a glacier
        up = lifts(pts)
        if len(up) >= 2 and max(pts[b][2] for _, b in up) > (2400 if month == 5 else 950):
            a, z = up[0][0], up[-1][1]
            low = min((p[2] for p in pts[a:z + 1] if p[2] is not None), default=0)
            t0, end = pts[z][3], z
            for k in range(z, len(pts)):
                if pts[k][3] - t0 > 2400: break
                end = k
                if pts[k][2] is not None and pts[k][2] <= low + 15: break
            snow = [k for k, b in enumerate(B) if b[1] >= a and b[0] <= end]
            if sum(B[k][3] for k in snow) > 3000:
                for k in snow: mode[k] = 'ski'
    # Everything else: the cheapest sequence of walking, cycling and driving.
    free = [k for k in range(len(B)) if mode[k] is None]
    if only:
        for k in free: mode[k] = only
    elif free:
        cost = dict.fromkeys(MODES, 0.0); back = []
        still = 0
        for n, k in enumerate(free):
            b = B[k]; v = b[2]
            top = max(B[x][2] for x in range(max(0, k - 2), min(len(B), k + 3)))
            e = {m: 0.0 for m in MODES}
            if v >= 2:
                for m in MODES: e[m] = COST[m][speed_class(v)] * .5 + COST[m][speed_class(top)] * .5
            if hint:
                h = [x for x in (hint(p) for p in pts[b[0]:b[1] + 1]) if x]
                if h:
                    for m in MODES: e[m] -= 2.0 * h.count(m) / len(h)
            gap = b[4] > 10 or still >= 10 or (n and free[n - 1] != k - 1)
            still = still + max(1, b[4]) if v < 2 else 0
            pay = BREAK if gap else SWITCH
            best = min(cost, key=cost.get); new, frm = {}, {}
            for m in MODES:
                if cost[m] <= cost[best] + pay: new[m], frm[m] = cost[m] + e[m], m
                else: new[m], frm[m] = cost[best] + pay + e[m], best
            cost = new; back.append(frm)
        m = min(cost, key=cost.get)
        for n in range(len(free) - 1, -1, -1): mode[free[n]] = m; m = back[n][m]
        # A stop belongs to what came before it, not to what follows.
    if not only:
        tidy(B, mode, pts)
        if vehicle != 'moto': rides(B, mode, pts, hint)
    for k in range(len(B)):
        if mode[k] == 'car' or (vehicle == 'moto' and mode[k] == 'bike'): mode[k] = vehicle
        if mode[k] == 'slow': mode[k] = 'foot'        # along the shore, on a pier
        if mode[k] == 'ferry':       # a ferry is shown like the way the person came to it
            before = next((mode[x] for x in range(k - 1, -1, -1) if mode[x] and not mode[x].endswith('ferry')), None) or next((mode[x] for x in range(k + 1, len(B)) if mode[x] and mode[x] != 'ferry'), 'car')
            mode[k] = (vehicle if before == 'car' else before if before not in ('water', 'ski') else vehicle) + '-ferry'
    at = {}
    for k, b in enumerate(B): at[b[5]] = mode[k]
    out, now = [], next(iter(at.values()))
    for s in segs:
        cur = []
        for p in s:
            m = at[p[3] // 60] if p[3] else now
            if cur and m != now: out.append((now, cur + [p] if join else cur)); cur = []
            now = m; cur.append(p)
        if cur: out.append((now, cur))
    return out
