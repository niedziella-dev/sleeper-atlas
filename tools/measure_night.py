#!/usr/bin/env python3
"""Measure how many ONTD night trains appear in GTFS feeds with dates in timetable year 2027.
usage: measure_night.py ONTD_DIR OUT.json id=path.zip [id=path.zip ...]"""
import csv, io, json, math, re, sys, zipfile, datetime as dt
from collections import defaultdict

ontd, out, feeds = sys.argv[1], sys.argv[2], [a.split('=', 1) for a in sys.argv[3:]]
P0, P1 = dt.date(2026, 12, 13), dt.date(2027, 12, 11)
trips = json.load(open(f'{ontd}/trips.json'))
tstops = json.load(open(f'{ontd}/trip_stop.json'))
stops = json.load(open(f'{ontd}/stops.json'))
nums = lambda s: {int(x) for x in re.findall(r'(?<![A-Za-z0-9])\d{1,6}(?![0-9])', s or '')}

def hm(t):
    m = re.search(r'T(\d\d):(\d\d)', t or '')
    return int(m[1]) * 60 + int(m[2]) if m else None

O = {}
for tid, t in trips.items():
    if t.get('is_active') != 'Y':
        continue
    O[tid] = {'id': tid, 'name': t['trip_short_name'], 'agency': t['agency_id'], 'countries': t['countries'],
              'route': f"{t['trip_origin']} - {t['trip_headsign']}", 'service': t['service_id'],
              'nums': nums(t['trip_short_name']), 'stops': []}
for x in sorted(tstops.values(), key=lambda x: (x['trip_id'], float(x['stop_sequence'] or 0))):
    o = O.get(x['trip_id'])
    s = stops.get(x['stop_id'])
    if o and s and s.get('stop_lat'):
        o['stops'].append((float(s['stop_lat']), float(s['stop_lon']), hm(x['departure_time']) or hm(x['arrival_time']), x['stop_id']))
by_num = defaultdict(list)
for o in O.values():
    for n in o['nums']:
        by_num[n].append(o)

def km(a, b, c, d):
    p = math.pi / 180
    x = (d - b) * p * math.cos((a + c) * p / 2); y = (c - a) * p
    return 6371 * math.hypot(x, y)

def rows(z, name):
    cand = [n for n in z.namelist() if n.split('/')[-1] == name]
    if not cand:
        return
    with z.open(cand[0]) as f:
        r = csv.reader(io.TextIOWrapper(f, encoding='utf-8-sig', newline=''))
        head = [h.strip() for h in next(r)]
        for row in r:
            yield dict(zip(head, row))

def ymd(s):
    return dt.date(int(s[:4]), int(s[4:6]), int(s[6:8]))

def gtime(s):
    if not s: return None
    h, m, *_ = s.split(':'); return int(h) * 60 + int(m)

