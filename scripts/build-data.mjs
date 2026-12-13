#!/usr/bin/env node
// Builds the static data files the site reads, from the Open Night Train Database
// (Back-on-Track, ODbL 1.0). Usage:
//   node scripts/build-data.mjs                 # download latest ONTD JSON
//   node scripts/build-data.mjs --src ./raw     # use local copies of the JSON files
//   node scripts/build-data.mjs --start 2026-12-08 --days 365
//
// Output (public/data/):
//   meta.json          build date, date window, source + licence
//   cities.json        every city with a night-train stop (id, names, coords, counts)
//   agencies.json      operators (name, website, logo)
//   trips.json         per trip: train number, operator, classes, stops [cityId, station, lon, lat]
//   city/<id>.json     departures from that city, with every reachable destination and
//                      a day-by-day status string aligned to the departure date from this city
//   to/<id>.json       the same legs seen from the arrival city: every night train that reaches it
//
// Day status characters (one per day from meta.start):
//   R  runs according to the published timetable
//   E  expected: pattern copied from the current timetable year into the next one (or a dated
//      season repeated a year later), which is NOT yet published in ONTD (unverified)
//   U  runs on some days only, pattern unknown in the data ("every 2nd day", "2-3 times per week")
//   S  suspended / postponed according to the ONTD irregularities note
//   -  does not run

import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';

const BASE = 'https://raw.githubusercontent.com/Back-on-Track-eu/night-train-data/main/data/latest/';
const FILES = ['trips', 'stops', 'trip_stop', 'agencies'];

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
    return acc;
  }, [])
);
const OUT = path.resolve(args.out ?? 'public/data');
const DAYS = Number(args.days ?? 365); // Nightjet sells up to 360 days ahead
const START = args.start ?? new Date().toISOString().slice(0, 10);

// Timetable years in Europe change on the 2nd Saturday/Sunday of December.
// Key = timetable year as used in ONTD service_id ("2026: Daily").
const TIMETABLE_YEARS = {
  2025: ['2024-12-15', '2025-12-13'],
  2026: ['2025-12-14', '2026-12-12'],
  2027: ['2026-12-13', '2027-12-11'],
  2028: ['2027-12-12', '2028-12-09'],
};
// The timetable year the build starts in, and the next one
const CURRENT_YEAR = Number(Object.entries(TIMETABLE_YEARS).find(([, [a, b]]) => START >= a && START <= b)?.[0] ?? START.slice(0, 4));
const NEXT_YEAR = CURRENT_YEAR + 1;
const NEXT_FROM = TIMETABLE_YEARS[NEXT_YEAR]?.[0] ?? `${NEXT_YEAR}-12-31`;
const TZ_OFFSET_MIN = { GMT: 0, WET: 0, CET: 60, EET: 120, TRT: 180, MSK: 180 };
const WEEKDAYS = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0, son: 0 };

async function load(name) {
  if (args.src) return JSON.parse(await readFile(path.join(args.src, `${name}.json`), 'utf8'));
  const res = await fetch(BASE + name + '.json');
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return res.json();
}

// ---------- helpers ----------
const day = (iso) => new Date(iso + 'T00:00:00Z');
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);

