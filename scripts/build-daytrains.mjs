#!/usr/bin/env node
// Imports official day-train timetables (GTFS) for the countries listed in scripts/feeds.json, measures
// how far ahead each one reaches, and builds day-train legs between night-train cities.
// Run after scripts/build-data.mjs (it needs .cache/ontd-stations.json and public/data/meta.json).
//
//   node scripts/build-daytrains.mjs                    # all feeds
//   node scripts/build-daytrains.mjs --only fi-digitraffic,no-sj
//   node scripts/build-daytrains.mjs --zip no-sj=./rb_sjn.zip   # use a local file for a feed
//   node scripts/build-daytrains.mjs --zip ch-sbb-2027=./ch.zip      # feeds in yearly files: <id>-<year>
//
// Downloads go to .cache/feeds/<id>.zip and are re-used when the server says the file has not changed
// (ETag / Last-Modified); CI keeps .cache/feeds between runs. Needs the `unzip` command.
//
// Output (public/data/):
//   feeds.json      per feed: source, licence, when fetched, operators, trains per day, first/last day with
//                   trains, and `fullUntil` = the last day with a full timetable (trains on that day >= half
//                   the normal number). After fullUntil the site treats day-train times as a guess.
//   daytrains.json  { start, days, patterns: [dayString], legs: [DayLeg] } in the same shape as
//                   src/data/daylegs.json; each time is [dep, arr, train, { p: patternIndex }].
//                   Pattern characters, one per day from start:  1 runs (published),  0 does not run,
//                   E expected (after fullUntil: same weekday as in the last two published weeks; a guess).

import { mkdir, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
    return acc;
  }, [])
);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = path.resolve(args.out ?? path.join(ROOT, 'public/data'));
const CACHE = path.resolve(args.cache ?? path.join(ROOT, '.cache'));
const FEED_DIR = path.join(CACHE, 'feeds');
const ONLY = args.only ? new Set(String(args.only).split(',')) : null;
const LOCAL_ZIPS = Object.fromEntries(String(args.zip ?? '').split(',').filter(Boolean).map((x) => x.split('=')));

const MATCH_M = 700; // a feed stop belongs to a night-train city when it is this close to one of the city's night-train stations
const MAX_LEG_MIN = 10 * 60; // longer rides are not day-train legs
const EARLIEST_DEP_MIN = 4 * 60 + 30;
const FULL_SHARE = 0.5; // a day has a full timetable when it has at least half the normal number of trains
// Bus terminals near a station (rail replacement buses are sometimes coded as rail routes)
const BUS_STOP = /skysstasjon|busstasjon|bussterminal|busstation|bus station|bus stop|autobusov|autobusni|gare routi|\bZOB\b|\bbus\b/i;
// Night trains are in the Open Night Train Database already; leave them out of the day trains
const NIGHT = /nightjet|night|nacht|nuit|notte|noční|nocny|sleeper|euronight|\bEN\s?\d|\bNJ\s?\d|intercités de nuit/i;
const RAIL_TYPES = new Set([2, 100, 101, 102, 103, 104, 105, 106, 107, 108, 110, 111, 112, 113, 114, 115, 116, 117]);
const NEEDED = ['agency.txt', 'routes.txt', 'trips.txt', 'stops.txt', 'stop_times.txt', 'calendar.txt', 'calendar_dates.txt', 'feed_info.txt'];

const config = JSON.parse(await readFile(path.join(ROOT, 'scripts/feeds.json'), 'utf8'));
const meta = JSON.parse(await readFile(path.join(OUT, 'meta.json'), 'utf8'));
const START = meta.start;
const DAYS = meta.days;
const stations = JSON.parse(await readFile(path.join(CACHE, 'ontd-stations.json'), 'utf8'));
// Day-train stations that are not night-train stations but belong to a city the site plans with: the start cities
// without a night train (src/data/daycities.json: Aarhus, Aalborg) and main stations missing from the night-train
// data (scripts/feeds.json "stations": København H). name null = use the feed's own stop name.
for (const c of JSON.parse(await readFile(path.join(ROOT, 'src/data/daycities.json'), 'utf8')).cities) stations.push({ city: c.id, name: null, lat: c.lat, lon: c.lon });
// main: true = the station a trip's times are taken from when it calls at several stations of the city (København H,
// Hamburg Hbf, Berlin Hbf), so the railjet is shown from Hamburg Hbf 12:28 and not Altona 12:58.
for (const s of config.stations ?? []) stations.push({ city: s.city, name: s.name ?? null, lat: s.lat, lon: s.lon, main: !!s.main });
// Only legs that start or end in a hub (src/data/hubs.json) are kept: that covers day journeys between the
// cities people plan with and the day train from a hub to a smaller town; keeping all legs between all
// night-train towns triples the file (6.6 MB). --all keeps every leg.
const HUBS = args.all ? null : new Set(JSON.parse(await readFile(path.join(ROOT, 'src/data/hubs.json'), 'utf8')).hubs);