result = {'period': [str(P0), str(P1)], 'feeds': {}, 'trains': {k: {kk: (sorted(v) if kk == 'nums' else v) for kk, v in o.items() if kk != 'stops'} | {'nstops': len(o['stops'])} for k, o in O.items()}}
for fid, path in feeds:
    try:
        z = zipfile.ZipFile(path)
    except Exception as e:
        result['feeds'][fid] = {'error': str(e)}; continue
    routes = {r['route_id']: r for r in rows(z, 'routes.txt')}
    agencies = {r.get('agency_id', ''): r.get('agency_name', '') for r in rows(z, 'agency.txt')}
    cand = {}  # gtfs trip_id -> (trip row, set of ontd ids)
    for t in rows(z, 'trips.txt'):
        ns = nums(t.get('trip_short_name')) | (nums(t.get('trip_headsign')) if re.fullmatch(r'\D{0,8}\d{2,6}', t.get('trip_headsign') or '') else set())
        if not ns:
            rs = routes.get(t.get('route_id'), {}).get('route_short_name') or ''
            ns = nums(rs) if re.fullmatch(r'\D{0,8}\d{1,6}\D{0,3}', rs) else set()
        if not ns:
            ns = nums(re.sub(r'\d{6,}|20\d\d-\d\d-\d\d', '', t.get('trip_id', '')))
        hit = {o['id'] for n in ns for o in by_num.get(n, [])}
        if hit:
            cand[t['trip_id']] = (t, hit)
    st = defaultdict(list)
    for r in rows(z, 'stop_times.txt'):
        if r['trip_id'] in cand:
            st[r['trip_id']].append((int(r['stop_sequence']), r['stop_id'], gtime(r.get('departure_time')) or gtime(r.get('arrival_time'))))
    need = {s for v in st.values() for _, s, _ in v}
    gst = {}
    for s in rows(z, 'stops.txt'):
        if s['stop_id'] in need and s.get('stop_lat'):
            gst[s['stop_id']] = (float(s['stop_lat']), float(s['stop_lon']), s.get('stop_name'))
    svc_ids = {c[0]['service_id'] for c in cand.values()}
    days = defaultdict(set)
    for c in rows(z, 'calendar.txt'):
        if c['service_id'] not in svc_ids: continue
        d, e = ymd(c['start_date']), ymd(c['end_date'])
        wd = [c[k] == '1' for k in ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']]
        while d <= e:
            if wd[d.weekday()]: days[c['service_id']].add(d)
            d += dt.timedelta(1)
    for c in rows(z, 'calendar_dates.txt'):
        if c['service_id'] not in svc_ids: continue
        d = ymd(c['date'])
        (days[c['service_id']].add if c['exception_type'] == '1' else days[c['service_id']].discard)(d)
    fres = {'agencies': sorted(set(agencies.values()))[:50], 'matches': {}}
    if not cand or fid.startswith(('se-', 'ua-', 'tr-', 'eu-', 'at-')):
        NIGHTRX = re.compile(r'\bSJ\b|SJ AB|Snälltåget|Vy Tåg|Tågab|night|sleeper', re.I)
        smp, n = [], 0
        rr = {k: v for k, v in routes.items()}
        for t in rows(z, 'trips.txt'):
            n += 1
            r = rr.get(t.get('route_id'), {})
            txt = ' '.join([t.get('trip_short_name', ''), t.get('trip_headsign', ''), r.get('route_short_name', ''), r.get('route_long_name', ''), agencies.get(r.get('agency_id', ''), '')])
            if (n <= 3 or NIGHTRX.search(txt)) and len(smp) < 40:
                smp.append({k: t.get(k) for k in ('trip_id', 'trip_short_name', 'trip_headsign', 'route_id', 'service_id')} | {'route': r.get('route_short_name'), 'route_long': r.get('route_long_name'), 'type': r.get('route_type'), 'agency': agencies.get(r.get('agency_id', ''), '')})
        fres['debug'] = {'trips': n, 'sample': smp}
    for gid, (t, hit) in cand.items():
        seq = sorted(st.get(gid, []))
        pts = [(gst[s], tm) for _, s, tm in seq if s in gst]
        for oid in hit:
            o = O[oid]
            matched, diffs = 0, []
            for (la, lo, tm, _) in o['stops']:
                best = min(((km(la, lo, g[0], g[1]), gt) for g, gt in pts), default=(99, None))
                if best[0] < 3:
                    matched += 1
                    if tm is not None and best[1] is not None:
                        d = (best[1] - tm) % 1440; diffs.append(d if d <= 720 else d - 1440)
            numonly = len(o['stops']) < 2 and fid[:2].upper() in o['countries'].upper()
            if matched < 2 and not numonly: continue
            ds = days.get(t['service_id'], set())
            inp = sorted(d for d in ds if P0 <= d <= P1)
            r = routes.get(t.get('route_id'), {})
            m = fres['matches'].setdefault(oid, {'numberOnly': numonly, 'trips': 0, 'days2027': set(), 'matched': 0, 'diffs': [], 'sample': None, 'lastAny': None})
            m['trips'] += 1; m['days2027'] |= set(inp); m['matched'] = max(m['matched'], matched); m['diffs'] += diffs
            last = max(ds) if ds else None
            if last and (m['lastAny'] is None or last > m['lastAny']): m['lastAny'] = last
            m['sample'] = m['sample'] or {'trip_id': gid, 'short': t.get('trip_short_name'), 'headsign': t.get('trip_headsign'), 'route': r.get('route_short_name') or r.get('route_long_name'), 'agency': agencies.get(r.get('agency_id', ''), ''), 'first': gst[seq[0][1]][2] if seq and seq[0][1] in gst else None, 'last': gst[seq[-1][1]][2] if seq and seq[-1][1] in gst else None}
    for oid, m in fres['matches'].items():
        d = sorted(m.pop('days2027'))
        m['n2027'] = len(d); m['first2027'] = str(d[0]) if d else None; m['last2027'] = str(d[-1]) if d else None
        m['lastAny'] = str(m['lastAny']) if m['lastAny'] else None
        df = sorted(abs(x) for x in m.pop('diffs')); m['maxDiffMin'] = df[-1] if df else None; m['medDiffMin'] = df[len(df) // 2] if df else None
        m['ontdStops'] = len(O[oid]['stops'])
    fres['n'] = len(fres['matches']); fres['n2027'] = sum(1 for m in fres['matches'].values() if m['n2027'])
    result['feeds'][fid] = fres
    print(fid, 'matched', fres['n'], 'with 2027 days', fres['n2027'], file=sys.stderr)
json.dump(result, open(out, 'w'), ensure_ascii=False, indent=1, default=str)