function slug(s) {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/ß/g, 'ss').replace(/ł/g, 'l').replace(/đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

// "1899-12-30T19:28:00.000Z" -> minutes after midnight (local time of the station)
function hm(t) {
  if (!t) return null;
  const m = /T(\d\d):(\d\d)/.exec(t) ?? /^(\d\d?):(\d\d)/.exec(t);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
const fmt = (min) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

// Parse ONTD service_id into { from, to, weekdays:Set|null, pattern:'all'|'days'|'unknown', yearBound }
export function parseService(sid) {
  sid = (sid ?? '').trim();
  let from = null, to = null, yearBound = null, rest = sid;
  let m;
  if ((m = /^(\d{4})\/(\d\d)\/(\d\d)\s*-\s*(?:(\d{4})\/)?(\d\d)\/(\d\d)\s*:\s*(.*)$/.exec(sid))) {
    from = `${m[1]}-${m[2]}-${m[3]}`;
    to = `${m[4] ?? m[1]}-${m[5]}-${m[6]}`;
    rest = m[7];
  } else if ((m = /^(\d{4})\s*:\s*(.*)$/.exec(sid))) {
    const tt = TIMETABLE_YEARS[m[1]];
    if (tt) [from, to] = tt;
    yearBound = Number(m[1]);
    rest = m[2];
  }
  const r = rest.toLowerCase();
  let pattern = 'unknown', weekdays = null;
  if (/^daily\s*$/.test(r)) pattern = 'all';
  else if ((m = /^daily,?\s*except\s+(.*)$/.exec(r))) {
    pattern = 'days';
    weekdays = new Set([0, 1, 2, 3, 4, 5, 6]);
    for (const w of m[1].split(/[,\s]+/)) {
      const k = WEEKDAYS[w.slice(0, 3)];
      if (k !== undefined) weekdays.delete(k);
    }
  } else if (/^(mon|tue|wed|thu|fri|sat|sun|son)/.test(r) && !/\d/.test(r)) {
    pattern = 'days';
    weekdays = new Set(r.split(/[,\s]+/).map((w) => WEEKDAYS[w.slice(0, 3)]).filter((x) => x !== undefined));
  }
  return { from, to, weekdays, pattern, yearBound };
}

function isSuspended(note) {
  return /suspend|postponed|not in service|does not run until/i.test(note ?? '') && !/does not run on/i.test(note ?? '');
}

// Status string for trip origin dates, START .. START+DAYS (+ 2 spare days for later stops)
function calendar(trip, startDate, n) {
  const svc = parseService(trip.service_id);
  const suspended = isSuspended(trip.irregularities);
  let s = '';
  for (let i = 0; i < n; i++) {
    const d = addDays(startDate, i);
    const ds = iso(d);
    const wd = d.getUTCDay();
    const dayOk = svc.pattern === 'all' || (svc.pattern === 'days' && svc.weekdays.has(wd)) || svc.pattern === 'unknown';
    let c = '-';
    if (svc.from && svc.to) {
      // a dated season ("2026/05/29-09/25") is expected to come back a year later, same weekdays (364 days)
      const lastYear = iso(addDays(d, -364));
      if (ds >= svc.from && ds <= svc.to) c = dayOk ? (svc.pattern === 'unknown' ? 'U' : 'R') : '-';
      else if (svc.yearBound && ds > svc.to) c = dayOk ? (svc.pattern === 'unknown' ? 'U' : 'E') : '-';
      else if (!svc.yearBound && ds > svc.to && lastYear >= svc.from && lastYear <= svc.to) c = dayOk ? (svc.pattern === 'unknown' ? 'U' : 'E') : '-';
    } else {
      // no period given at all ("Daily"): pattern known but validity not dated
      c = dayOk ? (svc.pattern === 'unknown' ? 'U' : 'E') : '-';
    }
    if (suspended && c !== '-') c = 'S';
    s += c;
  }
  return s;
}

// Does the leg [depAbs, arrAbs] (minutes in origin-local reckoning) cover part of a night (00:00-04:00)?
function isNightLeg(depAbs, arrAbs) {
  for (let k = Math.floor(depAbs / 1440); k <= Math.floor(arrAbs / 1440); k++) {
    const a = k * 1440, b = k * 1440 + 240;
    if (depAbs < b && arrAbs > a) return true;
  }
  return false;
}

// ---------- main ----------
const [trips, stops, tripStop, agencies] = await Promise.all(FILES.map(load));
// Countries left out completely (src/data/hidden-countries.json): every train with a stop there is dropped.
const HIDDEN = new Set(Object.keys(JSON.parse(await readFile(path.resolve('src/data/hidden-countries.json'), 'utf8')).countries));
const startDate = day(START);

// group trip_stop by trip
const stopsByTrip = new Map();
for (const ts of Object.values(tripStop)) {
  if (!ts.stop_id) continue;
  if (!stopsByTrip.has(ts.trip_id)) stopsByTrip.set(ts.trip_id, []);
  stopsByTrip.get(ts.trip_id).push(ts);
}

const KNOWN_CITIES = new Map(); // country -> [cityname] (longest first)
for (const st of Object.values(stops)) {
  if (!st.stop_cityname) continue;
  if (!KNOWN_CITIES.has(st.stop_country)) KNOWN_CITIES.set(st.stop_country, new Set());
  KNOWN_CITIES.get(st.stop_country).add(st.stop_cityname);
}
for (const [k, v] of KNOWN_CITIES) KNOWN_CITIES.set(k, [...v].sort((a, b) => b.length - a.length));

const cities = new Map(); // id -> {...}
const cityFiles = new Map(); // id -> departures[]
const arriveFiles = new Map(); // id -> arrivals[] (same shape as departures, one dest each)
const tripsOut = {};
const skipped = [];
const hiddenTrips = []; // trips with a stop in a hidden country
// For the service status page: how much of the window is a guess, and which trains are suspended
const guessInfo = { trips: 0, undated: 0, active: 0, firstGuess: null, publishedCurrent: 0, publishedNext: 0 };
const suspendedOut = [];
// Per country (ONTD stop_country): how far the published night-train timetable reaches, and from when the site guesses
const countryInfo = new Map(); // code -> { trips, officialTo, guessFrom }

// When ONTD has no city name, derive one from the station name ("Koblenz Hbf" -> "Koblenz").
const STATION_SUFFIX = /\s+(hbf|hauptbahnhof|bf|bahnhof|centraal|centrale|central|centrum|c|h|nord|sud|süd|ost|west|główny|glowny|miasto|guillemins|midi|zuid|termini|sbb|hb|gare|station|stazione|est|ouest)$/i;

// Districts/abbreviations in ONTD that belong to a bigger city (key: "<country>:<stop_cityname>").
// Found by listing stations whose name starts with a different known city name.
const CITY_ALIASES = {
  'DK:Valby': 'København', // København Syd (Snälltåget, European Sleeper)
  'CZ:Ústí n.L': 'Ústí nad Labem',
};
// Stations with no city name in ONTD that lie inside a bigger city (key: "<country>:<stop_name_romanized>").
// Poduyane is a district station in Sofia (en.wikipedia.org/wiki/Poduyane_railway_station, checked 9/12-2026).
const STATION_CITY = {
  'BG:Sofia Sever': { stop_cityname: 'София', stop_cityname_romanized: 'Sofia' },
  'BG:Poduiane': { stop_cityname: 'София', stop_cityname_romanized: 'Sofia' },
  'BG:Poduiane Patnicheska': { stop_cityname: 'София', stop_cityname_romanized: 'Sofia' },
};
// stop_cityname_alt is sometimes the English name (Roma → Rome), but often a minority-language
// name (Helsinki → Helsingfors, Inverness → Inbhir Nis, Kiruna → Giron), so it is not used.
// English names taken from the ONTD alt values that are English:
const NAME_EN = { 'København': 'Copenhagen', 'København Airport': 'Copenhagen Airport', Athina: 'Athens', Roma: 'Rome', Lisboa: 'Lisbon' };
function cityName(stop) {
  const alias = CITY_ALIASES[`${stop.stop_country}:${stop.stop_cityname}`];
  if (alias) return alias;
  if (stop.stop_cityname) return stop.stop_cityname;
  for (const c of KNOWN_CITIES.get(stop.stop_country) ?? []) {
    if (stop.stop_name.startsWith(c + ' ') || stop.stop_name.startsWith(c + '-')) return c;
  }
  let n = stop.stop_name.split(' / ')[0].trim();
  for (let i = 0; i < 3 && STATION_SUFFIX.test(n); i++) n = n.replace(STATION_SUFFIX, '').trim();
  return n || stop.stop_name;
}

function cityOf(stop0) {
  const fix = !stop0.stop_cityname && STATION_CITY[`${stop0.stop_country}:${stop0.stop_name_romanized}`];
  const stop = fix ? { ...stop0, ...fix } : stop0;
  const name = cityName(stop);
  const aliased = name !== stop.stop_cityname && !!stop.stop_cityname;
  const romanized = (!aliased && (stop.stop_cityname_romanized || stop.stop_name_romanized)) || name;
  const id = slug(`${slug(romanized) ? romanized : name}-${stop.stop_country}`);
  if (!cities.has(id)) {
    cities.set(id, {
      id,
      name,
      name_en: NAME_EN[name] ?? (aliased ? name : [stop.stop_cityname, stop.stop_cityname_romanized, stop.stop_name_romanized, name].find((x) => x && /^[\p{Script=Latin}\s\p{P}\d]+$/u.test(x)) ?? romanized),
      country: stop.stop_country,
      stations: new Map(),
      trips: new Set(),
      dest: new Set(),
    });
  }
  const c = cities.get(id);
  const st = c.stations.get(stop.stop_id) ?? { name: stop.stop_name, lat: stop.stop_lat, lon: stop.stop_lon, n: 0 };
  st.n++;
  c.stations.set(stop.stop_id, st);
  return c;
}

for (const trip of Object.values(trips)) {
  if (trip.is_active !== 'Y') continue;
  const seq = (stopsByTrip.get(trip.trip_id) ?? []).sort((a, b) => a.stop_sequence - b.stop_sequence);
  if (seq.length < 2) { skipped.push(trip.trip_id); continue; }
  if (seq.some((ts) => HIDDEN.has(stops[ts.stop_id]?.stop_country))) { hiddenTrips.push(trip); continue; }

  // absolute times in minutes relative to midnight (UTC-normalised) of the origin departure day
  let lastUtc = null, dayAdd = 0;
  const pts = [];
  for (const ts of seq) {
    const st = stops[ts.stop_id];
    if (!st) continue;
    const tz = TZ_OFFSET_MIN[st.stop_timezone] ?? 60;
    const arr = hm(ts.arrival_time), dep = hm(ts.departure_time);
    const local = (x) => {
      if (x === null) return null;
      let utc = x - tz + dayAdd * 1440;
      while (lastUtc !== null && utc < lastUtc - 1) { dayAdd++; utc += 1440; }
      lastUtc = utc;
      return utc;
    };
    const aU = local(arr), dU = local(dep);
    pts.push({ ts, st, tz, arr, dep, aU, dU, city: cityOf(st) });
  }
  if (pts.length < 2) { skipped.push(trip.trip_id); continue; }
  const originTz = pts[0].tz;
  const originDayStartUtc = -originTz; // origin-local midnight of day 0, in UTC minutes

  // local day offset for a UTC-minute value at a station with offset tz
  const localDayOff = (utc, tz) => Math.floor((utc + tz) / 1440);

  const cal = calendar(trip, addDays(startDate, -2), DAYS + 4); // index 2 == START
  guessInfo.active++;
  const svc = parseService(trip.service_id);
  const e = cal.indexOf('E', 2);
  if (e >= 0 && !svc.from) guessInfo.undated++;
  else if (e >= 0) {
    guessInfo.trips++;
    const ds = iso(addDays(startDate, e - 2));
    if (!guessInfo.firstGuess || ds < guessInfo.firstGuess) guessInfo.firstGuess = ds;
  }
  if (svc.to && svc.to >= TIMETABLE_YEARS[CURRENT_YEAR]?.[0]) guessInfo.publishedCurrent++;
  if (svc.to && svc.to >= NEXT_FROM) guessInfo.publishedNext++;
  {
    const lastR = cal.lastIndexOf('R');
    const officialTo = lastR >= 2 ? iso(addDays(startDate, lastR - 2)) : null;
    const guessFrom = e >= 0 && svc.from ? iso(addDays(startDate, e - 2)) : null; // undated trips are counted apart
    const codes = new Set(seq.map((ts) => stops[ts.stop_id]?.stop_country).filter(Boolean));
    for (const code of codes) {
      const ci = countryInfo.get(code) ?? { trips: 0, officialTo: null, guessFrom: null, undated: 0 };
      ci.trips++;
      if (e >= 0 && !svc.from) ci.undated++;
      if (officialTo && (!ci.officialTo || officialTo > ci.officialTo)) ci.officialTo = officialTo;
      if (guessFrom && (!ci.guessFrom || guessFrom < ci.guessFrom)) ci.guessFrom = guessFrom;
      countryInfo.set(code, ci);
    }
  }
  if (cal.includes('S')) suspendedOut.push({ trip: trip.trip_id, train: trip.trip_short_name, note: trip.irregularities || '' });

  tripsOut[trip.trip_id] = {
    id: trip.trip_id,
    train: trip.trip_short_name,
    agency: trip.agency_id,
    route: trip.route_id,
    classes: trip.classes ? trip.classes.split(/,\s*/) : [],
    service: trip.service_id,
    note: trip.irregularities || '',
    stops: pts.map((p) => [
      p.city.id,
      p.st.stop_name,
      Math.round(p.st.stop_lon * 1e4) / 1e4,
      Math.round(p.st.stop_lat * 1e4) / 1e4,
      p.arr === null ? null : fmt(p.arr),
      p.dep === null ? null : fmt(p.dep),
      localDayOff(p.dU ?? p.aU, p.tz),
    ]),
  };

  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    if (a.dU === null || a.ts.no_entry === 1) continue;
    const aDay = localDayOff(a.dU, a.tz);
    const dests = [];
    const seen = new Set([a.city.id]);
    for (let j = i + 1; j < pts.length; j++) {
      const b = pts[j];
      const bU = b.aU ?? b.dU;
      if (bU === null || b.ts.no_exit === 1 || seen.has(b.city.id)) continue;
      // night test in local time of departure station
      const depLocalAbs = a.dU + a.tz, arrLocalAbs = bU + a.tz;
      if (!isNightLeg(depLocalAbs, arrLocalAbs)) continue;
      seen.add(b.city.id);
      dests.push({
        city: b.city.id,
        station: b.st.stop_name,
        time: fmt(b.arr ?? b.dep),
        plus: localDayOff(bU, b.tz) - aDay, // nights between departure and arrival date
        idx: j,
        min: bU - a.dU, // duration in minutes
        // a real night in a bed: arrive 05:00-13:00 local after at least 5 hours on board
        sleep: (() => { const t = b.arr ?? b.dep; return t >= 300 && t <= 780 && bU - a.dU >= 300; })(),
      });
    }
    if (!dests.length) continue;
    a.city.trips.add(trip.trip_id);
    for (const d of dests) a.city.dest.add(d.city);
    const days = cal.slice(2 + aDay, 2 + aDay + DAYS);
    if (!cityFiles.has(a.city.id)) cityFiles.set(a.city.id, []);
    cityFiles.get(a.city.id).push({
      trip: trip.trip_id,
      station: a.st.stop_name,
      time: fmt(a.dep),
      idx: i,
      days,
      dest: dests,
    });
    // the same legs seen from the arrival city ("which night trains reach X?")
    for (const d of dests) {
      if (!arriveFiles.has(d.city)) arriveFiles.set(d.city, []);
      arriveFiles.get(d.city).push({ trip: trip.trip_id, from: a.city.id, station: a.st.stop_name, time: fmt(a.dep), idx: i, days, dest: [d] });
    }
  }
}

// ---------- write ----------
for (const dir of ['city', 'to']) {
  await rm(path.join(OUT, dir), { recursive: true, force: true });
  await mkdir(path.join(OUT, dir), { recursive: true });
}

const cityIndex = [];
for (const c of cities.values()) {
  const main = [...c.stations.values()].sort((a, b) => b.n - a.n)[0];
  cityIndex.push({
    id: c.id,
    name: c.name,
    name_en: c.name_en,
    country: c.country,
    lon: Math.round(main.lon * 1e4) / 1e4,
    lat: Math.round(main.lat * 1e4) / 1e4,
    trips: c.trips.size,
    dest: c.dest.size,
  });
}
cityIndex.sort((a, b) => b.dest - a.dest || a.name.localeCompare(b.name));

for (const [id, deps] of cityFiles) {
  deps.sort((a, b) => a.time.localeCompare(b.time));
  await writeFile(path.join(OUT, 'city', `${id}.json`), JSON.stringify({ id, departures: deps }));
}
for (const [id, arr] of arriveFiles) {
  arr.sort((a, b) => a.dest[0].time.localeCompare(b.dest[0].time));
  await writeFile(path.join(OUT, 'to', `${id}.json`), JSON.stringify({ id, arrivals: arr }));
}

// Operators that only run trains in hidden countries are left out too
const usedAgencies = new Set(Object.values(tripsOut).map((t) => t.agency));
const hiddenAgencies = new Set(hiddenTrips.map((t) => t.agency_id).filter((a) => !usedAgencies.has(a)));
const agOut = {};
for (const a of Object.values(agencies)) {
  if (hiddenAgencies.has(a.agency_id)) continue;
  agOut[a.agency_id] = {
    name: a.agency_name_romanized || a.agency_name,
    brand: a.agency_name_brand || a.agency_id,
    url: a.agency_url,
    logo: a.agency_logo_url,
  };
}

// When the open data last changed (GitHub commit on data/latest); left out when offline
async function ontdUpdated() {
  if (args.src) return null;
  try {
    const res = await fetch('https://api.github.com/repos/Back-on-Track-eu/night-train-data/commits?path=data/latest&per_page=1', {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'sleeper-atlas-build' },
    });
    if (!res.ok) return null;
    const [c] = await res.json();
    return c?.commit?.committer?.date ?? null;
  } catch {
    return null;
  }
}