// ---------- dates ----------
const DAY_MS = 86400000;
const startMs = Date.parse(START + 'T00:00:00Z');
const isoAt = (i) => new Date(startMs + i * DAY_MS).toISOString().slice(0, 10);
const ymdToIdx = (ymd) => Math.round((Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)) - startMs) / DAY_MS);
const ymdIso = (ymd) => (ymd ? `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}` : null);
const weekdayOf = (i) => new Date(startMs + i * DAY_MS).getUTCDay(); // 0 = Sunday
const GTFS_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

// ---------- CSV ----------
function splitCsv(line) {
  if (!line.includes('"')) return line.split(',');
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else q = false;
      } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
// Calls fn(row) for each row as an object of the wanted columns; returns false when the file is missing.
async function eachRow(file, wanted, fn) {
  try { await stat(file); } catch { return false; }
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let idx = null;
  for await (const raw of rl) {
    const line = raw.trimEnd();
    if (!line) continue;
    const cells = splitCsv(line);
    if (!idx) {
      const head = cells.map((h) => h.replace(/^﻿/, '').trim());
      idx = wanted.map((w) => head.indexOf(w));
      continue;
    }
    const row = {};
    for (let k = 0; k < wanted.length; k++) row[wanted[k]] = idx[k] >= 0 ? (cells[idx[k]] ?? '').trim() : '';
    fn(row);
  }
  return true;
}
const toMin = (t) => {
  if (!t) return null;
  const [h, m] = t.split(':');
  return +h * 60 + +m;
};
const hhmm = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// ---------- station matching ----------
const R = 6371000, rad = Math.PI / 180;
const dist = (a, b, c, d) => {
  const x = (d - b) * rad * Math.cos(((a + c) / 2) * rad), y = (c - a) * rad;
  return Math.sqrt(x * x + y * y) * R;
};
const grid = new Map(); // 0.01° cells
const cell = (lat, lon) => `${Math.floor(lat * 100)}:${Math.floor(lon * 100)}`;
for (const s of stations) {
  if (!Number.isFinite(s.lat) || !Number.isFinite(s.lon)) continue;
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      const k = `${Math.floor(s.lat * 100) + dy}:${Math.floor(s.lon * 100) + dx}`;
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(s);
    }
}
function cityAt(lat, lon) {
  let best = null, bd = MATCH_M;
  for (const s of grid.get(cell(lat, lon)) ?? []) {
    const d = dist(lat, lon, s.lat, s.lon);
    if (d <= bd) { bd = d; best = s; }
  }
  return best ? { city: best.city, name: best.name, d: bd, main: best.main && bd <= SAME_STATION_M } : null;
}
// Within this distance a feed stop is the same station as the night-train station: use the ONTD name, so the
// site does not report a station change between "Amsterdam-Centraal" (Eurostar) and "Amsterdam Centraal" (ONTD)
const SAME_STATION_M = 350;

// ---------- download ----------
// Some portals publish a new file URL with every update; these look the current one up.
const RESOLVERS = {
  // data.slovensko.sk: same lookup as Transitous (src/region_helpers.py, zsk_latest_resource)
  async 'data-slovensko'(url) {
    const id = url.split('#')[1];
    const res = await fetch('https://data.slovensko.sk/datasets/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: 'sk', page: 1, pageSize: 1, filters: { id: [id] }, requiredFacets: [] }),
    });
    if (!res.ok) throw new Error(`data.slovensko.sk search: HTTP ${res.status}`);
    const j = await res.json();
    const u = j.items?.[0]?.distributions?.[0]?.downloadUrl;
    if (!u) throw new Error('data.slovensko.sk: no download URL');
    return u;
  },
};

// Feeds behind a user login (Mobilitätsverbünde Österreich): an OpenID Connect password grant with the user name
// and password from environment variables (GitHub secrets). The token is fetched once per run and only sent as a header.
const TOKENS = new Map();
async function oidcToken(o) {
  const key = `${o.token}|${o.clientId}`;
  if (TOKENS.has(key)) return TOKENS.get(key);
  const user = process.env[o.userEnv], pass = process.env[o.passEnv];
  if (!user || !pass) throw new Error(`no login: environment variables ${o.userEnv} / ${o.passEnv} are not set`);
  const body = new URLSearchParams({ grant_type: 'password', client_id: o.clientId, username: user, password: pass, scope: o.scope ?? 'openid' });
  const res = await fetch(o.token, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) {
    let why = '';
    try { const j = await res.json(); why = [j.error, j.error_description].filter(Boolean).join(': '); } catch {}
    throw new Error(`login failed: HTTP ${res.status}${why ? ` (${why})` : ''}`);
  }
  const tok = (await res.json()).access_token;
  if (!tok) throw new Error('login failed: no access_token in the answer');
  TOKENS.set(key, tok);
  return tok;
}

async function download(feed) {
  await mkdir(FEED_DIR, { recursive: true });
  const zip = path.join(FEED_DIR, `${feed.id}.zip`);
  const metaFile = path.join(FEED_DIR, `${feed.id}.json`);
  let prev = {};
  try { prev = JSON.parse(await readFile(metaFile, 'utf8')); } catch {}
  let haveZip = false;
  try { haveZip = (await stat(zip)).size > 0; } catch {}
  const errors = [];
  // Feeds behind a key (Trafiklab): the key comes from an environment variable (a GitHub secret) and is put in
  // where a url says {secret}. Urls are stored and reported with {secret}, so the key never reaches the site.
  let secret = null;
  if (feed.secret) {
    secret = process.env[feed.secret] || null;
    if (!secret) {
      if (haveZip) return { zip, url: prev.url, lastModified: prev.lastModified ?? null, fetched: prev.fetched, stale: true, errors: [`no key: environment variable ${feed.secret} is not set`] };
      throw new Error(`no key: environment variable ${feed.secret} is not set`);
    }
  }
  // Feeds with a small download quota (Trafiklab: 50 calls a month) are fetched at most every minHours hours;
  // in between the cached file is used without asking the server (a conditional request counts as a call too)
  if (feed.minHours && haveZip && prev.fetched && Date.now() - Date.parse(prev.fetched) < feed.minHours * 3600000)
    return { zip, url: prev.url, lastModified: prev.lastModified ?? null, fetched: prev.fetched, notModified: true };
  let bearer = null;
  if (feed.oidc) {
    try { bearer = await oidcToken(feed.oidc); } catch (e) {
      if (haveZip) return { zip, url: prev.url, lastModified: prev.lastModified ?? null, fetched: prev.fetched, stale: true, errors: [e.message] };
      throw e;
    }
  }
  for (const url0 of feed.urls) {
    let url = url0;
    try {
      if (feed.resolve) url = await RESOLVERS[feed.resolve](url0);
      const realUrl = secret ? url.replaceAll('{secret}', encodeURIComponent(secret)) : url;
      const headers = { 'user-agent': 'sleeper-atlas-build (+https://github.com/niedziella-dev/sleeper-atlas)', ...(feed.headers ?? {}) };
      if (bearer) headers.authorization = `Bearer ${bearer}`;
      if (haveZip && prev.url === url) {
        if (prev.etag) headers['if-none-match'] = prev.etag;
        if (prev.lastModified) headers['if-modified-since'] = prev.lastModified;
      }
      const res = await fetch(realUrl, { headers, redirect: 'follow', signal: AbortSignal.timeout(15 * 60 * 1000) });
      if (res.status === 304) return { zip, url, lastModified: prev.lastModified ?? null, fetched: prev.fetched, notModified: true };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const tmp = zip + '.part';
      await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
      const head = Buffer.alloc(2);
      const fh = await import('node:fs/promises').then((m) => m.open(tmp));
      await fh.read(head, 0, 2, 0);
      await fh.close();
      if (head.toString('latin1') !== 'PK') throw new Error(`not a zip file (${res.headers.get('content-type')})`);
      await import('node:fs/promises').then((m) => m.rename(tmp, zip));
      const info = { url, etag: res.headers.get('etag'), lastModified: res.headers.get('last-modified'), fetched: new Date().toISOString() };
      await writeFile(metaFile, JSON.stringify(info));
      return { zip, ...info };
    } catch (e) {
      let msg = secret ? e.message.replaceAll(secret, '***') : e.message;
      if (bearer) msg = msg.replaceAll(bearer, '***');
      errors.push(`${url}: ${msg}`);
    }
  }
  if (haveZip) return { zip, url: prev.url, lastModified: prev.lastModified ?? null, fetched: prev.fetched, stale: true, errors };
  throw new Error(errors.join(' | '));
}

function extract(zip, dir) {
  const names = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8', maxBuffer: 64 << 20 }).split('\n').filter(Boolean);
  const pick = names.filter((n) => NEEDED.includes(path.basename(n)));
  if (!pick.length) throw new Error('no GTFS files in the zip');
  execFileSync('unzip', ['-o', '-qq', '-j', zip, ...pick, '-d', dir]);
}