await writeFile(path.join(OUT, 'cities.json'), JSON.stringify(cityIndex));
// Every night-train station with coordinates, for scripts/build-daytrains.mjs (matches day-train stops to cities).
// Not published: written to the build cache.
const CACHE = path.resolve(args.cache ?? '.cache');
await mkdir(CACHE, { recursive: true });
await writeFile(
  path.join(CACHE, 'ontd-stations.json'),
  JSON.stringify(
    [...cities.values()].flatMap((c) =>
      [...c.stations].map(([id, s]) => ({ city: c.id, country: c.country, id, name: s.name, lat: +s.lat, lon: +s.lon }))
    )
  )
);
await writeFile(path.join(OUT, 'trips.json'), JSON.stringify(tripsOut));
await writeFile(path.join(OUT, 'agencies.json'), JSON.stringify(agOut));
const FOCUS_YEAR = guessInfo.publishedCurrent < guessInfo.active - guessInfo.undated ? CURRENT_YEAR : NEXT_YEAR; // undated trips never get a year
await writeFile(
  path.join(OUT, 'meta.json'),
  JSON.stringify({
    built: new Date().toISOString(),
    start: START,
    days: DAYS,
    timetableYears: TIMETABLE_YEARS,
    // service status: timetable change and how much of the window repeats an old timetable (status E)
    // "next" = the timetable year the site watches for. Right after the December change the open data
    // usually still lacks the year that has just started, so until every train has it, that year stays
    // "next" (and the year before it "current"); only then does the page move on to the following year.
    timetable: {
      current: FOCUS_YEAR - 1,
      next: FOCUS_YEAR,
      currentTo: TIMETABLE_YEARS[FOCUS_YEAR - 1]?.[1] ?? null,
      nextFrom: TIMETABLE_YEARS[FOCUS_YEAR]?.[0] ?? null,
      nextTo: TIMETABLE_YEARS[FOCUS_YEAR]?.[1] ?? null,
      active: guessInfo.active,
      publishedNext: FOCUS_YEAR === CURRENT_YEAR ? guessInfo.publishedCurrent : guessInfo.publishedNext,
      guessing: guessInfo.trips, // trips whose old timetable (or last season) is repeated somewhere in the window
      undated: guessInfo.undated, // trips with no validity period in the data at all
      firstGuess: guessInfo.firstGuess,
    },
    suspended: suspendedOut,
    // per country: night trains through it, last day with a published timetable, first day the site guesses
    countries: Object.fromEntries([...countryInfo].sort(([a], [b]) => a.localeCompare(b))),
    sourceUpdated: await ontdUpdated(),
    source: 'Open Night Train Database (Back-on-Track)',
    sourceUrl: 'https://github.com/Back-on-Track-eu/night-train-data',
    licence: 'ODbL 1.0',
  }, null, 1)
);

console.log(`cities: ${cityIndex.length}, with departures: ${cityFiles.size}, trips: ${Object.keys(tripsOut).length}, skipped (no stops): ${skipped.length}, hidden (stop in ${[...HIDDEN].join(', ')}): ${hiddenTrips.length}`);