// ---------- one feed ----------
// prefix keeps ids apart when one feed comes in several files (one per timetable year), whose ids can repeat
async function readFeed(feed, dir, P = '') {
  const inc = feed.agencies?.include ? new RegExp(feed.agencies.include, 'i') : null;
  const exc = feed.agencies?.exclude ? new RegExp(feed.agencies.exclude, 'i') : null;

  const agencies = new Map(); // id -> { name, url, trips }
  let firstAgency = null;
  await eachRow(path.join(dir, 'agency.txt'), ['agency_id', 'agency_name', 'agency_url'], (r) => {
    // agencyNames: names for agencies whose agency_name is only a number (some Trafiklab operators)
    agencies.set(P + r.agency_id, { name: feed.agencyNames?.[r.agency_name] ?? r.agency_name, url: r.agency_url, trips: 0 });
    firstAgency ??= P + r.agency_id;
  });
  let feedInfo = null;
  await eachRow(path.join(dir, 'feed_info.txt'), ['feed_publisher_name', 'feed_start_date', 'feed_end_date', 'feed_version'], (r) => (feedInfo = r));

  const routes = new Map(); // id -> { agency, short, long }
  const routeTypes = {};
  await eachRow(path.join(dir, 'routes.txt'), ['route_id', 'agency_id', 'route_type', 'route_short_name', 'route_long_name'], (r) => {
    const type = +r.route_type;
    routeTypes[type] = (routeTypes[type] ?? 0) + 1;
    if (!RAIL_TYPES.has(type)) return;
    const agency = r.agency_id ? P + r.agency_id : firstAgency;
    const name = agencies.get(agency)?.name ?? '';
    if ((inc && !inc.test(name)) || (exc && exc.test(name))) return;
    if (NIGHT.test(r.route_short_name) || NIGHT.test(r.route_long_name)) return;
    routes.set(P + r.route_id, { agency, short: r.route_short_name, long: r.route_long_name });
    // a few route names per agency whose name is only a number, so the feed check shows which operator it is
    const ag = agencies.get(agency);
    if (ag && /^\d+$/.test(ag.name) && (ag.sample ??= []).length < 4) ag.sample.push([r.route_short_name, r.route_long_name].filter(Boolean).join(' '));
  });

  const trips = new Map(); // id -> { route, service, name }
  // skipTrips: { agency name: trip-number regex } to leave out, for night trains whose names say nothing
  // (Snälltåget 300/301/304/305 in Rejseplan's feed)
  const skip = new Map(Object.entries(feed.skipTrips ?? {}).map(([k, v]) => [k, new RegExp(v)]));
  await eachRow(path.join(dir, 'trips.txt'), ['trip_id', 'route_id', 'service_id', 'trip_short_name', 'trip_headsign'], (r) => {
    const route = routes.get(P + r.route_id);
    if (!route || NIGHT.test(r.trip_short_name) || skip.get(agencies.get(route.agency)?.name)?.test(r.trip_short_name)) return;
    const num = feed.train?.number === 'headsign' ? r.trip_headsign : r.trip_short_name;
    trips.set(P + r.trip_id, { route, service: P + r.service_id, num });
  });

  // services -> day indices (inside the window) + the last date at all
  const services = new Map(); // id -> Set(dayIdx)
  let lastYmd = '', firstYmd = '99999999';
  const used = new Set([...trips.values()].map((t) => t.service));
  await eachRow(path.join(dir, 'calendar.txt'), ['service_id', 'start_date', 'end_date', ...GTFS_DAYS], (r) => {
    const sid = P + r.service_id;
    if (!used.has(sid)) return;
    const set = services.get(sid) ?? new Set();
    services.set(sid, set);
    const a = Math.max(0, ymdToIdx(r.start_date)), b = Math.min(DAYS - 1, ymdToIdx(r.end_date));
    let any = false;
    for (let i = a; i <= b; i++) if (r[GTFS_DAYS[weekdayOf(i)]] === '1') { set.add(i); any = true; }
    if (GTFS_DAYS.some((d) => r[d] === '1')) {
      if (r.end_date > lastYmd) lastYmd = r.end_date;
      if (r.start_date < firstYmd) firstYmd = r.start_date;
    }
    void any;
  });
  await eachRow(path.join(dir, 'calendar_dates.txt'), ['service_id', 'date', 'exception_type'], (r) => {
    const sid = P + r.service_id;
    if (!used.has(sid)) return;
    const set = services.get(sid) ?? new Set();
    services.set(sid, set);
    const i = ymdToIdx(r.date);
    if (r.exception_type === '1') {
      if (r.date > lastYmd) lastYmd = r.date;
      if (r.date < firstYmd) firstYmd = r.date;
      if (i >= 0 && i < DAYS) set.add(i);
    } else if (r.exception_type === '2' && i >= 0 && i < DAYS) set.delete(i);
  });

  // trains per day + operators
  const perDay = new Array(DAYS).fill(0);
  for (const t of trips.values()) {
    const days = services.get(t.service);
    if (!days?.size) continue;
    const ag = agencies.get(t.route.agency);
    if (ag) ag.trips++;
    for (const i of days) perDay[i]++;
  }

  // stops -> night-train city
  const stopCity = new Map(); // stop_id -> { city, name }
  const parents = new Map();
  const pending = [];
  const busType = (v) => v !== '' && +v >= 200 && +v < 1000 && !(+v >= 400 && +v < 500); // vehicle_type (Entur extension): coach/bus/ferry etc.
  await eachRow(path.join(dir, 'stops.txt'), ['stop_id', 'stop_name', 'stop_lat', 'stop_lon', 'parent_station', 'location_type', 'vehicle_type'], (r) => {
    if (r.location_type === '1') parents.set(P + r.stop_id, { name: r.stop_name, bus: busType(r.vehicle_type) });
    pending.push(r);
  });
  for (const r of pending) {
    const lat = +r.stop_lat, lon = +r.stop_lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || (!lat && !lon)) continue;
    const parent = parents.get(P + r.parent_station);
    if (busType(r.vehicle_type) || parent?.bus || BUS_STOP.test(r.stop_name) || BUS_STOP.test(parent?.name ?? '')) continue;
    const m = cityAt(lat, lon);
    if (m) stopCity.set(P + r.stop_id, { city: m.city, name: m.d <= SAME_STATION_M && m.name ? m.name : parent?.name || r.stop_name, main: !!m.main });
  }
  pending.length = 0;

  // stop_times: keep only rail trips, only stops in night-train cities
  const tripStops = new Map(); // trip -> [[seq, city, station, arr, dep]]
  const late = new Set(); // trips with a time after midnight (night trains, late trains): left out
  const productRe = feed.train?.productFromStopId ? new RegExp(feed.train.productFromStopId) : null;
  const product = new Map(); // trip -> product name taken from the stop id (SNCF: "StopPoint:OCETGV INOUI-87686006")
  await eachRow(path.join(dir, 'stop_times.txt'), ['trip_id', 'arrival_time', 'departure_time', 'stop_id', 'stop_sequence'], (r) => {
    const tid = P + r.trip_id;
    if (!trips.has(tid)) return;
    const arr = toMin(r.arrival_time || r.departure_time), dep = toMin(r.departure_time || r.arrival_time);
    if (Math.max(arr ?? 0, dep ?? 0) >= 24 * 60) {
      // cutAfterMidnight: keep the trip and drop only its stops after midnight. For feeds without night trains
      // (or with skipTrips), where a late-running day train should still count on its day (Rejseplan: the 18:50
      // from Hamburg reaches Copenhagen after midnight on some dates)
      if (feed.cutAfterMidnight) return;
      late.add(tid);
    }
    if (productRe && !product.has(tid)) {
      const m = productRe.exec(r.stop_id);
      if (m) product.set(tid, m[1].trim());
    }
    const sc = stopCity.get(P + r.stop_id);
    if (!sc || arr === null || dep === null) return;
    if (!tripStops.has(tid)) tripStops.set(tid, []);
    tripStops.get(tid).push([+r.stop_sequence, sc.city, sc.name, arr, dep, sc.main]);
  });

  return { agencies, feedInfo, routeTypes, trips, services, perDay, lastYmd, firstYmd: firstYmd === '99999999' ? '' : firstYmd, stopCity, tripStops, late, product };
}

// Feeds published as one file per timetable year (Switzerland) write {year} in their urls: the build
// reads this year's and next year's file and merges them, so the timetable runs on across the December change
// and rolls over by itself. Other feeds are one part.
function partsOf(feed) {
  if (!feed.urls.some((u) => u.includes('{year}'))) return [{ id: feed.id, urls: feed.urls, year: null }];
  const y = +START.slice(0, 4);
  return [y, y + 1].map((yr) => ({ id: `${feed.id}-${yr}`, urls: feed.urls.map((u) => u.replaceAll('{year}', String(yr))), year: String(yr) }));
}
function mergeFeeds(fs) {
  if (fs.length === 1) return fs[0];
  const m = { agencies: new Map(), feedInfo: null, routeTypes: {}, trips: new Map(), services: new Map(), perDay: new Array(DAYS).fill(0), lastYmd: '', firstYmd: '', stopCity: new Map(), tripStops: new Map(), late: new Set(), product: new Map() };
  for (const f of fs) {
    for (const k of ['agencies', 'trips', 'services', 'stopCity', 'tripStops', 'product']) for (const [a, b] of f[k]) m[k].set(a, b);
    for (const x of f.late) m.late.add(x);
    for (const [t, n] of Object.entries(f.routeTypes)) m.routeTypes[t] = (m.routeTypes[t] ?? 0) + n;
    f.perDay.forEach((n, i) => (m.perDay[i] += n));
    if (f.lastYmd > m.lastYmd) m.lastYmd = f.lastYmd;
    if (f.firstYmd && (!m.firstYmd || f.firstYmd < m.firstYmd)) m.firstYmd = f.firstYmd;
    if (f.feedInfo) {
      const a = m.feedInfo, b = f.feedInfo;
      m.feedInfo = !a ? { ...b } : {
        ...a,
        feed_start_date: [a.feed_start_date, b.feed_start_date].filter(Boolean).sort()[0] ?? '',
        feed_end_date: [a.feed_end_date, b.feed_end_date].filter(Boolean).sort().pop() ?? '',
      };
    }
  }
  return m;
}

// The normal number of trains per day: the median over the first five weeks of the window with trains.
function measure(perDay) {
  const sample = perDay.slice(0, 35).filter((n) => n > 0).sort((a, b) => a - b);
  const normal = sample.length ? sample[Math.floor(sample.length / 2)] : 0;
  let fullUntil = -1, lastDay = -1;
  for (let i = 0; i < DAYS; i++) {
    if (perDay[i] > 0) lastDay = i;
    if (normal && perDay[i] >= normal * FULL_SHARE) fullUntil = i;
  }
  const weekly = [];
  for (let w = 0; w * 7 < DAYS; w++) weekly.push(Math.round(perDay.slice(w * 7, w * 7 + 7).reduce((a, b) => a + b, 0) / 7));
  return { normal, fullUntil, lastDay, weekly };
}

// Day string for a service: published days, then the same weekday as in the last two full weeks (E)
function pattern(days, fullUntil) {
  const out = new Array(DAYS);
  for (let i = 0; i < DAYS; i++) {
    if (i <= fullUntil) out[i] = days.has(i) ? '1' : '0';
    else if (days.has(i)) out[i] = '1';
    else {
      let e = false;
      for (let k = fullUntil - 13; k <= fullUntil; k++) if (k >= 0 && weekdayOf(k) === weekdayOf(i) && days.has(k)) e = true;
      out[i] = e ? 'E' : '0';
    }
  }
  return out.join('');
}
const RANK = { 0: 0, E: 1, 1: 2 };
const mergePattern = (a, b) => {
  let s = '';
  for (let i = 0; i < a.length; i++) s += RANK[a[i]] >= RANK[b[i]] ? a[i] : b[i];
  return s;
};

// ---------- main ----------
const patterns = [], patternIdx = new Map();
const patternId = (s) => {
  if (!patternIdx.has(s)) { patternIdx.set(s, patterns.length); patterns.push(s); }
  return patternIdx.get(s);
};
const legs = new Map(); // key from|to|fromStation|toStation -> leg
// dep|arr already taken per city pair by an earlier feed: the same cross-border train is often in two or
// three national feeds (Paris–Brussels in SNCF, NS and SNCB); the first feed in scripts/feeds.json wins
const pairTimes = new Map(); // from|to -> Map(dep|arr -> feed id)
const feedsOut = [];
const built = new Date().toISOString();

for (const feed of config.feeds) {
  if (ONLY && !ONLY.has(feed.id)) continue;
  const out = { id: feed.id, country: feed.country, name: feed.name, kind: feed.kind, page: feed.page, licence: feed.licence, attribution: feed.attribution, ok: false };
  feedsOut.push(out);
  const dir = path.join(CACHE, 'gtfs', feed.id);
  const t0 = Date.now();
  try {
    await rm(dir, { recursive: true, force: true });
    const parts = partsOf(feed);
    const read = [];
    const partErrors = [];
    for (const part of parts) {
      try {
        const dl = LOCAL_ZIPS[part.id] ? { zip: path.resolve(LOCAL_ZIPS[part.id]), url: 'local', fetched: built } : await download({ ...feed, id: part.id, urls: part.urls });
        const partDir = path.join(dir, part.year ?? 'all');
        await mkdir(partDir, { recursive: true });
        extract(dl.zip, partDir);
        read.push({ part, dl, f: await readFeed(feed, partDir, part.year ? `${part.year}:` : '') });
      } catch (e) {
        partErrors.push(`${part.year ?? feed.id}: ${e.message}`);
      }
    }
    // a feed in yearly files works when at least one year could be read (next year's file appears in the autumn)
    if (!read.length) throw new Error(partErrors.join(' | '));
    const dl = read[0].dl;
    Object.assign(out, {
      url: dl.url, fetched: dl.fetched ?? null, lastModified: dl.lastModified ?? null,
      stale: read.some((r) => r.dl.stale), errors: [...read.flatMap((r) => r.dl.errors ?? []), ...(parts.length > 1 ? [] : partErrors)],
    });
    if (parts.length > 1) out.years = parts.map((p) => {
      const r = read.find((x) => x.part === p);
      return r ? { year: p.year, url: r.dl.url, fetched: r.dl.fetched ?? null, stale: !!r.dl.stale } : { year: p.year, error: partErrors.find((e) => e.startsWith(p.year)) };
    });
    const f = mergeFeeds(read.map((r) => r.f));
    const m = measure(f.perDay);
    Object.assign(out, {
      ok: m.fullUntil >= 0,
      feedStart: ymdIso(f.feedInfo?.feed_start_date) ?? null,
      feedEnd: ymdIso(f.feedInfo?.feed_end_date) ?? null,
      firstDate: ymdIso(f.firstYmd),
      lastDate: ymdIso(f.lastYmd), // last day with any rail service at all (can be beyond the window)
      lastDayInWindow: m.lastDay >= 0 ? isoAt(m.lastDay) : null,
      // full to the end of the window: report the feed's last day instead (it reaches further)
      fullUntil: m.fullUntil < 0 ? null : m.fullUntil === DAYS - 1 && ymdIso(f.lastYmd) > isoAt(DAYS - 1) ? ymdIso(f.lastYmd) : isoAt(m.fullUntil),
      fullDays: m.fullUntil + 1, // days ahead from the build date with a full timetable
      trainsPerDay: m.normal,
      weekly: m.weekly,
      railTrips: f.trips.size,
      routeTypes: f.routeTypes,
      operators: [...[...f.agencies.values()].reduce((m, a) => (a.trips ? m.set(a.name, { url: a.url, sample: a.sample, trips: (m.get(a.name)?.trips ?? 0) + a.trips }) : m), new Map())]
        .sort((a, b) => b[1].trips - a[1].trips).map(([name, { url, sample, trips }]) => ({ name, url, trips, ...(sample ? { sample } : {}) })),
      matchedStops: f.stopCity.size,
    });
    if (!out.ok) throw new Error('no rail trains in the date window');

    // legs between night-train cities
    // legsTouch: keep only legs with an end in these cities (Rejseplan's feed has the whole railjet to Prague under
    // DSB; Hamburg–Berlin is left to the German feed). works: planned works copied onto the legs whose from|to matches
    const touch = feed.legsTouch ? new RegExp(feed.legsTouch) : null;
    const works = (feed.works ?? []).map(({ pairs, ...w }) => ({ re: new RegExp(pairs), w }));
    let nLegs = 0;
    const cities = new Set();
    for (const [tripId, stops] of f.tripStops) {
      if (f.late.has(tripId)) continue;
      const t = f.trips.get(tripId);
      const days = f.services.get(t.service);
      if (!days?.size) continue;
      stops.sort((a, b) => a[0] - b[0]);
      // one stop per city: the main station when the trip calls there, else first arrival and last departure,
      // each with the station it belongs to
      const seq = [];
      for (const s of stops) {
        const prev = seq[seq.length - 1];
        if (prev && prev.city === s[1]) {
          if (prev.main) continue;
          if (s[5]) Object.assign(prev, { arrStation: s[2], arr: s[3], depStation: s[2], dep: s[4], main: true });
          else Object.assign(prev, { depStation: s[2], dep: s[4] });
        } else seq.push({ city: s[1], arrStation: s[2], arr: s[3], depStation: s[2], dep: s[4], main: s[5] });
      }
      if (seq.length < 2) continue;
      const ag = f.agencies.get(t.route.agency);
      const prod = f.product.get(tripId);
      if (prod && NIGHT.test(prod)) continue;
      // stripZeros: Rejseplan writes train numbers as 000391; agencyLabel: a label instead of a route name that is
      // only a line number (Snälltåget 083, Öresundståg 802)
      if (feed.train?.stripZeros && t.num) t.num = t.num.replace(/^0+(?=\d)/, '');
      const agLabel = feed.train?.agencyLabel?.[ag?.name ?? ''];
      const train = agLabel
        ? `${agLabel} ${t.num ?? ''}`.trim()
        : feed.train?.label
        ? `${feed.train.label} ${(/(\d+)\D*$/.exec(t.num || t.route.short || '') ?? [])[1] ?? ''}`.trim()
        : prod
        ? [prod.replace(/^Train /, ''), t.num].filter(Boolean).join(' ')
        : [t.route.short && !t.num?.startsWith(t.route.short) ? t.route.short : '', t.num].filter(Boolean).join(' ') || t.route.long || '';
      const p = pattern(days, m.fullUntil);
      for (let i = 0; i < seq.length - 1; i++) {
        const a = seq[i];
        if (a.dep < EARLIEST_DEP_MIN) continue;
        for (let j = i + 1; j < seq.length; j++) {
          const b = seq[j];
          if (b.arr - a.dep > MAX_LEG_MIN || b.arr <= a.dep) break;
          if (HUBS && !HUBS.has(a.city) && !HUBS.has(b.city)) continue;
          if (touch && !touch.test(a.city) && !touch.test(b.city)) continue;
          const pk = `${a.city}|${b.city}`, tk = `${a.dep}|${b.arr}`;
          if (!pairTimes.has(pk)) pairTimes.set(pk, new Map());
          const owner = pairTimes.get(pk).get(tk);
          if (owner && owner !== feed.id) continue;
          pairTimes.get(pk).set(tk, feed.id);
          // one leg per station pair and operator, so each train keeps its own operator, source and booking link
          const key = `${a.city}|${b.city}|${a.depStation}|${b.arrStation}|${feed.id}|${ag?.name ?? ''}`;
          let leg = legs.get(key);
          if (!leg) {
            leg = {
              from: a.city, to: b.city, operator: ag?.name ?? feed.attribution, url: ag?.url || feed.page, source: feed.page,
              feed: feed.id, checked: built.slice(0, 10), fromStation: a.depStation, toStation: b.arrStation,
              validTo: out.fullUntil, _times: new Map(),
            };
            const wk = works.find((x) => x.re.test(`${a.city}|${b.city}`));
            if (wk) leg.works = wk.w;
            legs.set(key, leg);
            nLegs++;
          }
          // one entry per departure and train number: duplicate trips (other periods, other names, a minute's
          // difference in arrival) are merged; the arrival of the variant that runs on most days is kept
          const num = /(\d+)\D*$/.exec(train)?.[1] ?? `@${b.arr}`;
          const lk = `${a.dep}|${num}`;
          const runs = (x) => x.split('1').length - 1;
          const prev = leg._times.get(lk);
          if (!prev) leg._times.set(lk, { train, p, arr: b.arr, n: runs(p) });
          else {
            const n = runs(p);
            leg._times.set(lk, { train: prev.train, p: mergePattern(prev.p, p), arr: n > prev.n ? b.arr : prev.arr, n: Math.max(n, prev.n) });
          }
          cities.add(a.city).add(b.city);
        }
      }
    }
    out.legs = nLegs;
    out.cities = cities.size;
  } catch (e) {
    out.ok = false;
    out.error = e.message;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  out.seconds = Math.round((Date.now() - t0) / 1000);
  console.log(`${feed.id}: ${out.ok ? `ok, full until ${out.fullUntil}, ${out.trainsPerDay} trains/day, ${out.legs} legs, ${out.cities} cities` : `FAILED ${out.error}`} (${out.seconds} s)`);
}

const legsOut = [];
for (const leg of legs.values()) {
  const times = [...leg._times]
    .map(([k, { train, p, arr }]) => [hhmm(+k.split('|')[0]), hhmm(arr), train, { p: patternId(p) }])
    .filter((x) => patterns[x[3].p].includes('1') || patterns[x[3].p].includes('E'))
    .sort((a, b) => a[0].localeCompare(b[0]));
  delete leg._times;
  // coupled trains (two numbers, same times, e.g. TGV 6155/6173): one row with both numbers
  const merged = [];
  for (const x of times) {
    const y = merged.find((m) => m[0] === x[0] && m[1] === x[1] && m[3].p === x[3].p);
    if (y) y[2] = `${y[2]}/${/(\d+)\D*$/.exec(x[2])?.[1] ?? x[2]}`;
    else merged.push(x);
  }
  if (merged.length) legsOut.push({ ...leg, times: merged });
}
legsOut.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

const dayJson = JSON.stringify({ built, start: START, days: DAYS, patterns, legs: legsOut });
await writeFile(path.join(OUT, 'daytrains.json'), dayJson);
const { gzipSync } = await import('node:zlib');
console.log(`daytrains.json: ${(dayJson.length / 1e6).toFixed(1)} MB, gzip ${(gzipSync(dayJson).length / 1e6).toFixed(2)} MB`);
await writeFile(path.join(OUT, 'feeds.json'), JSON.stringify({ built, start: START, feeds: feedsOut }, null, 1));
console.log(`daytrains: ${legsOut.length} legs, ${legsOut.reduce((n, l) => n + l.times.length, 0)} times, ${patterns.length} day patterns`);
