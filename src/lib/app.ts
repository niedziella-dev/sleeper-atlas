import maplibregl, { type GeoJSONSource, type LngLatBoundsLike } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { buildIcs, copyText, download, legText, mailtoHref, planText, printHtml, type ExportLeg, type ExportPlan, type ExportTrain } from './export';

// ---------- types ----------
type City = { id: string; name: string; name_en: string; country: string; lon: number; lat: number; trips: number; dest: number };
// [cityId, station, lon, lat, arr, dep, dayOffset]
type TripStop = [string, string, number, number, string | null, string | null, number];
type Trip = { id: string; train: string; agency: string; classes: string[]; service: string; note: string; stops: TripStop[] };
type Dest = { city: string; station: string; time: string; plus: number; idx: number; min: number; sleep: boolean };
// A departure from a city. Arrival files (to/<id>.json) use the same shape with one dest and `from`.
type Departure = { trip: string; station: string; time: string; idx: number; days: string; dest: Dest[]; from?: string };
type Agency = { name: string; brand: string; url: string; logo: string };
type Timetable = {
  current: number; next: number; currentTo: string | null; nextFrom: string | null; nextTo: string | null;
  active: number; publishedNext: number; guessing: number; undated: number; firstGuess: string | null;
};
type Meta = {
  start: string; days: number; built?: string; sourceUpdated?: string | null;
  timetable?: Timetable; timetableYears?: Record<string, [string, string]>;
  suspended?: { trip: string; train: string; note: string }[];
  countries?: Record<string, { trips: number; officialTo: string | null; guessFrom: string | null; undated: number }>;
};
type CountryDay = { day: 'hand' | 'feed' | 'open' | 'community' | 'registration' | 'unclear' | 'none'; source?: string; url?: string; licence?: string; horizon_en?: string; horizon_da?: string };
type Config = {
  locale: string;
  base: string;
  messages: Record<string, string>;
  cityNames: Record<string, { en?: string; da?: string }>;
  operators: Record<string, { bookingUrl?: string; trafficUrl?: string; sales?: Sales }>;
  hubs: string[];
  stations: Record<string, Record<string, string>>;
  daylegs: DayLeg[];
  status: Record<string, { resumes?: string; en: string; da?: string; source: string; checked: string }>;
  countries: Record<string, CountryDay>;
  daycities: { id: string; name: string; name_en: string; country: string; lon: number; lat: number }[];
  portStarts: string[];
  destinations: string[];
};
type DayLeg = {
  from: string; to: string; operator: string; url: string; source: string; checked: string;
  feed?: string; // imported from an official timetable feed (scripts/feeds.json), not hand-checked
  fromStation?: string; toStation?: string; times?: DayTime[]; every?: number; first?: string; last?: string; min?: number; ajc?: boolean; note?: string;
  validFrom?: string; validTo?: string; // the timetable period the times were checked for
  note_da?: string;
  works?: { from: string; to: string; en: string; da?: string; source: string };
};
// [departure, arrival, train, runs?]: runs limits the days a train runs (exceptDays: 0 = Sunday).
// Imported trains carry p = index of their day pattern in daytrains.json (1 runs, E expected = guess, 0 not).
type Runs = { from?: string; to?: string; exceptDays?: number[]; exceptUntil?: string; p?: number };
// Status of one imported timetable feed (public/data/feeds.json, built by scripts/build-daytrains.mjs)
type FeedStatus = {
  id: string; country: string; name: string; kind: string; page: string; licence: string; ok: boolean; error?: string; stale?: boolean;
  fetched?: string | null; fullUntil?: string | null; lastDate?: string | null; trainsPerDay?: number; legs?: number;
  operators?: { name: string; trips: number }[];
};
type DayTime = [string, string, string, Runs?];
// How an operator opens ticket sales (src/data/operators.json)
type Sales = {
  kind: 'rolling' | 'batch' | 'season'; days?: number; approx?: boolean; openTo?: string;
  next?: { opens?: string; from?: string; to?: string; guess: boolean; en?: string; da?: string };
  en: string; da?: string; source: string; checked: string;
};
type Category = 'before' | 'on' | 'after';
type Mode = 'arr' | 'dep';
type Option = { dep: Departure; dest: Dest; depDay: number; status: string; cat: Category };
// A stop in a trip. lo..hi = nights the traveller wants to stay (the first stop has none).
type Stop = { city: string; lo: number; hi: number };
type Leg = {
  k: number; // leg from stops[k] to stops[k+1]
  depDay: number;
  opt: Option | null;
  nights: number; // nights spent in stops[k] before this leg (0 for the first stop)
  extra: number; // nights beyond the stop's minimum, chosen because the train does not run earlier
  noRoute: boolean; // no night train and no connection with one change between the two cities
  day?: DayTrip; // a day journey (hand-checked day train up to 7 h) instead of a night train
  conn?: Conn; // no direct night train: a connection with one change (day + night, night + day, night + night)
  earlier?: number; // day + night: how many day trains earlier than the latest one that keeps the change time
  canEarlier?: boolean; // day + night: an earlier day train exists
  tight?: DayTrip; // day + night: the next day train, which leaves less than the change time
  pinMissed?: string; // the train the traveller chose for this leg does not run on any of its days
  altNight?: string; // a day journey, but a direct night train also runs that day (its id)
  altDay?: boolean; // the chosen night train, but a short day train also runs that day
};
type Plan = { legs: Leg[]; arrDay: number; nextDay: number };

// ---------- state ----------
const cfg: Config = JSON.parse(document.getElementById('config')!.textContent!);
const M = cfg.messages;
const t = (key: string, vars: Record<string, string | number> = {}) =>
  (M[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));
const DATA = `${cfg.base}data/`;
const HUB_RANK = new Map(cfg.hubs.map((id, i) => [id, i]));

let meta: Meta;
// imported day trains: day patterns (one char per day from dayStart) and the status of each feed
let dayPatterns: string[] = [];
let dayStart = '';
let feeds: FeedStatus[] = [];
let cities: City[] = [];
const cityById = new Map<string, City>();
let trips: Record<string, Trip> = {};
let agencies: Record<string, Agency> = {};
const cityCache = new Map<string, Departure[]>();
const arriveCache = new Map<string, Departure[]>();

const state = {
  from: null as string | null,
  to: null as string | null,
  date: '',
  mode: 'dep' as Mode,
  trip: null as Stop[] | null,
  swap: null as number | null, // index of the trip stop being swapped
  end: null as string | null, // holiday plan: last day of the period (back home by)
  dt: {} as Record<number, number>, // holiday plan: per leg, how many day trains earlier than the latest one
  pins: {} as Record<string, string>, // trip: night train the traveller chose for a leg, key `from~to` → train id
  info: false, // service status page (view=status)
  allStops: false, // show the small intermediate stations too (small=1)
  dayTrips: false, // trip: also offer plain day journeys as next stop where night trains leave (day=1)
};
let map: maplibregl.Map;
const COLORS = { before: '#C08214', on: '#2E7D4F', after: '#6A4C93', none: '#9AA0A6', accent: '#1E3A5F', bad: '#B3261E', via: '#5E9C76', day: '#7A8794' };
// each leg of a trip its own colour (validated: adjacent legs and the green candidates stay apart, numbers on pins as second cue)
const LEG_COLORS = ['#2563C9', '#C8521A', '#B8337F', '#17324F'];
const legColor = (k: number) => LEG_COLORS[k % LEG_COLORS.length];
// main cities: night-train hubs, first/last stops of night trains, day-train start cities, hand-kept destinations (destinations.json)
let MAJOR = new Set<string>();
const major = (id: string) => state.allStops || MAJOR.has(id);
// A change city that makes the trip much longer than the straight line is a detour (Hamburg → Copenhagen → Berlin),
// usually because the direct day train is missing from the data. Such connections are not offered.
const DETOUR_MAX = 1.5;
const km = (a: string, b: string) => {
  const p = cityById.get(a), q = cityById.get(b);
  if (!p || !q) return 0;
  const r = Math.PI / 180, x = (q.lon - p.lon) * r * Math.cos(((p.lat + q.lat) / 2) * r), y = (q.lat - p.lat) * r;
  return Math.hypot(x, y) * 6371;
};
const isDetour = (from: string, via: string, to: string) => {
  const d = km(from, to);
  return d > 0 && (km(from, via) + km(via, to)) / d > DETOUR_MAX;
};
// button that shows or hides the smaller stations (used in every view with a list)
const smallToggle = (n: number) =>
  n ? `<button type="button" class="daytog" data-act="togglesmall" aria-pressed="${state.allStops}">${esc(state.allStops ? t('trip.smallHide') : t('trip.smallShow', { n }))}</button>` : '';
const wireSmall = () =>
  view().querySelectorAll<HTMLButtonElement>('[data-act="togglesmall"]').forEach((b) => b.addEventListener('click', () => go({ allStops: !state.allStops })));
const smallLegend = (n: number): LegendItem[] =>
  n ? [[COLORS.none, t('trip.legend.smallN', { n }), { pressed: state.allStops, onToggle: () => go({ allStops: !state.allStops }) }]] : [];
const RUNS = new Set(['R', 'E', 'U']);
const STATUS_RANK: Record<string, number> = { R: 0, E: 1, U: 2, S: 3 };
const CAT_RANK: Record<Category, number> = { on: 0, before: 1, after: 2 };
const DEFAULT_NIGHTS = 2;

// ---------- helpers ----------
const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const dayMs = 86400000;
const toDate = (iso: string) => new Date(iso + 'T00:00:00Z');
const isoOf = (d: Date) => d.toISOString().slice(0, 10);
const dayIndex = (iso: string) => Math.round((toDate(iso).getTime() - toDate(meta.start).getTime()) / dayMs);
const dateAt = (i: number) => new Date(toDate(meta.start).getTime() + i * dayMs);
const latin = (s: string) => /^[\p{Script=Latin}\s\p{P}\d]+$/u.test(s);
const weekdays = () => t('weekday.short').split(',');
const wdOf = (day: number) => (dateAt(day).getUTCDay() + 6) % 7; // 0 = Monday

function cityName(id: string): string {
  const c = cityById.get(id);
  const o = cfg.cityNames[id] as Record<string, string> | undefined;
  if (o?.[cfg.locale]) return o[cfg.locale];
  if (!c) return id;
  return cfg.locale === 'en' ? c.name_en : latin(c.name) ? c.name : c.name_en;
}

const fmtDate = (d: Date, opts: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(cfg.locale, { timeZone: 'UTC', ...opts }).format(d);
const shortDate = (day: number) => fmtDate(dateAt(day), { weekday: 'short', day: 'numeric', month: 'short' }).replace(/\.$/, '');
const fmtDuration = (min: number) => t('duration', { h: Math.floor(min / 60), m: String(min % 60).padStart(2, '0') });
// Hand-checked note for a station that is not the city's central station
const stationNote = (station: string) => {
  const n = cfg.stations[station];
  return n ? n[cfg.locale] ?? n.en : null;
};
// Small flags for a list row when a train leaves from / arrives at such a station
const stationFlags = (o: Option | null) =>
  o
    ? `${stationNote(o.dep.station) ? `<br><span class="station-flag">ⓘ ${esc(t('station.from', { station: o.dep.station }))}</span>` : ''}${stationNote(o.dest.station) ? `<br><span class="station-flag">ⓘ ${esc(t('station.to', { station: o.dest.station }))}</span>` : ''}`
    : '';
// Full notes for a train card
const stationNotes = (o: Option) =>
  [o.dep.station, o.dest.station]
    .filter((st) => stationNote(st))
    .map((st) => `<div class="station-note"><strong>ⓘ ${esc(st)}:</strong> ${esc(stationNote(st)!)}</div>`)
    .join('');
const nightsText = (n: number) => (n === 0 ? t('trip.nights0') : n === 1 ? t('trip.nights1') : t('trip.nightsN', { n }));

function agenciesOf(trip: Trip) {
  return trip.agency.split('/').map((id) => ({ id, a: agencies[id], extra: cfg.operators[id] ?? {} })).filter((x) => x.a);
}
// The operator's own booking page for each operator of a train (no fees, no middleman)
const bookingOf = (trip: Trip) => agenciesOf(trip).map(({ a, extra }) => ({ brand: a.brand, url: extra.bookingUrl ?? a.url }));
const bookLinks = (trip: Trip) =>
  bookingOf(trip).map((b) => `<a href="${esc(b.url)}" target="_blank" rel="noopener">${esc(t('route.book', { operator: b.brand }))} ↗</a>`).join(' · ');

// ---------- ticket sales per operator ----------
const loc = (o: { en?: string; da?: string }) => (cfg.locale === 'da' && o.da) || o.en || '';
// Is a departure date open for booking? open null = can't tell (e.g. a new batch may have opened since we checked)
function salesState(s: Sales, depIso: string): { open: boolean | null; opensOn?: string } {
  const today = isoOf(new Date());
  if (s.kind === 'rolling' && s.days) {
    const last = isoOf(new Date(toDate(today).getTime() + s.days * dayMs));
    return depIso <= last ? { open: true } : { open: false, opensOn: isoOf(new Date(toDate(depIso).getTime() - s.days * dayMs)) };
  }
  if (s.kind === 'batch' && s.openTo) {
    if (depIso <= s.openTo) return { open: true };
    if (s.next?.opens && s.next.opens <= today && (!s.next.to || depIso <= s.next.to)) return { open: null };
    return { open: false };
  }
  return { open: null };
}
const salesNext = (s: Sales) =>
  !s.next
    ? ''
    : s.next.opens
      ? t(s.next.from && s.next.to ? 'sales.next' : 'sales.nextOpens', { opens: longDate(s.next.opens), from: s.next.from ? longDate(s.next.from) : '', to: s.next.to ? longDate(s.next.to) : '' })
      : t('sales.nextGuess', { text: loc(s.next) });
const salesSummary = (s: Sales, op: string) =>
  s.kind === 'rolling' ? t(s.approx ? 'sales.rollingApprox' : 'sales.rolling', { operator: op, days: s.days ?? '' })
  : s.kind === 'batch' ? t(s.openTo ? 'sales.batch' : 'sales.batchNoDate', { operator: op, date: s.openTo ? longDate(s.openTo) : '' })
  : t('sales.season', { operator: op });
// Warning when the chosen departure can't be booked yet (empty when it can, or when we don't know)
function salesWarn(trip: Trip, depDay: number) {
  const depIso = isoOf(dateAt(depDay));
  return agenciesOf(trip)
    .filter(({ extra }) => extra.sales)
    .map(({ a, extra }) => {
      const s = extra.sales!;
      const st = salesState(s, depIso);
      if (st.open === true) return '';
      if (st.open === null && s.kind === 'batch') return `<div class="warn">${esc(t('sales.maybe', { operator: a.brand }))}</div>`;
      if (st.open !== false) return '';
      const msg = s.kind === 'batch'
        ? t('sales.notOpen.batch', { operator: a.brand, date: longDate(s.openTo!) })
        : t(s.approx ? 'sales.notOpen.rollingApprox' : 'sales.notOpen.rolling', { operator: a.brand, date: longDate(st.opensOn!) });
      const next = s.kind === 'batch' ? salesNext(s) : '';
      return `<div class="warn"><strong>${esc(t('sales.notOpen'))}</strong> ${esc(msg)}${next ? ` ${esc(next)}` : ''}</div>`;
    })
    .join('');
}
// Full explanation of how each operator of a train sells tickets
function salesInfo(trip: Trip) {
  return agenciesOf(trip)
    .filter(({ extra }) => extra.sales)
    .map(({ a, extra }) => {
      const s = extra.sales!;
      const next = s.kind === 'batch' ? salesNext(s) : '';
      return `<details class="sales"><summary>${esc(salesSummary(s, a.brand))}</summary>
        ${s.kind === 'batch' || s.kind === 'season' ? `<p>${esc(t('sales.batchWhat'))}</p>` : ''}
        <p>${esc(loc(s))}${next ? ` ${esc(next)}` : ''}</p>
        <p class="muted">${statusLink(s.source)} · ${esc(t('sales.checked', { date: longDate(s.checked) }))}</p>
      </details>`;
    })
    .join('');
}

async function getJSON<T>(path: string): Promise<T> {
  const r = await fetch(DATA + path);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}

// One request per file, also when several parts of a view ask for the same city at the same time
const inflight = new Map<string, Promise<Departure[]>>();
function once(key: string, load: () => Promise<Departure[]>) {
  if (!inflight.has(key)) inflight.set(key, load().catch(() => []));
  return inflight.get(key)!;
}
async function departuresFrom(id: string): Promise<Departure[]> {
  if (!cityCache.has(id)) cityCache.set(id, await once(`city/${id}`, async () => (await getJSON<{ departures: Departure[] }>(`city/${id}.json`)).departures));
  return cityCache.get(id)!;
}

async function arrivalsTo(id: string): Promise<Departure[]> {
  if (!arriveCache.has(id)) arriveCache.set(id, await once(`to/${id}`, async () => (await getJSON<{ arrivals: Departure[] }>(`to/${id}.json`)).arrivals));
  return arriveCache.get(id)!;
}

// Every way to reach `to` within ±1 day of the chosen date, best first.
// mode 'arr': the date is the arrival day; mode 'dep': the date is the departure day.
function optionsTo(deps: Departure[], to: string, target: number, mode: Mode = state.mode): Option[] {
  const out: Option[] = [];
  for (const dep of deps) {
    for (const dest of dep.dest) {
      if (dest.city !== to) continue;
      for (const [delta, cat] of [[0, 'on'], [-1, 'before'], [1, 'after']] as [number, Category][]) {
        const depDay = mode === 'arr' ? target + delta - dest.plus : target + delta;
        const status = dep.days[depDay];
        if (status && (RUNS.has(status) || status === 'S')) out.push({ dep, dest, depDay, status, cat });
      }
    }
  }
  return out.sort(
    (a, b) =>
      (a.status === 'S' ? 1 : 0) - (b.status === 'S' ? 1 : 0) ||
      CAT_RANK[a.cat] - CAT_RANK[b.cat] ||
      STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
      a.dest.min - b.dest.min
  );
}

// Trains from `deps` to `to` that leave on night `day`, best first (a real night's sleep, confirmed, shortest).
function legOptions(deps: Departure[], to: string, day: number): Option[] {
  const out: Option[] = [];
  for (const dep of deps)
    for (const dest of dep.dest) {
      const status = dep.days[day];
      if (dest.city === to && status && RUNS.has(status)) out.push({ dep, dest, depDay: day, status, cat: 'on' });
    }
  return out.sort(
    (a, b) => Number(b.dest.sleep) - Number(a.dest.sleep) || STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.dest.min - b.dest.min
  );
}

function bestPerDestination(deps: Departure[], target: number) {
  const ids = new Set(deps.flatMap((d) => d.dest.map((x) => x.city)));
  const res: { city: string; best: Option | null; all: Option[]; sleep: boolean }[] = [];
  for (const id of ids) {
    const all = optionsTo(deps, id, target);
    const best = all.find((o) => o.status !== 'S' && o.dest.sleep) ?? all.find((o) => o.status !== 'S') ?? null;
    const sleep = deps.some((d) => d.dest.some((x) => x.city === id && x.sleep));
    res.push({ city: id, best, all, sleep });
  }
  return res.sort((a, b) => {
    if (!!a.best !== !!b.best) return a.best ? -1 : 1;
    if (a.best && b.best && a.best.cat !== b.best.cat) return CAT_RANK[a.best.cat] - CAT_RANK[b.best.cat];
    return cityName(a.city).localeCompare(cityName(b.city), cfg.locale);
  });
}

function pathOf(o: Option, simple = false): [number, number][] {
  const st = trips[o.dep.trip]?.stops ?? [];
  const seg = st.slice(o.dep.idx, o.dest.idx + 1);
  return seg.filter((s, i) => !simple || i === 0 || i === seg.length - 1 || major(s[0] as string)).map((s) => [s[2], s[3]]);
}

const importance = (id: string) => (HUB_RANK.has(id) ? 1000 - HUB_RANK.get(id)! : cityById.get(id)?.dest ?? 0);

// ---------- running days of a train ----------
// Which weekdays it runs in the 8 weeks around `day`, and whether it stops running (season).
function pattern(dep: Departure, day: number) {
  const runs = new Array(7).fill(false);
  for (let d = Math.max(0, day - 28); d < Math.min(dep.days.length, day + 28); d++) if (RUNS.has(dep.days[d])) runs[wdOf(d)] = true;
  let first = -1, last = -1;
  for (let d = 0; d < dep.days.length; d++)
    if (RUNS.has(dep.days[d])) {
      if (first < 0) first = d;
      last = d;
    }
  const seasonal = first > 7 || (last >= 0 && last < dep.days.length - 8);
  const unknown = dep.days.slice(Math.max(0, day - 7), day + 7).includes('U');
  return { runs, daily: runs.every(Boolean), seasonal, first, last, unknown };
}
const daysList = (runs: boolean[]) => weekdays().filter((_, i) => runs[i]).join(', ');
function stripe(runs: boolean[]) {
  return `<span class="wk" aria-label="${esc(daysList(runs))}">${weekdays()
    .map((w, i) => `<i class="${runs[i] ? 'on' : ''}" title="${esc(w)}">${esc(w.slice(0, 1).toUpperCase())}</i>`)
    .join('')}</span>`;
}

// ---------- URL state ----------
const encodeTrip = (s: Stop[]) => s.map((x, i) => (i === 0 ? x.city : `${x.city}:${x.lo === x.hi ? x.lo : `${x.lo}-${x.hi}`}`)).join(',');
function decodeTrip(v: string | null): Stop[] | null {
  if (!v) return null;
  const out: Stop[] = [];
  for (const part of v.split(',')) {
    const [city, n] = part.split(':');
    if (!cityById.has(city)) continue;
    const m = /^(\d+)(?:-(\d+))?$/.exec(n ?? '');
    const lo = m ? Math.max(1, Math.min(14, +m[1])) : DEFAULT_NIGHTS;
    const hi = m?.[2] ? Math.max(lo, Math.min(14, +m[2])) : lo;
    out.push({ city, lo: out.length ? lo : 0, hi: out.length ? hi : 0 });
  }
  return out.length ? out : null;
}

function readURL() {
  const p = new URLSearchParams(location.search);
  const ok = (k: string) => (p.get(k) && cityById.has(p.get(k)!) ? p.get(k) : null);
  state.trip = decodeTrip(p.get('trip'));
  state.from = state.trip ? null : ok('from');
  state.to = state.trip ? null : ok('to');
  state.mode = p.get('mode') === 'arr' ? 'arr' : 'dep';
  state.swap = null;
  const d = p.get('date');
  state.date = d && /^\d{4}-\d\d-\d\d$/.test(d) && dayIndex(d) >= 1 && dayIndex(d) < meta.days ? d : defaultDate();
  const e = p.get('end');
  state.end = state.trip && e && /^\d{4}-\d\d-\d\d$/.test(e) && e > state.date ? e : null;
  state.info = p.get('view') === 'status';
  state.dayTrips = !!state.trip && p.get('day') === '1';
  state.allStops = p.get('small') === '1';
  state.pins = {};
  for (const part of (p.get('train') ?? '').split(',')) {
    const [a, b, id] = part.split('~');
    const [train, via] = (id ?? '').split('@');
    if (a && b && trips[train] && cityById.has(a) && cityById.has(b) && (!via || cityById.has(via))) state.pins[`${a}~${b}`] = id;
  }
  state.dt = {};
  for (const part of (p.get('dt') ?? '').split(',')) {
    const m = /^(\d+):(\d+)$/.exec(part);
    if (m && +m[2] > 0) state.dt[+m[1]] = Math.min(9, +m[2]);
  }
}

function writeURL(push = true) {
  const p = new URLSearchParams();
  if (state.trip) p.set('trip', encodeTrip(state.trip));
  if (state.from) p.set('from', state.from);
  if (state.to) p.set('to', state.to);
  p.set('date', state.date);
  if (state.trip && state.end) p.set('end', state.end);
  if (state.trip && state.dayTrips) p.set('day', '1');
  if (state.allStops) p.set('small', '1');
  const dt = Object.entries(state.dt).filter(([, v]) => v > 0);
  if (state.trip && dt.length) p.set('dt', dt.map(([k, v]) => `${k}:${v}`).join(','));
  const pins = Object.entries(state.pins);
  if (state.trip && pins.length) p.set('train', pins.map(([k, id]) => `${k}~${id}`).join(','));
  if (state.mode === 'arr' && !state.trip) p.set('mode', 'arr');
  if (state.info) p.set('view', 'status');
  const url = `${location.pathname}?${p.toString().replace(/%2C/g, ',').replace(/%3A/g, ':').replace(/%7E/g, '~')}`;
  if (push) history.pushState(null, '', url);
  else history.replaceState(null, '', url);
  // keep language links pointing at the same view
  document.querySelectorAll<HTMLAnchorElement>('.lang a').forEach((a) => {
    a.search = p.toString();
  });
}

function defaultDate() {
  // the coming Saturday, at least two days out
  const today = toDate(isoOf(new Date()));
  let d = new Date(today.getTime() + 2 * dayMs);
  while (d.getUTCDay() !== 6) d = new Date(d.getTime() + dayMs);
  const i = Math.max(1, Math.min(meta.days - 2, dayIndex(isoOf(d))));
  return isoOf(dateAt(i));
}

// ---------- map ----------
type ClickHandler = (id: string, lngLat: [number, number]) => void;
let onCityClick: ClickHandler = () => {};

function initMap() {
  map = new maplibregl.Map({
    container: 'map',
    style: {
      version: 8,
      sources: {
        land: { type: 'geojson', data: `${DATA}countries.geojson` },
        cities: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
        routes: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      },
      layers: [
        { id: 'sea', type: 'background', paint: { 'background-color': '#DDE5EC' } },
        { id: 'land', type: 'fill', source: 'land', paint: { 'fill-color': '#EFEFEA' } },
        { id: 'borders', type: 'line', source: 'land', paint: { 'line-color': '#FFFFFF', 'line-width': 1 } },
        {
          id: 'routes',
          type: 'line',
          source: 'routes',
          filter: ['!=', ['get', 'dashed'], true],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': ['get', 'color'],
            'line-width': ['case', ['boolean', ['feature-state', 'hover'], false], 5, ['get', 'width']],
            'line-opacity': ['get', 'opacity'],
          },
        },
        {
          id: 'routes-dashed',
          type: 'line',
          source: 'routes',
          filter: ['==', ['get', 'dashed'], true],
          paint: { 'line-color': ['get', 'color'], 'line-width': ['get', 'width'], 'line-opacity': ['get', 'opacity'], 'line-dasharray': [2, 2] },
        },
        {
          id: 'cities',
          type: 'circle',
          source: 'cities',
          paint: {
            'circle-color': ['get', 'color'],
            'circle-radius': ['get', 'r'],
            'circle-stroke-color': ['coalesce', ['get', 'stroke'], '#FFFFFF'],
            'circle-stroke-width': ['case', ['boolean', ['feature-state', 'hover'], false], 2.5, ['coalesce', ['get', 'sw'], 1]],
            'circle-opacity': ['get', 'opacity'],
          },
        },
      ],
    },
    bounds: [[-11, 35], [32, 63]],
    fitBoundsOptions: { padding: 20 },
    attributionControl: { compact: true, customAttribution: 'Natural Earth · Open Night Train Database (ODbL)' },
    dragRotate: false,
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  map.touchZoomRotate.disableRotation();

  const hover = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 8, className: 'hover-pop' });
  let hoverId: string | number | undefined;
  const clearHover = () => {
    if (hoverId === undefined) return;
    map.getCanvas().style.cursor = '';
    map.setFeatureState({ source: 'cities', id: hoverId }, { hover: false });
    hoverId = undefined;
    hover.remove();
    highlightRow(null);
  };
  map.on('mousemove', (e) => {
    const c = cityAt(e.point, false);
    if (!c) return clearHover();
    map.getCanvas().style.cursor = 'pointer';
    if (c.fid === hoverId) return;
    if (hoverId !== undefined) map.setFeatureState({ source: 'cities', id: hoverId }, { hover: false });
    hoverId = c.fid;
    map.setFeatureState({ source: 'cities', id: hoverId }, { hover: true });
    if (!labelShown.has(c.id)) hover.setLngLat(c.lngLat).setHTML(c.label).addTo(map);
    else hover.remove();
    highlightRow(c.id);
  });
  map.on('mouseout', clearHover);
  map.on('dragstart', clearHover);
  map.on('click', (e) => {
    const ev = e.originalEvent as PointerEvent;
    const touch = ev.pointerType === 'touch' || ev.pointerType === 'pen' || matchMedia('(pointer: coarse)').matches;
    const c = cityAt(e.point, touch);
    if (!c) return;
    hover.remove();
    onCityClick(c.id, c.lngLat);
  });
  map.on('move', scheduleLabels);
  map.on('resize', scheduleLabels);
}

let actionPopup: maplibregl.Popup | null = null;
// A small card next to a city on the map with a few buttons.
function cityCard(id: string, lngLat: [number, number], body: string, actions: { label: string; run: () => void; primary?: boolean }[]) {
  actionPopup?.remove();
  const el = document.createElement('div');
  el.className = 'city-card';
  el.innerHTML = `<div class="cc-name">${esc(cityName(id))}</div>${body ? `<div class="cc-body">${body}</div>` : ''}<div class="cc-actions"></div>`;
  const box = el.querySelector('.cc-actions')!;
  for (const a of actions) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = a.primary ? 'btn' : 'btn secondary';
    b.textContent = a.label;
    b.addEventListener('click', () => {
      actionPopup?.remove();
      a.run();
    });
    box.appendChild(b);
  }
  actionPopup = new maplibregl.Popup({ closeButton: true, closeOnClick: true, offset: 10, maxWidth: '260px', className: 'action-pop' })
    .setLngLat(lngLat)
    .setDOMContent(el)
    .addTo(map);
  (box.querySelector('button') as HTMLButtonElement | null)?.focus();
}

function defaultCard(id: string, lngLat: [number, number], body = '') {
  cityCard(id, lngLat, body, [
    { label: t('pop.from'), run: () => go({ from: id, to: state.to === id ? null : state.to, trip: null }), primary: true },
    { label: t('pop.to'), run: () => go({ to: id, from: state.from === id ? null : state.from, trip: null }) },
    { label: t('pop.trip'), run: () => startTrip([{ city: id, lo: 0, hi: 0 }]) },
  ]);
}

let currentDestinations = new Set<string>();

// ---------- which city is under the pointer ----------
// The dots are small (2–5 px), so the reach is much larger than the dot: 14 px with a mouse, 22 px
// with a finger. A pointer right on the dot of a named city picks it; otherwise a city's name label picks that city;
// otherwise the nearest dot within reach wins (not the one drawn on top).
const REACH_MOUSE = 14, REACH_TOUCH = 22;
const featureByCity = new Map<string, GeoJSON.Feature>();
type CityHit = { fid: number; id: string; lngLat: [number, number]; label: string };
function cityAt(pt: maplibregl.Point, touch: boolean): CityHit | null {
  if (!map.getLayer('cities')) return null;
  const reach = touch ? REACH_TOUCH : REACH_MOUSE;
  const pad = reach + 6;
  const found = map.queryRenderedFeatures([[pt.x - pad, pt.y - pad], [pt.x + pad, pt.y + pad]], { layers: ['cities'] });
  // 1) right on a dot, 2) on a name label, 3) the nearest dot within reach
  let best: GeoJSON.Feature | null = null, bestD = Infinity, direct = false;
  for (const f of found) {
    const q = map.project((f.geometry as GeoJSON.Point).coordinates as [number, number]);
    const d = Math.hypot(q.x - pt.x, q.y - pt.y);
    const r = Number(f.properties?.r) || 0;
    if (d > Math.max(reach, r + 8) || d >= bestD) continue;
    best = f; bestD = d;
    // a name can be drawn over the dot of a city whose own name isn't shown; then the name wins
    direct = d <= r + 3 && labelShown.has(f.properties?.id);
  }
  if (!direct) {
    for (const [id, [x0, y0, x1, y1]] of labelBoxes)
      if (pt.x >= x0 && pt.x <= x1 && pt.y >= y0 && pt.y <= y1 && featureByCity.has(id)) { best = featureByCity.get(id)!; break; }
  }
  if (!best) return null;
  return { fid: best.id as number, id: best.properties!.id, lngLat: (best.geometry as GeoJSON.Point).coordinates as [number, number], label: best.properties!.label };
}

function cityFeature(c: City, props: Record<string, unknown>, i: number): GeoJSON.Feature {
  return {
    type: 'Feature',
    id: i,
    geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
    properties: { id: c.id, label: esc(cityName(c.id)), ...props },
  };
}

function setMapData(cityFeatures: GeoJSON.Feature[], routeFeatures: GeoJSON.Feature[]) {
  featureByCity.clear();
  for (const f of cityFeatures) featureByCity.set(f.properties!.id, f);
  const apply = () => {
    (map.getSource('cities') as GeoJSONSource).setData({ type: 'FeatureCollection', features: cityFeatures });
    (map.getSource('routes') as GeoJSONSource).setData({ type: 'FeatureCollection', features: routeFeatures });
    scheduleLabels();
  };
  if (map.isStyleLoaded()) apply();
  else map.once('load', apply);
}

function fit(coords: [number, number][]) {
  if (!coords.length) return;
  const b = coords.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
  const mobile = matchMedia('(max-width: 760px)').matches;
  map.fitBounds(b as LngLatBoundsLike, { padding: mobile ? 40 : { top: 60, bottom: 70, left: 60, right: 60 }, maxZoom: 7, duration: 700 });
}

function highlightRow(id: string | null) {
  document.querySelectorAll('.dest.hover').forEach((el) => el.classList.remove('hover'));
  if (id) document.querySelector(`.dest[data-id="${CSS.escape(id)}"]`)?.classList.add('hover');
}

// ---------- city names on the map ----------
// Three layers: hubs always, the cities that matter in the current view, everything else when zoomed in.
// Drawn as HTML over the map (no font server needed) with a simple greedy collision test.
type Label = { id: string; prio: number; kind: 'stop' | 'main' | 'hub' | 'minor' | 'bg'; num?: number };
let labels: Label[] = [];
const labelEls = new Map<string, HTMLElement>();
const labelShown = new Set<string>();
// where each shown name is drawn (map pixels), so a click on the name picks the city
const labelBoxes = new Map<string, [number, number, number, number]>();
let labelFrame = 0;

function setLabels(list: Label[]) {
  labels = list;
  scheduleLabels();
}
function scheduleLabels() {
  if (!labelFrame) labelFrame = requestAnimationFrame(placeLabels);
}
function placeLabels() {
  labelFrame = 0;
  if (!map) return;
  let layer = document.getElementById('labels');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'labels';
    layer.className = 'labels';
    layer.setAttribute('aria-hidden', 'true');
    map.getContainer().appendChild(layer);
  }
  const zoom = map.getZoom();
  const all: Label[] = [...labels];
  const have = new Set(all.map((l) => l.id));
  // everything else gets a name once you zoom in
  if (zoom >= 5.5 && state.allStops) for (const c of cities) if (onMap(c) && !have.has(c.id)) all.push({ id: c.id, prio: 5000 - c.dest, kind: 'minor' });
  all.sort((a, b) => a.prio - b.prio);
  const W = map.getContainer().clientWidth, H = map.getContainer().clientHeight;
  const boxes: [number, number, number, number][] = [];
  const used = new Set<string>();
  labelShown.clear();
  labelBoxes.clear();
  for (const l of all) {
    const c = cityById.get(l.id);
    if (!c) continue;
    const p = map.project([c.lon, c.lat]);
    if (p.x < -50 || p.y < -20 || p.x > W + 50 || p.y > H + 20) continue;
    let el = labelEls.get(l.id);
    if (!el) {
      el = document.createElement('span');
      el.textContent = cityName(l.id);
      labelEls.set(l.id, el);
    }
    if (!el.isConnected) layer.appendChild(el);
    el.className = `lbl k-${l.kind}`;
    const w = el.offsetWidth || cityName(l.id).length * 7, h = 16;
    const off = l.kind === 'stop' ? 12 : 7;
    // try above, right, below, left (users prefer labels above the point)
    const tries: [number, number][] = [[p.x - w / 2, p.y - off - h], [p.x + off, p.y - h / 2], [p.x - w / 2, p.y + off - 2], [p.x - off - w, p.y - h / 2]];
    let x = 0, y = 0, box: [number, number, number, number] = [0, 0, 0, 0], hit = true;
    for (const [tx, ty] of tries) {
      x = tx; y = ty; box = [x - 2, y - 1, x + w + 2, y + h + 1];
      hit = boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
      if (!hit) break;
    }
    if (hit && l.kind !== 'stop') continue;
    boxes.push([p.x - 6, p.y - 6, p.x + 6, p.y + 6]);
    boxes.push(box);
    el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    used.add(l.id);
    labelShown.add(l.id);
    labelBoxes.set(l.id, [x - 3, y - 2, x + w + 3, y + h + 2]);
  }
  // numbered pins for trip stops
  for (const l of labels)
    if (l.num) {
      const key = `#${l.num}`;
      const c = cityById.get(l.id)!;
      let el = labelEls.get(key);
      if (!el) {
        el = document.createElement('span');
        el.className = 'pin-num';
        labelEls.set(key, el);
      }
      el.textContent = String(l.num);
      if (!el.isConnected) layer.appendChild(el);
      const p = map.project([c.lon, c.lat]);
      el.style.transform = `translate(${Math.round(p.x - 9)}px, ${Math.round(p.y - 9)}px)`;
      used.add(key);
    }
  for (const [k, el] of labelEls) if (!used.has(k) && el.isConnected) el.remove();
}

const hubLabels = (skip: Set<string>, base = 2000): Label[] =>
  cfg.hubs.filter((id) => cityById.get(id)?.dest && !skip.has(id)).map((id, i) => ({ id, prio: base + i, kind: 'hub' as const }));

// ---------- legend ----------
// An item with `toggle` is a button that turns that layer on or off (pressed = shown).
type LegendItem = [string, string] | [string, string, { pressed: boolean; onToggle: () => void }];
function setLegend(items: LegendItem[]) {
  const el = $('#legend');
  el.innerHTML = items
    .map(([color, text, tg], i) =>
      tg
        ? `<button type="button" class="legend-toggle" data-i="${i}" aria-pressed="${tg.pressed}"><i class="dot${tg.pressed ? '' : ' off'}" style="--c:${color};background:${tg.pressed ? color : 'transparent'}"></i>${esc(text)}</button>`
        : `<span><i class="dot" style="background:${color}"></i>${esc(text)}</span>`
    )
    .join('');
  el.querySelectorAll<HTMLButtonElement>('.legend-toggle').forEach((b) => {
    const tg = items[+b.dataset.i!][2];
    if (tg) b.onclick = tg.onToggle;
  });
  if (items.some((x) => x[2])) el.removeAttribute('aria-hidden');
  else el.setAttribute('aria-hidden', 'true');
  el.hidden = !items.length;
}
const catLegend = (extra: LegendItem[] = []) =>
  setLegend([...(['before', 'on', 'after'] as Category[]).map((c) => [COLORS[c], t((state.mode === 'arr' ? 'legend.' : 'legendDep.') + c)] as LegendItem), ...extra]);
const catText = (c: Category) => t((state.mode === 'arr' ? 'legend.' : 'legendDep.') + c);

// ---------- toast with undo ----------
let toastTimer = 0;
function toast(text: string, undo?: () => void) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(text)}</span>${undo ? `<button type="button">${esc(t('trip.undo'))}</button>` : ''}`;
  el.hidden = false;
  el.querySelector('button')?.addEventListener('click', () => {
    el.hidden = true;
    undo?.();
  });
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.hidden = true), 7000);
}

// ---------- views ----------
const view = () => $('#view');

// Short notice on the front page while part of the next timetable year is a guess
function introNotice() {
  const tt = meta.timetable;
  if (!tt || !tt.nextFrom || tt.publishedNext >= tt.active) return '';
  const today = isoOf(new Date());
  const key = today < tt.nextFrom ? 'status.notice.before' : 'status.notice.after';
  return `<div class="warn">${esc(t(key, { next: tt.next, from: longDate(tt.nextFrom), cur: tt.current }))} <a href="?view=status" class="to-status">${esc(t('status.link'))}</a></div>`;
}
function renderIntro() {
  currentDestinations = new Set();
  const ops = new Set(Object.values(trips).flatMap((x) => x.agency.split('/')));
  view().innerHTML = `
    <h2>${esc(t('intro.title'))}</h2>
    <p class="muted">${esc(t('intro.body'))}</p>
    <p class="small muted">${esc(t('intro.stats', { cities: cities.filter((c) => c.dest).length, trains: Object.keys(trips).length, operators: ops.size }))}</p>
    ${introNotice()}
    <div class="plan-box">
      <h3>${esc(t('plan.title'))}</h3>
      <p class="small muted">${esc(t('plan.body'))}</p>
      <button type="button" class="btn" id="plan-btn">${esc(t('plan.start'))}</button>
    </div>
    <h3>${cfg.locale === 'da' ? 'Populære startbyer' : 'Popular starting points'}</h3>
    <ul class="dest-list">${cfg.hubs
      .filter((id) => cityById.get(id)?.dest)
      .slice(0, 12)
      .map(
        (id) => `<li><button class="dest" data-id="${id}"><span class="dot" style="background:var(--accent)"></span>
        <span><span class="name">${esc(cityName(id))}</span><br><span class="sub">${esc(t('dest.count', { n: cityById.get(id)!.dest }))}</span></span><span></span></button></li>`
      )
      .join('')}</ul>`;
  view().querySelectorAll<HTMLButtonElement>('.dest').forEach((b) => b.addEventListener('click', () => go({ from: b.dataset.id!, to: null })));
  $('#plan-btn').addEventListener('click', () => {
    let home: string | null = null;
    try { home = localStorage.getItem('sa.home'); } catch {}
    if (home && cityById.has(home)) return startPlan(home);
    // no home city yet: ask for it in the From field
    wantPlan = true;
    const from = $<HTMLInputElement>('#city-input');
    from.placeholder = t('plan.askHome');
    from.focus();
    toast(t('plan.askHome'));
  });

  introMap();
}
// Cities drawn on the overview map: those with night trains, plus the start cities without one of their own
// (Aarhus, Aalborg, Odense, Kolding: daycities.json), which reach the night trains by day train
const onMap = (c: City) => c.dest > 0 || cfg.daycities.some((d) => d.id === c.id);

// all cities with night trains and the day-train start cities, main hubs larger (front page and status page)
function introMap() {
  setMapData(
    cities
      .filter((c) => onMap(c) && major(c.id))
      .sort((a, b) => Number(HUB_RANK.has(a.id)) - Number(HUB_RANK.has(b.id)))
      .map((c, i) => HUB_RANK.has(c.id)
        ? cityFeature(c, { color: COLORS.accent, r: 5, opacity: 1 }, i)
        : cfg.portStarts.includes(c.id)
        ? cityFeature(c, { color: COLORS.accent, r: 3.5, opacity: 0.9 }, i)
        : cityFeature(c, { color: '#5B6B80', r: 2.2, opacity: 0.55, sw: 0 }, i)),
    []
  );
  setLabels(hubLabels(new Set(), 0));
  setLegend(smallLegend(cities.filter((c) => onMap(c) && !MAJOR.has(c.id)).length));
  onCityClick = (id, ll) => defaultCard(id, ll);
  fit([[-11, 35], [32, 63]]);
}


// ---------- days with trains around the chosen date ----------
// Does this train give a night's sleep to `dest` on `day`? (mode dep: leaves that day; arr: arrives that day)
const runsFor = (dep: Departure, dest: Dest, day: number, mode: Mode = state.mode) => {
  const s = dep.days[mode === 'arr' ? day - dest.plus : day];
  return !!s && RUNS.has(s);
};
const countFrom = (deps: Departure[], day: number) => {
  const set = new Set<string>();
  for (const dep of deps) for (const d of dep.dest) if (d.sleep && runsFor(dep, d, day)) set.add(d.city);
  return set.size;
};
const countTo = (arrs: Departure[], to: string, day: number) => {
  const set = new Set<string>();
  for (const a of arrs) if (a.from && a.dest.some((d) => d.city === to && d.sleep && runsFor(a, d, day))) set.add(a.from);
  return set.size;
};
const countRoute = (deps: Departure[], to: string, day: number) => {
  const set = new Set<string>();
  for (const dep of deps) for (const d of dep.dest) if (d.city === to && runsFor(dep, d, day)) set.add(dep.trip);
  return set.size;
};
// Nearest days with something, before and after the ±1-day window around `target`
function nearestDays(count: (d: number) => number, target: number, limit = meta.days) {
  let before: { day: number; n: number } | null = null, after: { day: number; n: number } | null = null;
  for (let d = target - 2; d >= Math.max(0, target - limit); d--) { const n = count(d); if (n) { before = { day: d, n }; break; } }
  for (let d = target + 2; d < Math.min(meta.days, target + limit); d++) { const n = count(d); if (n) { after = { day: d, n }; break; } }
  return { before, after };
}
const STRIP_HALF = 7;
async function renderStrip(count: ((d: number) => number | Promise<number>) | null, works?: (d: number) => boolean) {
  const box = $<HTMLDivElement>('#daystrip');
  if (!count) { box.hidden = true; box.innerHTML = ''; return; }
  const target = dayIndex(state.date);
  const days = Array.from({ length: STRIP_HALF * 2 + 1 }, (_, k) => target - STRIP_HALF + k);
  const counts = await Promise.all(days.map((d) => (d < 0 || d >= meta.days ? 0 : count(d))));
  const wds = weekdays();
  box.innerHTML = days
    .map((d, k) => {
      const date = dateAt(d), n = counts[k];
      const w = !!works && d >= 0 && d < meta.days && works(d);
      const label = `${fmtDate(date, { weekday: 'long', day: 'numeric', month: 'long' })}: ${n ? t('strip.n', { n }) : t('strip.none')}${w ? ` · ${t('strip.works')}` : ''}`;
      return `<button type="button" class="day${d === target ? ' sel' : ''}${n ? ' has' : ''}${w ? ' works' : ''}" data-day="${d}" ${d < 0 || d >= meta.days ? 'disabled' : ''} aria-label="${esc(label)}" title="${esc(label)}" aria-pressed="${d === target}"><span>${esc(wds[(date.getUTCDay() + 6) % 7].slice(0, 1).toUpperCase())}</span><b>${date.getUTCDate()}</b><i></i></button>`;
    })
    .join('') + (works && days.some((d) => d >= 0 && d < meta.days && works(d)) ? `<p class="strip-note">${esc(t('strip.worksNote'))}</p>` : '');
  box.hidden = false;
  box.querySelectorAll<HTMLButtonElement>('button.day').forEach((b) =>
    b.addEventListener('click', () => {
      state.date = isoOf(dateAt(+b.dataset.day!));
      go({});
    })
  );
}
// Why nothing runs for a long time: hand-checked status first, then the data's own note
function longGapReason(deps: Departure[], match: (dep: Departure) => boolean) {
  for (const dep of deps) {
    if (!match(dep)) continue;
    const st = cfg.status[dep.trip];
    if (st) return `${st[cfg.locale as 'da'] ?? st.en} <a href="${esc(st.source)}" target="_blank" rel="noopener">${esc(t('conn.source'))} ↗</a> <span class="muted">(${esc(t('conn.checked', { date: st.checked }))})</span>`;
  }
  for (const dep of deps) {
    if (!match(dep)) continue;
    const note = trips[dep.trip]?.note;
    if (dep.days.includes('S') && note) return `${esc(trips[dep.trip].train)}: ${esc(note)}`;
  }
  return '';
}
function nearestBox(near: ReturnType<typeof nearestDays>, unit: string, reason: string) {
  const btn = (x: { day: number; n: number }, dir: 'b' | 'a') =>
    `<button class="btn secondary near" type="button" data-day="${x.day}">${dir === 'b' ? '← ' : ''}${esc(shortDate(x.day))} · ${esc(t(unit, { n: x.n }))}${dir === 'a' ? ' →' : ''}</button>`;
  const far = (x: { day: number } | null) => !x || Math.abs(x.day - dayIndex(state.date)) > 30;
  const head = `<strong>${esc(t('near.none', { date: shortDate(dayIndex(state.date)) }))}</strong>`;
  let body = '';
  if (near.before && !far(near.before)) body += btn(near.before, 'b');
  if (near.after && !far(near.after)) body += btn(near.after, 'a');
  if (!body && near.after) body = `<p class="small">${esc(t('near.next', { date: fmtDate(dateAt(near.after.day), { day: 'numeric', month: 'long', year: 'numeric' }) }))}</p>${btn(near.after, 'a')}`;
  if (!body && near.before) body = btn(near.before, 'b');
  if (!near.before && !near.after) body = `<p class="small">${esc(t('near.never'))}</p>`;
  return `<div class="nearest">${head}<div class="near-btns">${body}</div>${reason ? `<p class="small">${reason}</p>` : ''}</div>`;
}
function wireNearest() {
  view().querySelectorAll<HTMLButtonElement>('button.near').forEach((b) =>
    b.addEventListener('click', () => {
      state.date = isoOf(dateAt(+b.dataset.day!));
      go({});
    })
  );
}
// "Next time" text for a destination with no train near the date
function nextText(deps: Departure[], city: string, target: number) {
  let next = -1;
  for (let d = target + 2; d < meta.days && next < 0; d++) for (const dep of deps) for (const x of dep.dest) if (x.city === city && x.sleep && runsFor(dep, x, d)) next = d;
  const dep = deps.find((dd) => dd.dest.some((x) => x.city === city && x.sleep));
  if (next < 0) {
    const st = dep && cfg.status[dep.trip];
    if (st?.resumes) return t('next.resumes', { date: fmtDate(new Date(st.resumes + 'T00:00:00Z'), { day: 'numeric', month: 'short', year: 'numeric' }) });
    return dep?.days.includes('S') ? t('status.S') : t('next.none');
  }
  if (dep) {
    const p = pattern(dep, next);
    if (p.seasonal && p.first >= 0 && next - target > 30) return t('next.season', { from: shortDate(p.first), to: shortDate(p.last) });
    if (!p.daily && !p.unknown) return t('next.days', { days: daysList(p.runs), date: shortDate(next) });
  }
  return t('next.date', { date: shortDate(next) });
}

// Day trains from a start city to the night-train hubs (Hamburg, Berlin, Malmö), and the night trains
// that leave each hub that evening after a day train arrives. Only for the cities in portStarts.
type Onward = { o: Option; via: number }; // the night train and the latest day train (departure minute) that leaves the change time
type Port = { leg: DayLeg; trains: DayTrip[]; onward: Onward[] };
async function portsFrom(from: string, day: number): Promise<Port[]> {
  if (!cfg.portStarts.includes(from) || day < 0 || day >= meta.days) return [];
  const out: Port[] = [];
  // only the hubs (src/data/hubs.json): an imported timetable also has every station on the way (Padborg, Lund)
  const legs = dayLegsFrom(from).filter((l) => cfg.hubs.includes(l.to));
  await Promise.all(legs.map((l) => departuresFrom(l.to)));
  for (const leg of legs) {
    const deps = await departuresFrom(leg.to);
    if (!deps.length) continue;
    const trains = dayTrains(leg, day).filter((x) => x.arr < 24 * 60);
    if (!trains.length) continue;
    const change = changeFor(leg);
    const best = new Map<string, Onward>();
    for (const dep of deps)
      for (const dest of dep.dest) {
        if (!dest.sleep || dest.city === from || !runsFor(dep, dest, day, 'dep')) continue;
        const ok = trains.filter((x) => x.arr + change <= minutesOf(dep.time));
        if (!ok.length) continue;
        const o: Option = { dep, dest, depDay: day, status: dep.days[day], cat: 'on' };
        const prev = best.get(dest.city);
        // same train: board where the day train arrives (Hamburg Hbf), else where it first calls; else the quickest train
        const better = !prev || (prev.o.dep.trip === dep.trip
          ? (dep.station === leg.toStation) !== (prev.o.dep.station === leg.toStation) ? dep.station === leg.toStation : dep.idx < prev.o.dep.idx
          : dest.min < prev.o.dest.min);
        if (better) best.set(dest.city, { o, via: ok[ok.length - 1].dep });
      }
    const onward = [...best.values()].sort((a, b) => importance(b.o.dest.city) - importance(a.o.dest.city));
    out.push({ leg, trains, onward });
  }
  // one card per hub: an imported timetable can have several legs to one city (Hamburg Hbf and Altona, DSB and
  // Snälltåget); their trains and onward night trains are shown together, the leg with most trains names the card
  const byCity = new Map<string, Port>();
  for (const p of out) {
    const q = byCity.get(p.leg.to);
    if (!q) { byCity.set(p.leg.to, p); continue; }
    const onward = new Map(q.onward.map((x) => [x.o.dest.city, x]));
    for (const x of p.onward) { const y = onward.get(x.o.dest.city); if (!y || x.via > y.via) onward.set(x.o.dest.city, x); }
    byCity.set(p.leg.to, {
      leg: p.trains.length > q.trains.length ? p.leg : q.leg,
      // the same departure in two legs (to Altona on some dates, to Hbf on others): the earliest arrival
      trains: [...q.trains, ...p.trains].sort((a, b) => a.dep - b.dep || a.arr - b.arr).filter((x, i, all) => !i || all[i - 1].dep !== x.dep),
      onward: [...onward.values()].sort((a, b) => importance(b.o.dest.city) - importance(a.o.dest.city)),
    });
  }
  return [...byCity.values()].sort((a, b) => b.onward.length - a.onward.length);
}
function portsHtml(from: string, ports: Port[], day: number) {
  if (!ports.length) return '';
  const card = (p: Port) => {
    const durs = p.trains.map((x) => x.arr - x.dep);
    const lo = Math.min(...durs), hi = Math.max(...durs);
    const dur = lo === hi ? fmtDuration(lo) : `${fmtDuration(lo)}–${fmtDuration(hi)}`;
    const times = p.trains.length <= 8 && !p.trains[0].approx
      ? p.trains.map((x) => hhmm(x.dep)).join(' · ')
      : t('ports.every', { first: hhmm(p.trains[0].dep), last: hhmm(p.trains[p.trains.length - 1].dep), n: p.leg.every ?? 60 });
    const w = worksOn(p.leg, day);
    const guess = dayLegGuess(p.leg, day);
    const chips = p.onward.slice(0, 12).map(({ o, via }) =>
      `<button type="button" class="pchip" data-id="${esc(o.dest.city)}" title="${esc(t('ports.chipTitle', { train: trips[o.dep.trip]?.train ?? '', dep: o.dep.time, day: hhmm(via) }))}"><b>${esc(cityName(o.dest.city))}</b> <span>${esc(o.dep.time)}</span></button>`).join('');
    return `<article class="port" data-port="${esc(p.leg.to)}">
      <div class="port-head"><span class="name">${esc(cityName(p.leg.to))}</span><span class="small muted">${esc(p.leg.every && p.leg.every <= 30 ? t('ports.frequent', { n: p.leg.every }) : t(p.trains.length === 1 ? 'ports.trains1' : 'ports.trains', { n: p.trains.length }))} · ${esc(dur)}</span></div>
      <div class="small">${esc(t('ports.dep', { city: cityName(from) }))} <b class="tnum">${esc(times)}</b>${guess ? ` <span class="badge warnb">${esc(t('guess.short'))}</span>` : ''}</div>
      ${p.trains.some((x) => x.train.includes(' + ')) ? `<div class="small muted">${esc(t('ports.change'))}</div>` : ''}
      ${w ? `<div class="small warn">${esc((cfg.locale === 'da' && w.da) || w.en)} <a href="${esc(w.source)}" target="_blank" rel="noopener">${esc(t('conn.source'))} ↗</a></div>` : ''}
      ${p.onward.length ? `<div class="small" style="margin-top:6px">${esc(t('ports.onward', { n: p.onward.length }))}</div><div class="pchips">${chips}</div>${p.onward.length > 12 ? `<div class="small muted">${esc(t('ports.more', { n: p.onward.length - 12 }))}</div>` : ''}` : `<div class="small muted">${esc(t('ports.none'))}</div>`}
    </article>`;
  };
  return `<h3>${esc(t('ports.head'))}</h3><p class="small muted">${esc(t('ports.hint'))}</p>${ports.map(card).join('')}`;
}

async function renderFrom(from: string, refit = true) {
  const deps = await departuresFrom(from);
  const target = dayIndex(state.date);
  const allRows = bestPerDestination(deps, target);
  currentDestinations = new Set(allRows.map((r) => r.city));
  // smaller stations only when turned on (state.allStops), so the list and map show the places people travel to
  const rows = allRows.filter((r) => major(r.city));
  const smallN = allRows.filter((r) => !MAJOR.has(r.city) && r.sleep).length;
  // main list: places you can sleep your way to; the rest (arrives mid-night, short hops) folded away
  const withTrain = rows.filter((r) => r.best && r.sleep);
  const notNear = rows.filter((r) => !r.best && r.sleep);
  const without = rows.filter((r) => !r.sleep);
  const fromCity = cityById.get(from)!;
  const ports = await portsFrom(from, target);
  const near = withTrain.length || ports.length ? null : nearestDays((d) => countFrom(deps, d), target);

  const row = (r: (typeof rows)[number]) => {
    const o = r.best;
    const right = o
      ? `${esc(o.dep.time)} → ${esc(o.dest.time)}${o.dest.plus ? `<span class="plus">+${o.dest.plus}</span>` : ''}<small>${esc(t('dest.departs', { date: shortDate(o.depDay) }))} · ${esc(trips[o.dep.trip]?.train ?? '')}${o.status === 'E' ? ` · <span class="guess">${esc(t('guess.short'))}</span>` : ''}</small>`
      : '';
    return `<li><button class="dest" data-id="${r.city}">
      <span class="dot ${o ? o.cat : ''}" aria-label="${o ? esc(catText(o.cat)) : esc(t('legend.none'))}"></span>
      <span><span class="name">${esc(cityName(r.city))}</span><br><span class="sub">${o ? esc(fmtDuration(o.dest.min)) : r.sleep ? esc(nextText(deps, r.city, target)) : esc(t('legend.none'))}</span>${stationFlags(o)}</span>
      <span class="time">${right}</span></button></li>`;
  };

  view().innerHTML = `
    <button class="back" type="button">← ${esc(t('back'))}</button>
    <h2>${esc(cityName(from))}</h2>
    <p class="muted small">${esc(rows.length || !ports.length ? t('dest.count', { n: rows.filter((r) => r.sleep).length }) : t('ports.noNight', { city: cityName(from) }))} · ${esc(t(state.mode === 'arr' ? 'date.hint' : 'date.hintDep'))}</p>
    <button class="btn secondary wide" type="button" id="build-trip">＋ ${esc(t('from.buildTrip'))}</button>
    ${withTrain.some((r) => r.best?.status === 'E') || ports.some((p) => p.onward.some((x) => x.o.status === 'E')) ? guessWarn() : ''}
    ${withTrain.length ? `${ports.length ? `<h3>${esc(t('ports.directHead'))}</h3>` : ''}<ul class="dest-list">${withTrain.map(row).join('')}</ul>` : near ? nearestBox(near, 'near.unit.from', longGapReason(deps, (d) => d.dest.some((x) => x.sleep))) : ''}
    ${smallToggle(smallN)}
    ${portsHtml(from, ports, target)}
    ${notNear.length ? `<h3>${esc(t('next.head'))}</h3><ul class="dest-list">${notNear.map(row).join('')}</ul>` : ''}
    ${without.length ? `<details><summary class="small muted" style="margin-top:14px;cursor:pointer">${esc(t('dest.showAllNight'))} (${without.length})</summary><ul class="dest-list">${without.map(row).join('')}</ul></details>` : ''}`;
  wireNearest();
  wireSmall();
  view().querySelector('.back')!.addEventListener('click', () => go({ from: null, to: null }));
  view().querySelector('#build-trip')!.addEventListener('click', () => startTrip([{ city: from, lo: 0, hi: 0 }]));
  view().querySelectorAll<HTMLButtonElement>('.pchip').forEach((b) => b.addEventListener('click', () => go({ to: b.dataset.id! })));
  view().querySelectorAll<HTMLButtonElement>('.dest').forEach((b) => {
    b.addEventListener('click', () => go({ to: b.dataset.id! }));
    b.addEventListener('mouseenter', () => hoverRoute(b.dataset.id!));
    b.addEventListener('mouseleave', () => hoverRoute(null));
  });

  // map: start city, destinations coloured by day, routes along the train's stops
  const feats: GeoJSON.Feature[] = [];
  const routes: GeoJSON.Feature[] = [];
  let i = 0;
  const coords: [number, number][] = [[fromCity.lon, fromCity.lat]];
  const lbl: Label[] = [{ id: from, prio: 0, kind: 'stop' }];
  for (const r of rows) {
    const c = cityById.get(r.city);
    if (!c) continue;
    const main = !!(r.best && r.sleep);
    const color = main ? COLORS[r.best!.cat] : COLORS.none;
    feats.push(cityFeature(c, { color, r: main ? 5 : 3, opacity: main ? 1 : 0.55 }, i++));
    if (main) {
      coords.push([c.lon, c.lat]);
      lbl.push({ id: r.city, prio: 1000 - importance(r.city) / 2, kind: 'main' });
    }
    if (!main && r.sleep) {
      const dep = deps.find((d) => d.dest.some((x) => x.city === r.city && x.sleep));
      const dest = dep?.dest.find((x) => x.city === r.city);
      if (dep && dest) {
        routes.push({ type: 'Feature', id: routes.length, geometry: { type: 'LineString', coordinates: pathOf({ dep, dest, depDay: target, status: '-', cat: 'on' }) }, properties: { color: COLORS.none, width: 1.4, opacity: 0.8, dashed: true, city: r.city } });
        if (!withTrain.length) coords.push([c.lon, c.lat]);
      }
    }
    if (main && r.best)
      routes.push({
        type: 'Feature',
        id: routes.length,
        geometry: { type: 'LineString', coordinates: pathOf(r.best, true) },
        properties: { color, width: 2.2, opacity: 0.75, city: r.city },
      });
  }
  // second layer: dashed grey day trains to the hubs, night trains onwards from them in green
  const portIds = new Set(ports.map((p) => p.leg.to));
  for (const p of ports) {
    const hub = cityById.get(p.leg.to);
    if (!hub) continue;
    routes.push({ type: 'Feature', id: routes.length, geometry: { type: 'LineString', coordinates: [[fromCity.lon, fromCity.lat], [hub.lon, hub.lat]] }, properties: { color: COLORS.day, width: 2.4, opacity: 0.9, dashed: true, city: hub.id } });
    coords.push([hub.lon, hub.lat]);
    for (const { o } of p.onward) {
      const c = cityById.get(o.dest.city);
      if (!c || !major(c.id) || currentDestinations.has(c.id) && withTrain.some((r) => r.city === c.id)) continue;
      routes.push({ type: 'Feature', id: routes.length, geometry: { type: 'LineString', coordinates: pathOf(o, true) }, properties: { color: COLORS.via, width: 1.6, opacity: 0.55, city: c.id } });
      if (!portIds.has(c.id)) feats.push(cityFeature(c, { color: COLORS.via, r: 4, opacity: 0.9 }, i++));
      coords.push([c.lon, c.lat]);
      if (!lbl.some((l) => l.id === c.id)) lbl.push({ id: c.id, prio: 1500 - importance(c.id) / 2, kind: 'main' });
      currentDestinations.add(c.id);
    }
  }
  for (const p of ports) {
    const hub = cityById.get(p.leg.to);
    if (!hub) continue;
    feats.push(cityFeature(hub, { color: '#FFFFFF', r: 6, opacity: 1, stroke: COLORS.accent, sw: 2 }, i++));
    lbl.push({ id: hub.id, prio: 1, kind: 'stop' });
  }
  feats.push(cityFeature(fromCity, { color: COLORS.accent, r: 8, opacity: 1 }, i++));
  routeIndex = new Map(routes.filter((f) => !f.properties!.dashed).map((f) => [f.properties!.city as string, f.id as number]));
  setMapData(feats, routes);
  setLabels([...lbl, ...hubLabels(new Set(lbl.map((l) => l.id))).map((l) => ({ ...l, kind: 'bg' as const }))]);
  if (ports.length)
    setLegend([
      ...(withTrain.length ? (['before', 'on', 'after'] as Category[]).map((c) => [COLORS[c], catText(c)] as [string, string]) : []),
      [COLORS.day, t('ports.legendDay')],
      [COLORS.via, t('ports.legendVia')],
      ...smallLegend(smallN),
    ]);
  else catLegend(smallLegend(smallN));
  const portLegs = ports.map((p) => p.leg);
  await renderStrip(
    async (d) => {
      const n = countFrom(deps, d);
      if (!ports.length) return n;
      const set = new Set<string>();
      for (const p of await portsFrom(from, d)) for (const x of p.onward) set.add(x.o.dest.city);
      return Math.max(n, set.size);
    },
    portLegs.length ? (d) => portLegs.some((l) => worksOn(l, d)) : undefined
  );
  onCityClick = (id, ll) => {
    if (id !== from && currentDestinations.has(id)) go({ to: id });
    else defaultCard(id, ll);
  };
  if (refit) fit(coords);
}

// Night trains that reach `to`, grouped by the city you board in.
async function renderTo(to: string, refit = true) {
  const arrivals = await arrivalsTo(to);
  const target = dayIndex(state.date);
  const byOrigin = new Map<string, Departure[]>();
  for (const a of arrivals) {
    if (!a.from) continue;
    if (!byOrigin.has(a.from)) byOrigin.set(a.from, []);
    byOrigin.get(a.from)!.push(a);
  }
  const allRows = [...byOrigin].map(([city, deps]) => {
    const all = optionsTo(deps, to, target);
    const best = all.find((o) => o.status !== 'S' && o.dest.sleep) ?? all.find((o) => o.status !== 'S') ?? null;
    return { city, best, sleep: deps.some((d) => d.dest[0].sleep) };
  });
  const rows = allRows.filter((r) => major(r.city));
  const smallN = allRows.filter((r) => !MAJOR.has(r.city) && r.sleep).length;
  rows.sort(
    (a, b) =>
      Number(!!b.best && b.sleep) - Number(!!a.best && a.sleep) ||
      (a.best && b.best ? CAT_RANK[a.best.cat] - CAT_RANK[b.best.cat] : 0) ||
      importance(b.city) - importance(a.city)
  );
  const main = rows.filter((r) => r.best && r.sleep);
  const notNear = rows.filter((r) => !r.best && r.sleep);
  const other = rows.filter((r) => !r.sleep);
  const near = main.length ? null : nearestDays((d) => countTo(arrivals, to, d), target);
  currentDestinations = new Set(allRows.map((r) => r.city));

  const row = (r: (typeof rows)[number]) => {
    const o = r.best;
    const right = o
      ? `${esc(o.dep.time)} → ${esc(o.dest.time)}${o.dest.plus ? `<span class="plus">+${o.dest.plus}</span>` : ''}<small>${esc(t('dest.departs', { date: shortDate(o.depDay) }))} · ${esc(trips[o.dep.trip]?.train ?? '')}${o.status === 'E' ? ` · <span class="guess">${esc(t('guess.short'))}</span>` : ''}</small>`
      : '';
    return `<li><button class="dest" data-id="${r.city}">
      <span class="dot ${o ? o.cat : ''}" aria-label="${o ? esc(catText(o.cat)) : esc(t('legend.none'))}"></span>
      <span><span class="name">${esc(cityName(r.city))}</span><br><span class="sub">${o ? esc(fmtDuration(o.dest.min)) : r.sleep ? esc(nextText(byOrigin.get(r.city)!, to, target)) : esc(t('legend.none'))}</span>${stationFlags(o)}</span>
      <span class="time">${right}</span></button></li>`;
  };
  view().innerHTML = `
    <button class="back" type="button">← ${esc(t('back'))}</button>
    <h2>${esc(t('to.title', { city: cityName(to) }))}</h2>
    <p class="muted small">${esc(t('to.count', { n: rows.filter((r) => r.sleep).length }))} · ${esc(t('to.hint'))}</p>
    ${main.some((r) => r.best?.status === 'E') ? guessWarn() : ''}
    ${main.length ? `<ul class="dest-list">${main.map(row).join('')}</ul>` : nearestBox(near!, 'near.unit.to', longGapReason(arrivals, (d) => d.dest.some((x) => x.city === to && x.sleep)))}
    ${smallToggle(smallN)}
    ${notNear.length ? `<h3>${esc(t('next.headTo'))}</h3><ul class="dest-list">${notNear.map(row).join('')}</ul>` : ''}
    ${other.length ? `<details><summary class="small muted" style="margin-top:14px;cursor:pointer">${esc(t('to.otherNight'))} (${other.length})</summary><ul class="dest-list">${other.map(row).join('')}</ul></details>` : ''}`;
  wireNearest();
  wireSmall();
  view().querySelector('.back')!.addEventListener('click', () => go({ to: null }));
  view().querySelectorAll<HTMLButtonElement>('.dest').forEach((b) => {
    b.addEventListener('click', () => go({ from: b.dataset.id!, to }));
    b.addEventListener('mouseenter', () => hoverRoute(b.dataset.id!));
    b.addEventListener('mouseleave', () => hoverRoute(null));
  });

  // map: each train drawn once, from its first boarding point to the destination
  const feats: GeoJSON.Feature[] = [];
  const routes: GeoJSON.Feature[] = [];
  const toCity = cityById.get(to)!;
  const coords: [number, number][] = [[toCity.lon, toCity.lat]];
  if (!main.length) for (const r of other) { const c = cityById.get(r.city); if (c) coords.push([c.lon, c.lat]); }
  const longest = new Map<string, Option>();
  for (const r of main) {
    const o = r.best!;
    const prev = longest.get(o.dep.trip);
    if (!prev || o.dep.idx < prev.dep.idx) longest.set(o.dep.trip, o);
  }
  for (const o of longest.values())
    routes.push({ type: 'Feature', id: routes.length, geometry: { type: 'LineString', coordinates: pathOf(o, true) }, properties: { color: COLORS[o.cat], width: 2.2, opacity: 0.7 } });
  routeIndex = new Map();
  let i = 0;
  const lbl: Label[] = [{ id: to, prio: 0, kind: 'stop' }];
  for (const r of rows) {
    const c = cityById.get(r.city);
    if (!c) continue;
    const ok = !!(r.best && r.sleep);
    feats.push(cityFeature(c, { color: ok ? COLORS[r.best!.cat] : COLORS.none, r: ok ? 4.5 : 3, opacity: ok ? 1 : 0.55 }, i++));
    if (ok) {
      coords.push([c.lon, c.lat]);
      lbl.push({ id: r.city, prio: 1000 - importance(r.city) / 2, kind: 'main' });
    }
  }
  for (const r of notNear) {
    const dep = byOrigin.get(r.city)!.find((d) => d.dest.some((x) => x.city === to && x.sleep));
    const dest = dep?.dest.find((x) => x.city === to);
    if (dep && dest) routes.push({ type: 'Feature', id: routes.length, geometry: { type: 'LineString', coordinates: pathOf({ dep, dest, depDay: target, status: '-', cat: 'on' }) }, properties: { color: COLORS.none, width: 1.4, opacity: 0.8, dashed: true } });
  }
  feats.push(cityFeature(toCity, { color: COLORS.accent, r: 8, opacity: 1 }, i++));
  await renderStrip((d) => countTo(arrivals, to, d));
  setMapData(feats, routes);
  setLabels([...lbl, ...hubLabels(new Set(lbl.map((l) => l.id))).map((l) => ({ ...l, kind: 'bg' as const }))]);
  catLegend(smallLegend(smallN));
  onCityClick = (id, ll) => {
    if (id !== to && currentDestinations.has(id)) go({ from: id, to });
    else defaultCard(id, ll);
  };
  if (refit) fit(coords);
}

let routeIndex = new Map<string, number>();
let hovered: number | undefined;
function hoverRoute(city: string | null) {
  if (hovered !== undefined) map.setFeatureState({ source: 'routes', id: hovered }, { hover: false });
  hovered = city ? routeIndex.get(city) : undefined;
  if (hovered !== undefined) map.setFeatureState({ source: 'routes', id: hovered }, { hover: true });
}


// ---------- connections with one change (two night trains, a day or a night in between) ----------
type DayTrip = { leg: DayLeg; dep: number; arr: number; train: string; approx: boolean };
type Conn = {
  kind: 'nn' | 'nd' | 'dn';
  via: string;
  a?: Option; // first night train (nn, nd)
  b?: Option; // second night train (nn, dn)
  day?: DayTrip; // day train (nd: after a, dn: before b)
  dayDay?: number; // date index of the day train
  stay: number;
  arrDay: number;
  delta: number;
};
const minutesOf = (hhmm: string) => +hhmm.slice(0, 2) * 60 + +hhmm.slice(3, 5);
const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const CHANGE_MIN = 120; // change time before a night train (approved standard: 2 h)
const AFTER_NIGHT_MIN = 60; // change time after a night train in the morning (seat61: night trains run late)
const AJC_AGENCIES = new Set(['ÖBB', 'SJ', 'ST', 'ČD']);
const WAIT_LONG_MIN = 240; // a wait this long before a night train: suggest a night in the change city instead
const SHORT_DAY_MIN = 450; // a hand-checked day train up to about 7 h (Copenhagen–Berlin, 7 h 01): the leg is a day journey, not a night train
// Change time before a night train. Frequent services without reservation (every 30 min or more often,
// e.g. Øresundståg to Malmö) get half the change time, but at least 45 min.
const changeFor = (leg?: DayLeg) => (leg?.every && leg.every <= 30 ? Math.max(45, CHANGE_MIN / 2) : CHANGE_MIN);

// Does a train with these limits run on `iso`?
function runsOn(r: Runs | undefined, iso: string) {
  if (!r) return true;
  if (r.p !== undefined) {
    const ch = dayPatterns[r.p]?.[Math.round((toDate(iso).getTime() - toDate(dayStart).getTime()) / dayMs)];
    return ch === '1' || ch === 'E';
  }
  if ((r.from && iso < r.from) || (r.to && iso > r.to)) return false;
  if (r.exceptDays?.includes(toDate(iso).getUTCDay()) && (!r.exceptUntil || iso <= r.exceptUntil)) return false;
  return true;
}
// Is the travel day outside the timetable period the leg's times were checked for? Then the times
// are a guess from an old (or not yet valid) timetable.
const dayLegGuess = (leg: DayLeg, day: number) => {
  const iso = isoOf(dateAt(day));
  return !!((leg.validTo && iso > leg.validTo) || (leg.validFrom && iso < leg.validFrom));
};
// Day trains on a hand-checked leg, as minutes after midnight; with `day`, only the trains that run that day
function dayTrains(leg: DayLeg, day?: number): DayTrip[] {
  const iso = day === undefined ? null : isoOf(dateAt(day));
  if (leg.times)
    return leg.times
      .filter((x) => !iso || runsOn(x[3], iso))
      .map(([d, a, train]) => ({ leg, dep: minutesOf(d), arr: minutesOf(a), train, approx: false }));
  const first = minutesOf(leg.first ?? '06:00'), last = minutesOf(leg.last ?? '20:00'), every = leg.every ?? 60, min = leg.min ?? 0;
  const out: DayTrip[] = [];
  for (let m = first; m <= last; m += every) out.push({ leg, dep: m, arr: m + min, train: '', approx: true });
  return out;
}
// day + night: the day train the traveller picked in the departure strip, key `via|day|from` → departure minute
const dayPick = new Map<string, number>();
const pickKey = (leg: DayLeg, day: number) => `${leg.to}|${day}|${leg.from}`;
const TIGHT_MIN = 45; // shortest change before a night train we still offer (with a warning)
const dayLegsFrom = (city: string) => cfg.daylegs.filter((l) => l.from === city);
const dayLegsTo = (city: string) => cfg.daylegs.filter((l) => l.to === city);

async function viaConnections(from: string, to: string, target: number, mode: Mode = state.mode): Promise<Conn[]> {
  const deps = await departuresFrom(from);
  const arr = await arrivalsTo(to);
  const out = new Set(deps.flatMap((d) => d.dest.filter((x) => x.sleep).map((x) => x.city)));
  const inn = new Map<string, Departure[]>();
  for (const a of arr) {
    if (!a.from || !a.dest.some((x) => x.city === to && x.sleep)) continue;
    if (!inn.has(a.from)) inn.set(a.from, []);
    inn.get(a.from)!.push(a);
  }
  const days = mode === 'dep' ? [target, target - 1, target + 1] : Array.from({ length: 6 }, (_, n) => target - 5 + n);
  const best = new Map<string, Conn>();
  const keep = (c: Conn) => {
    if (Math.abs(c.delta) > 1 || isDetour(from, c.via, to)) return;
    const key = `${c.kind}:${c.via}`;
    const prev = best.get(key);
    if (!prev || connRank(c) < connRank(prev)) best.set(key, c);
  };

  // night + night
  for (const via of out) {
    if (via === from || via === to || !inn.has(via)) continue;
    for (const d1 of days) {
      if (d1 < 0) continue;
      const a = firstStation(legOptions(deps, via, d1).filter((o) => o.dest.sleep));
      if (!a) continue;
      const arrVia = d1 + a.dest.plus;
      for (const stay of [0, 1]) {
        if (stay === 0 && minutesOf(a.dest.time) + CHANGE_MIN > 24 * 60) continue;
        const b = firstStation(
          legOptions(inn.get(via)!, to, arrVia + stay).filter(
            (o) => o.dest.sleep && (stay > 0 || minutesOf(o.dep.time) >= minutesOf(a.dest.time) + CHANGE_MIN)
          )
        );
        if (!b) continue;
        // get off where the next train leaves from, if the first train calls there too
        let aa = a;
        if (a.dest.station !== b.dep.station) {
          const st = trips[a.dep.trip]?.stops ?? [];
          const j = st.findIndex((x, n) => n > a.dest.idx && x[1] === b.dep.station && x[4]);
          if (j > 0) {
            const extra = minutesOf(st[j][4]!) - minutesOf(a.dest.time);
            if (extra >= 0 && minutesOf(b.dep.time) >= minutesOf(st[j][4]!) + CHANGE_MIN)
              aa = { ...a, dest: { ...a.dest, station: st[j][1], time: st[j][4]!, idx: j, min: a.dest.min + extra } };
          }
        }
        const arrDay = arrVia + stay + b.dest.plus;
        keep({ kind: 'nn', via, a: aa, b, stay, arrDay, delta: mode === 'dep' ? d1 - target : arrDay - target });
      }
    }
  }

  // night + day: a night train to a hub, then a hand-checked day train the same day
  for (const leg of dayLegsTo(to)) {
    const via = leg.from;
    if (via === from || !out.has(via)) continue;
    for (const d1 of days) {
      if (d1 < 0) continue;
      const a = firstStation(legOptions(deps, via, d1).filter((o) => o.dest.sleep));
      if (!a) continue;
      const arrDay = d1 + a.dest.plus;
      const t = dayTrains(leg, arrDay).find((x) => x.dep >= minutesOf(a.dest.time) + AFTER_NIGHT_MIN && x.arr < 24 * 60);
      if (!t) continue;
      keep({ kind: 'nd', via, a, day: t, dayDay: arrDay, stay: 0, arrDay, delta: mode === 'dep' ? d1 - target : arrDay - target });
    }
  }

  // day + night: a hand-checked day train to a hub, then a night train the same evening
  for (const leg of dayLegsFrom(from)) {
    const via = leg.to;
    if (via === to || !inn.has(via)) continue;
    for (const d of days) {
      if (d < 0) continue;
      const opts = legOptions(inn.get(via)!, to, d).filter((o) => o.dest.sleep);
      let b = firstStation(opts);
      if (!b) continue;
      // board where the day train arrives (Hamburg Hbf), if the night train calls there too
      const same = leg.toStation ? opts.find((o) => o.dep.trip === b!.dep.trip && o.dep.station === leg.toStation) : undefined;
      if (same) b = same;
      const ok = dayTrains(leg, d).filter((x) => x.arr < 24 * 60 && x.arr + changeFor(leg) <= minutesOf(b.dep.time));
      let t = ok[ok.length - 1]; // the latest day train that still leaves the change time
      const pick = dayPick.get(pickKey(leg, d));
      if (pick !== undefined) {
        const p = dayTrains(leg, d).find((x) => x.dep === pick && x.arr < 24 * 60 && x.arr + TIGHT_MIN <= minutesOf(b!.dep.time));
        if (p) t = p;
      }
      if (!t) continue;
      const arrDay = d + b.dest.plus;
      keep({ kind: 'dn', via, b, day: t, dayDay: d, stay: 0, arrDay, delta: mode === 'dep' ? d - target : arrDay - target });
    }
  }
  return [...best.values()].sort((x, y) => connRank(x) - connRank(y) || importance(y.via) - importance(x.via));
}

// best train first; if it calls at several stations in the city (Hamburg Hbf, Hamburg Harburg), board at the first one
const firstStation = (opts: Option[]) => {
  const top = opts[0];
  if (!top) return undefined;
  return opts.filter((o) => o.dep.trip === top.dep.trip).sort((x, y) => x.dep.idx - y.dep.idx)[0];
};
const legPenalty = (o?: Option) => !o ? 0 : (o.status === 'U' ? 3 : o.status === 'E' ? 1 : 0);
// lower is better: on the chosen day, fewest nights, confirmed timetable, earliest arrival
const connRank = (c: Conn) =>
  Math.abs(c.delta) * 1e6 +
  ((c.kind === 'nn' ? 2 : 1) + c.stay) * 1e5 +
  (legPenalty(c.a) + legPenalty(c.b) + (c.day?.approx ? 1 : 0) + (c.day && dayLegGuess(c.day.leg, c.dayDay!) ? 1 : 0)) * 1e4 +
  c.arrDay * 1440 +
  (c.kind === 'nd' ? c.day!.arr : minutesOf(c.b!.dest.time));
// connection is covered by the Agreement on Journey Continuation if every train is
const NOT_AJC_AGENCIES = new Set(['ES']); // European Sleeper is not in the AJC
const ajcOf = (c: Conn): boolean | null => {
  const ids = [c.a, c.b].filter(Boolean).flatMap((o) => agenciesOf(trips[o!.dep.trip]).map((x) => x.id));
  if (ids.some((id) => NOT_AJC_AGENCIES.has(id)) || c.day?.leg.ajc === false) return false;
  if (ids.every((id) => AJC_AGENCIES.has(id)) && (!c.day || c.day.leg.ajc === true)) return true;
  return null;
};

function nightLegHtml(o: Option) {
  const trip = trips[o.dep.trip];
  const d0 = dateAt(o.depDay), d1 = dateAt(o.depDay + o.dest.plus);
  const p = pattern(o.dep, o.depDay);
  const days = p.unknown ? '' : !p.daily ? ` · ${t('caveat.days', { train: '', days: daysList(p.runs) }).trim()}` : '';
  return `<div class="conn-leg">
      <div><span class="train">${esc(trip.train)}</span> <span class="muted small">${esc(agenciesOf(trip).map((x) => x.a.brand).join(' · '))}</span>${o.status === 'E' ? ` <span class="badge warnb">${esc(t('guess.short'))}</span>` : ''}</div>
      <div class="small">${esc(fmtDate(d0, { weekday: 'short', day: 'numeric', month: 'short' }))} <b>${esc(o.dep.time)}</b> ${esc(o.dep.station)} → <b>${esc(o.dest.time)}</b>${o.dest.plus ? `<span class="plus">${esc(t('plusDay', { n: o.dest.plus }))}</span>` : ''} ${esc(o.dest.station)}</div>
      <div class="small muted">${esc(fmtDuration(o.dest.min))}${esc(days)} · ${esc(fmtDate(d1, { weekday: 'short', day: 'numeric', month: 'short' }))}</div>
      ${stationFlags(o)}
      ${salesWarn(trip, o.depDay)}
      <div class="small">${bookLinks(trip)}</div>
    </div>`;
}
// planned track works (rail replacement buses) on a hand-checked day leg, if the day falls inside the window
function worksOn(leg: DayLeg, day: number) {
  const w = leg.works;
  if (!w) return null;
  const iso = isoOf(dateAt(day));
  return iso >= w.from && iso <= w.to ? w : null;
}
function dayLegHtml(d: DayTrip, day: number) {
  const ca = d.approx ? `${t('conn.approx')} ` : '';
  const w = worksOn(d.leg, day);
  const guess = dayLegGuess(d.leg, day);
  return `<div class="conn-leg day">
      <div><span class="train">${esc(t('conn.dayTrain'))}${d.train ? ` ${esc(d.train)}` : ''}</span> <span class="muted small">${esc(d.leg.operator)}</span>${guess ? ` <span class="badge warnb">${esc(t('guess.short'))}</span>` : ''}</div>
      <div class="small">${esc(fmtDate(dateAt(day), { weekday: 'short', day: 'numeric', month: 'short' }))} <b>${esc(ca + hhmm(d.dep))}</b> ${esc(d.leg.fromStation ?? cityName(d.leg.from))} → <b>${esc(ca + hhmm(d.arr))}</b> ${esc(d.leg.toStation ?? cityName(d.leg.to))}</div>
      <div class="small muted">${esc(fmtDuration(d.arr - d.dep))} · ${esc(d.leg.feed ? t('conn.feed', { date: longDate(d.leg.checked) }) : t('conn.checked', { date: d.leg.checked }))} · <a href="${esc(d.leg.source)}" target="_blank" rel="noopener">${esc(t('conn.source'))} ↗</a> · <a href="${esc(d.leg.url)}" target="_blank" rel="noopener">${esc(t('conn.planner', { operator: d.leg.operator }))} ↗</a></div>
      ${guess ? `<div class="small warn">${esc(d.leg.feed && d.leg.validTo ? t('guess.dayFeed', { date: longDate(d.leg.validTo) }) : t('guess.dayLeg', { period: periodText(d.leg) }))} <a href="?view=status" class="to-status">${esc(t('status.link'))}</a></div>` : ''}
      ${w ? `<div class="small warn">${esc((cfg.locale === 'da' && w.da) || w.en)} <a href="${esc(w.source)}" target="_blank" rel="noopener">${esc(t('conn.source'))} ↗</a></div>` : ''}
      ${d.approx ? `<div class="small muted">${esc(t('conn.approxNote'))}</div>` : ''}
      ${d.leg.note ? `<div class="small muted">${esc((cfg.locale === 'da' && d.leg.note_da) || d.leg.note)}</div>` : ''}
    </div>`;
}
// minutes between the two trains of a connection (0 when there is a night in between)
function connWait(c: Conn) {
  if (c.stay) return 0;
  if (c.kind === 'nn') return minutesOf(c.b!.dep.time) - minutesOf(c.a!.dest.time);
  if (c.kind === 'nd') return c.day!.dep - minutesOf(c.a!.dest.time);
  return minutesOf(c.b!.dep.time) - c.day!.arr;
}
const connGapText = (c: Conn, waitMin = connWait(c)) =>
  (c.kind === 'dn' && !c.stay && waitMin < changeFor(c.day!.leg) ? `${t('strip.tightGap')} · ` : '') +
  (c.stay ? t('conn.night', { city: cityName(c.via) }) : waitMin >= 240 ? t('conn.day', { city: cityName(c.via), h: Math.round(waitMin / 60) }) : t('conn.change', { city: cityName(c.via), m: fmtDuration(waitMin) }));
// day + night: every day train of the leg that day as a chip; the colour says how long the change to the night train is
function depStrip(c: Conn) {
  // the trip builder has its own 'earlier train' control
  if (state.trip || c.kind !== 'dn' || !c.day || c.day.approx) return '';
  const nightDep = minutesOf(c.b!.dep.time), need = changeFor(c.day.leg);
  const all = dayTrains(c.day.leg, c.dayDay!).filter((x) => x.arr < 24 * 60);
  if (all.length < 2) return '';
  const chips = all.map((x) => {
    const gap = nightDep - x.arr;
    const cls = gap >= need ? 'ok' : gap >= TIGHT_MIN ? 'tight' : 'late';
    const sel = x.dep === c.day!.dep;
    const label = `${hhmm(x.dep)} → ${hhmm(x.arr)}${x.train ? ` ${x.train}` : ''}: ${cls === 'late' ? t('strip.late') : t('strip.gap', { m: fmtDuration(gap) })}`;
    return `<button type="button" class="dchip ${cls}${sel ? ' sel' : ''}" data-key="${esc(pickKey(c.day!.leg, c.dayDay!))}" data-dep="${x.dep}" ${cls === 'late' ? 'disabled' : ''} aria-pressed="${sel}" title="${esc(label)}" aria-label="${esc(label)}">${hhmm(x.dep)}</button>`;
  });
  return `<div class="dstrip"><div class="small muted">${esc(t('strip.all', { n: all.length }))}</div><div class="dchips">${chips.join('')}</div><div class="small muted dlegend"><span class="dchip ok mini"></span>${esc(t('strip.legendOk', { m: fmtDuration(need) }))} <span class="dchip tight mini"></span>${esc(t('strip.legendTight'))}</div></div>`;
}
function wireDepStrips() {
  view().querySelectorAll<HTMLButtonElement>('.dchip[data-key]').forEach((b) =>
    b.addEventListener('click', () => {
      dayPick.set(b.dataset.key!, +b.dataset.dep!);
      render(false);
    })
  );
}
// the two stations of a change, when they differ
function connStations(c: Conn): [string, string] | null {
  const a = c.kind === 'dn' ? c.day!.leg.toStation : c.a!.dest.station;
  const b = c.kind === 'nd' ? c.day!.leg.fromStation : c.b!.dep.station;
  return a && b && a !== b ? [a, b] : null;
}
function connBody(c: Conn): { body: string; arrTime: string } {
  const gapText = (waitMin: number) => connGapText(c, waitMin);
  const wait = connWait(c);
  if (c.kind === 'nn')
    return {
      body: `${nightLegHtml(c.a!)}<div class="conn-gap">${esc(gapText(wait))}${c.a!.dest.station !== c.b!.dep.station ? `<br><strong>${esc(t('conn.station', { a: c.a!.dest.station, b: c.b!.dep.station }))}</strong>` : ''}</div>${nightLegHtml(c.b!)}`,
      arrTime: c.b!.dest.time,
    };
  if (c.kind === 'nd') {
    const st = c.day!.leg.fromStation;
    return {
      body: `${nightLegHtml(c.a!)}<div class="conn-gap">${esc(gapText(wait))}${st && st !== c.a!.dest.station ? `<br><strong>${esc(t('conn.station', { a: c.a!.dest.station, b: st }))}</strong>` : ''}</div>${dayLegHtml(c.day!, c.dayDay!)}`,
      arrTime: (c.day!.approx ? `${t('conn.approx')} ` : '') + hhmm(c.day!.arr),
    };
  }
  const st = c.day!.leg.toStation;
  return {
    body: `${dayLegHtml(c.day!, c.dayDay!)}${depStrip(c)}<div class="conn-gap">${esc(gapText(wait))}${st && st !== c.b!.dep.station ? `<br><strong>${esc(t('conn.station', { a: st, b: c.b!.dep.station }))}</strong>` : ''}</div>${nightLegHtml(c.b!)}`,
    arrTime: c.b!.dest.time,
  };
}
const ajcBadge = (ajc: boolean | null | undefined) =>
  ajc === true ? `<span class="badge">${esc(t('conn.ajc'))}</span>` : ajc === false ? `<span class="badge warnb">${esc(t('conn.noajc'))}</span>` : '';

function connCard(c: Conn, n: number) {
  const { body, arrTime } = connBody(c);
  const cat: Category = c.delta < 0 ? 'before' : c.delta > 0 ? 'after' : 'on';
  const ajc = ajcOf(c);
  return `<article class="option conn" data-n="${n}">
    <div class="option-head"><span class="train">${esc(t('conn.kind.' + c.kind))} · ${esc(cityName(c.via))}</span><span class="op">${esc(t('conn.sub', { date: fmtDate(dateAt(c.arrDay), { weekday: 'short', day: 'numeric', month: 'short' }), arr: arrTime }))}</span></div>
    <div class="small"><span class="dot ${cat}"></span> ${esc(catText(cat))}${ajc !== null ? ` · ${ajcBadge(ajc)}` : ''}</div>
    ${body}
    ${c.kind === 'nn' ? `<div class="actions"><button class="btn secondary build-trip" type="button" data-n="${n}">＋ ${esc(t('conn.build'))}</button></div>` : ''}
  </article>`;
}

async function renderRoute(from: string, to: string) {
  const deps = await departuresFrom(from);
  const target = dayIndex(state.date);
  const options = optionsTo(deps, to, target);
  // one card per train (trip), using its best date; if a train calls at several stations in
  // the city (Wien Hbf, Wien Meidling), keep the first one it calls at
  const byTrip = new Map<string, Option>();
  for (const o of options) {
    const prev = byTrip.get(o.dep.trip);
    if (!prev || (prev.cat === o.cat && prev.depDay === o.depDay && o.dep.idx < prev.dep.idx)) byTrip.set(o.dep.trip, o);
  }
  // trains that serve the route but not near the date
  for (const dep of deps)
    for (const dest of dep.dest)
      if (dest.city === to && !byTrip.has(dep.trip)) {
        const depDay = state.mode === 'arr' ? target - dest.plus : target;
        byTrip.set(dep.trip, { dep, dest, depDay, status: dep.days[depDay] ?? '-', cat: 'on' });
      }
  const list = [...byTrip.values()].sort((a, b) => (RUNS.has(a.status) ? 0 : 1) - (RUNS.has(b.status) ? 0 : 1) || CAT_RANK[a.cat] - CAT_RANK[b.cat] || a.dep.time.localeCompare(b.dep.time));
  const anyExpected = list.some((o) => o.dep.days.slice(Math.max(0, o.depDay - 3), o.depDay + 11).includes('E'));

  const wds = weekdays();
  const nightCell = (o: Option, k: number) => {
    const d = o.depDay + k;
    const s = o.dep.days[d] ?? '-';
    const date = dateAt(d);
    const wd = wds[(date.getUTCDay() + 6) % 7];
    const isTarget = state.mode === 'arr' ? d + o.dest.plus === target : d === target;
    return `<div class="night st-${s}${isTarget ? ' target' : ''}" title="${esc(fmtDate(date, { dateStyle: 'full' }))}: ${esc(t('status.' + s))}"><span>${esc(wd)}</span><b>${date.getUTCDate()}</b><i></i></div>`;
  };

  const card = (o: Option) => {
    const trip = trips[o.dep.trip];
    const ags = agenciesOf(trip);
    const depDate = dateAt(o.depDay);
    const arrDate = dateAt(o.depDay + o.dest.plus);
    const runs = RUNS.has(o.status);
    const pat = pattern(o.dep, o.depDay);
    const stops = trip.stops
      .map((s, i) => {
        const cls = i === o.dep.idx || i === o.dest.idx ? 'leg' : i < o.dep.idx || i > o.dest.idx ? 'off' : '';
        return `<li class="${cls}"><span>${esc(s[5] ?? s[4] ?? '')}</span><span>${esc(s[1])}</span></li>`;
      })
      .join('');
    const book = ags
      .map(({ a, extra }) => `<a class="btn" href="${esc(extra.bookingUrl ?? a.url)}" target="_blank" rel="noopener">${esc(t('route.book', { operator: a.brand }))} ↗</a>`)
      .join('');
    const traffic = ags
      .filter(({ extra }) => extra.trafficUrl)
      .map(({ a, extra }) => `<a class="btn secondary" href="${esc(extra.trafficUrl!)}" target="_blank" rel="noopener">${esc(t('route.traffic', { operator: a.brand }))} ↗</a>`)
      .join('');
    const classes = trip.classes.map((c) => `<span class="chip">${esc(M['class.' + c] ?? c)}</span>`).join('');
    const statusWarn =
      o.status === 'S' ? `<div class="warn bad">${esc(t('status.S'))}</div>` : o.status === 'U' ? `<div class="warn">${esc(t('status.U'))}</div>` : '';
    return `<article class="option${runs && o.cat === 'on' ? ' selected' : ''}" data-trip="${esc(o.dep.trip)}">
      <div class="option-head"><span class="train">${esc(trip.train)}</span><span class="op">${esc(ags.map((x) => x.a.name).join(' · '))}</span></div>
      <div class="times">
        <div><div class="t">${esc(o.dep.time)}</div><div class="s">${esc(o.dep.station)}<br>${esc(fmtDate(depDate, { weekday: 'short', day: 'numeric', month: 'short' }))}</div></div>
        <div class="arrow">→</div>
        <div class="end"><div class="t">${esc(o.dest.time)}${o.dest.plus ? `<span class="plus">${esc(t('plusDay', { n: o.dest.plus }))}</span>` : ''}</div><div class="s">${esc(o.dest.station)}<br>${esc(fmtDate(arrDate, { weekday: 'short', day: 'numeric', month: 'short' }))}</div></div>
      </div>
      <div class="small muted">${esc(t('route.duration'))}: ${esc(fmtDuration(o.dest.min))}${runs ? ` · <span class="dot ${o.cat}"></span> ${esc(catText(o.cat))}` : ''}</div>
      <div class="small runs">${stripe(pat.runs)}${pat.seasonal && pat.first >= 0 ? ` <span class="muted">${esc(t('caveat.season', { train: '', from: shortDate(pat.first), to: shortDate(pat.last) }).trim())}</span>` : ''}</div>
      ${statusWarn}
      ${runs ? salesWarn(trip, o.depDay) : ''}
      ${stationNotes(o)}
      ${classes ? `<div class="chips">${classes}</div>` : ''}
      ${cfg.status[o.dep.trip] ? `<div class="warn">${longGapReason([o.dep], () => true)}</div>` : trip.note ? `<div class="warn"><strong>${esc(t('route.note'))}:</strong> ${esc(trip.note)}</div>` : ''}
      <h3>${esc(t('route.nights'))}</h3>
      <div class="nights">${Array.from({ length: 14 }, (_, k) => nightCell(o, k - 3)).join('')}</div>
      <div class="actions">${runs ? `<button class="btn add-trip" type="button" data-day="${o.depDay}" data-trip="${esc(o.dep.trip)}">${esc(t('route.continue', { city: cityName(to) }))} →</button><p class="small muted add-trip-hint">${esc(t('route.continueHint', { train: trip.train }))}</p>` : ''}${book}${traffic}</div>
      ${salesInfo(trip)}
      <details class="stops"><summary>${esc(t('route.stops'))} (${trip.stops.length})</summary><ol>${stops}</ol></details>
    </article>`;
  };

  if (!list.length) return renderConnections(from, to, target);
  // trains with no departure among the nights shown on a card (3 before to 10 after the date) are folded
  // away below the others with their next departure, e.g. a summer train in December
  const runsInWindow = (o: Option) => RUNS.has(o.status) || [...o.dep.days.slice(Math.max(0, o.depDay - 3), o.depDay + 11)].some((x) => RUNS.has(x));
  const shown = list.filter(runsInWindow);
  const idle = list.filter((o) => !runsInWindow(o));
  const nextRun = (o: Option) => {
    for (let d = o.depDay + 1; d < o.dep.days.length; d++) if (RUNS.has(o.dep.days[d])) return d;
    return -1;
  };
  const idleRow = (o: Option) => {
    const nx = nextRun(o);
    const trip = trips[o.dep.trip];
    const brand = agenciesOf(trip).map((x) => x.a.brand).join(' · ');
    return `<li><button class="dest" type="button" ${nx >= 0 ? `data-day="${nx}" data-plus="${o.dest.plus}"` : 'disabled'}>
      <span class="dot" style="background:${COLORS.none}"></span>
      <span><span class="name">${esc(trip.train)}</span> <span class="sub">${esc(brand)}</span><br><span class="sub">${esc(o.dep.time)} ${esc(o.dep.station)} → ${esc(o.dest.time)} ${esc(o.dest.station)}</span></span>
      <span class="time small">${esc(nx >= 0 ? t('route.idleNext', { date: shortDate(nx) }) : t('route.idleNever'))}</span></button></li>`;
  };
  const runsNear = list.some((o) => RUNS.has(o.status));
  const near = runsNear ? null : nearestDays((d) => countRoute(deps, to, d), target);
  await renderStrip((d) => countRoute(deps, to, d));

  view().innerHTML = `
    <button class="back" type="button">← ${esc(cityName(from))}</button>
    <h2>${esc(cityName(from))} → ${esc(cityName(to))}</h2>
    <p class="muted small">${esc(t('route.options', { n: list.length }))} · ${esc(t('route.bookHint'))}</p>
    ${near ? nearestBox(near, 'near.unit.route', longGapReason(deps, (d) => d.dest.some((x) => x.city === to))) : ''}
    ${anyExpected ? guessWarn() : ''}
    <div class="night-legend">
      <span><i style="background:var(--st-run)"></i>${esc(t('status.R'))}</span>
      <span><i style="background:repeating-linear-gradient(90deg,var(--st-run) 0 3px,transparent 3px 5px)"></i>${esc(t('status.E'))}</span>
      <span><i style="background:var(--st-unknown)"></i>${esc(t('status.U'))}</span>
      <span><i style="background:var(--st-susp)"></i>${esc(t('status.S'))}</span>
      <span><i style="background:var(--st-none)"></i>${esc(t('status.-'))}</span>
    </div>
    ${shown.map(card).join('')}
    ${idle.length ? `<details class="idle"${shown.length ? '' : ' open'}><summary>${esc(t('route.idle', { n: idle.length }))}</summary>
      <p class="small muted">${esc(t('route.idleHint'))}</p>
      <ul class="dest-list">${idle.map(idleRow).join('')}</ul></details>` : ''}`;
  view().querySelectorAll<HTMLButtonElement>('details.idle button[data-day]').forEach((b) =>
    b.addEventListener('click', () => go({ date: isoOf(dateAt(+b.dataset.day! + (state.mode === 'arr' ? +b.dataset.plus! : 0))) }))
  );
  wireNearest();
  view().querySelector('.back')!.addEventListener('click', () => go({ to: null }));
  view().querySelectorAll<HTMLButtonElement>('.add-trip').forEach((b) =>
    b.addEventListener('click', () => {
      state.date = isoOf(dateAt(+b.dataset.day!));
      startTrip([{ city: from, lo: 0, hi: 0 }, { city: to, lo: DEFAULT_NIGHTS, hi: DEFAULT_NIGHTS }], { [`${from}~${to}`]: b.dataset.trip! });
      // the next step is choosing where to go after the first city
      requestAnimationFrame(() => setTimeout(() => document.querySelector('.next-box')?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 300));
    })
  );

  // map: full train paths faint, travelled leg strong
  const feats: GeoJSON.Feature[] = [];
  const routes: GeoJSON.Feature[] = [];
  const coords: [number, number][] = [];
  (shown.length ? shown : list).forEach((o, n) => {
    const st = trips[o.dep.trip].stops;
    const color = RUNS.has(o.status) ? COLORS[o.cat] : COLORS.none;
    routes.push({ type: 'Feature', id: n * 2, geometry: { type: 'LineString', coordinates: st.map((s) => [s[2], s[3]]) }, properties: { color: COLORS.none, width: 1.5, opacity: 0.5 } });
    routes.push({ type: 'Feature', id: n * 2 + 1, geometry: { type: 'LineString', coordinates: pathOf(o) }, properties: { color, width: 3.5, opacity: 0.95 } });
    coords.push(...pathOf(o));
  });
  const stopIds = new Set(list.flatMap((o) => trips[o.dep.trip].stops.slice(o.dep.idx, o.dest.idx + 1).map((s) => s[0])));
  let i = 0;
  for (const id of stopIds) {
    const c = cityById.get(id);
    if (!c || id === from || id === to) continue;
    feats.push(cityFeature(c, { color: '#FFFFFF', r: 2.5, opacity: 1, stroke: COLORS.none }, i++));
  }
  feats.push(cityFeature(cityById.get(from)!, { color: COLORS.accent, r: 8, opacity: 1 }, i++));
  const best = list[0];
  feats.push(cityFeature(cityById.get(to)!, { color: best && RUNS.has(best.status) ? COLORS[best.cat] : COLORS.none, r: 8, opacity: 1 }, i++));
  currentDestinations = new Set([to]);
  setMapData(feats, routes);
  setLabels([{ id: from, prio: 0, kind: 'stop' }, { id: to, prio: 1, kind: 'stop' }, ...hubLabels(new Set([from, to]))]);
  catLegend();
  onCityClick = (id, ll) => defaultCard(id, ll);
  fit(coords);
}


// No direct night train between the two cities: show connections with one change.
async function renderConnections(from: string, to: string, target: number) {
  const conns = await viaConnections(from, to, target);
  const connCount = async (d: number) => (await viaConnections(from, to, d)).filter((c) => c.delta === 0).length;
  const legs = [...dayLegsFrom(from), ...dayLegsTo(to)];
  await renderStrip(connCount, (d) => legs.some((l) => worksOn(l, d)));
  let nearConn = '';
  if (!conns.length) {
    const counts = new Map<number, number>();
    for (let k = 2; k <= 30; k++) for (const d of [target - k, target + k]) if (d >= 0 && d < meta.days) counts.set(d, await connCount(d));
    const near = nearestDays((d) => counts.get(d) ?? 0, target, 31);
    if (near.before || near.after) nearConn = nearestBox(near, 'near.unit.conn', '');
  }
  const shown = conns.slice(0, 5), more = conns.slice(5);
  const anyExpected = conns.some((c) => c.a?.status === 'E' || c.b?.status === 'E' || (c.day && dayLegGuess(c.day.leg, c.dayDay!)));
  view().innerHTML = `
    <button class="back" type="button">← ${esc(cityName(from))}</button>
    <h2>${esc(cityName(from))} → ${esc(cityName(to))}</h2>
    <p class="muted small">${esc(conns.length === 1 ? t('conn.title1') : conns.length ? t('conn.title', { n: conns.length }) : t('conn.none'))}</p>
    ${conns.length ? `<p class="small">${esc(t('conn.hint'))}</p>` : `${nearConn}<button class="btn secondary build-empty" type="button">＋ ${esc(t('conn.buildEmpty', { from: cityName(from) }))}</button>`}
    ${anyExpected ? guessWarn() : ''}
    ${shown.map(connCard).join('')}
    ${more.length ? `<details><summary class="small muted" style="margin-top:14px;cursor:pointer">${esc(t('conn.more', { n: more.length }))}</summary>${more.map((c, i) => connCard(c, i + 5)).join('')}</details>` : ''}`;
  view().querySelector('.back')!.addEventListener('click', () => go({ to: null }));
  wireNearest();
  view().querySelector('.build-empty')?.addEventListener('click', () => startTrip([{ city: from, lo: 0, hi: 0 }]));
  wireDepStrips();
  view().querySelectorAll<HTMLButtonElement>('.build-trip').forEach((btn) =>
    btn.addEventListener('click', () => {
      const c = conns[+btn.dataset.n!];
      state.date = isoOf(dateAt(c.a!.depDay));
      startTrip([{ city: from, lo: 0, hi: 0 }, { city: c.via, lo: c.stay, hi: c.stay }, { city: to, lo: DEFAULT_NIGHTS, hi: DEFAULT_NIGHTS }]);
    })
  );

  // map: both legs of each connection, the change cities named
  const feats: GeoJSON.Feature[] = [];
  const routes: GeoJSON.Feature[] = [];
  const coords: [number, number][] = [cityById.get(from)!, cityById.get(to)!].map((c) => [c.lon, c.lat] as [number, number]);
  const legend = new Set<Category>();
  conns.forEach((c, n) => {
    const top = n < shown.length;
    const cat: Category = c.delta < 0 ? 'before' : c.delta > 0 ? 'after' : 'on';
    legend.add(cat);
    for (const o of [c.a, c.b]) {
      if (!o) continue;
      routes.push({ type: 'Feature', id: routes.length, geometry: { type: 'LineString', coordinates: pathOf(o) }, properties: { color: top ? COLORS[cat] : COLORS.none, width: top ? 3 : 1.5, opacity: top ? 0.9 : 0.5, conn: n } });
      if (top) coords.push(...pathOf(o));
    }
    if (c.day) {
      const p = [cityById.get(c.day.leg.from)!, cityById.get(c.day.leg.to)!].map((x) => [x.lon, x.lat] as [number, number]);
      routes.push({ type: 'Feature', id: routes.length, geometry: { type: 'LineString', coordinates: p }, properties: { color: top ? COLORS[cat] : COLORS.none, width: top ? 2 : 1.2, opacity: top ? 0.8 : 0.4, dashed: true, conn: n } });
    }
  });
  let i = 0;
  conns.forEach((c, n) => {
    const v = cityById.get(c.via);
    if (v) feats.push(cityFeature(v, { color: '#FFFFFF', r: n < shown.length ? 6 : 3.5, opacity: 1, stroke: COLORS.accent, sw: 2 }, i++));
  });
  feats.push(cityFeature(cityById.get(from)!, { color: COLORS.accent, r: 8, opacity: 1 }, i++));
  feats.push(cityFeature(cityById.get(to)!, { color: conns.length ? COLORS.accent : COLORS.none, r: 8, opacity: 1 }, i++));
  currentDestinations = new Set([to, ...conns.map((c) => c.via)]);
  setMapData(feats, routes);
  setLabels([
    { id: from, prio: 0, kind: 'stop' },
    { id: to, prio: 1, kind: 'stop' },
    ...shown.map((c, n) => ({ id: c.via, prio: 2 + n, kind: 'main' as const })),
    ...hubLabels(new Set([from, to, ...conns.map((c) => c.via)])),
  ]);
  catLegend();
  onCityClick = (id, ll) => defaultCard(id, ll);
  fit(coords);
}

// ---------- trips with several stops ----------
// Work out which train each leg takes. A stop's nights are a range: the first night in the range
// on which the next train runs is used, so trains that only run on some days still fit.
// A short hand-checked day train between two cities (up to 7 h), if there is one
const shortDayLeg = (a: string, b: string, day?: number) =>
  cfg.daylegs.find((l) => l.from === a && l.to === b && dayTrains(l, day).some((x) => x.arr < 24 * 60 && x.arr - x.dep <= SHORT_DAY_MIN));
// The day train to use for a day journey: the first one leaving from 08:00, else the first one
function pickDayTrain(leg: DayLeg, day?: number) {
  const all = dayTrains(leg, day).filter((x) => x.arr < 24 * 60);
  return all.find((x) => x.dep >= 8 * 60) ?? all[0];
}

// One leg of a trip on day `d`. Order (approved 9/12): a short day train; a direct night train;
// a connection with one change on the same night.
async function planLeg(a: string, b: string, d: number, k: number): Promise<Omit<Leg, 'nights' | 'extra'> | null> {
  // the night train the traveller chose (from the route view or the next-stop list), when it runs that day
  const pin = state.pins[`${a}~${b}`];
  if (pin && !pin.includes('@')) {
    const o = legOptions(await departuresFrom(a), b, d).find((x) => x.dep.trip === pin);
    if (o) return { k, depDay: d, opt: o, noRoute: false };
  }
  const dl = shortDayLeg(a, b, d);
  if (dl) {
    const day = pickDayTrain(dl, d);
    if (day) return { k, depDay: d, opt: null, noRoute: false, day };
  }
  const deps = await departuresFrom(a);
  const opts = legOptions(deps, b, d).filter((o) => o.dest.sleep);
  if (opts.length) return { k, depDay: d, opt: opts[0], noRoute: false };
  // in a trip, the best connection is the one with the least waiting (approved 9/12: Hamburg 12:13 beats
  // Berlin 06:22 for Wien): fewest nights on trains, confirmed timetable, shortest change, latest start
  const conns = (await viaConnections(a, b, d, 'dep'))
    .filter((c) => c.delta === 0 && c.stay === 0)
    .sort((x, y) => tripConnRank(x) - tripConnRank(y));
  const c = conns[0];
  if (!c) return null;
  return dnAdjust({ k, depDay: d, opt: null, noRoute: false, conn: c }, d, k);
}
// day + night: the latest day train that keeps the change time, or an earlier one if the traveller asked for it
function dnAdjust(leg: Omit<Leg, 'nights' | 'extra'>, d: number, k: number) {
  const c = leg.conn!;
  if (c.kind === 'dn') {
    // latest day train that keeps the change time, or an earlier one if the traveller asked for it
    const all = dayTrains(c.day!.leg, d).filter((x) => x.arr < 24 * 60);
    const limit = minutesOf(c.b!.dep.time) - changeFor(c.day!.leg);
    const ok = all.filter((x) => x.arr <= limit);
    const want = Math.min(state.dt[k] ?? 0, ok.length - 1);
    leg.conn = { ...c, day: ok[ok.length - 1 - want] };
    leg.earlier = want;
    leg.canEarlier = want < ok.length - 1;
    leg.tight = all.find((x) => x.arr > limit && x.arr <= minutesOf(c.b!.dep.time));
  }
  return leg;
}
// a chosen connection: day train from a to the hub `via`, then the night train `train` from there to b on day d
async function pinnedConn(a: string, b: string, via: string, train: string, d: number, k: number) {
  const bo = legOptions(await departuresFrom(via), b, d).find((o) => o.dep.trip === train && o.dest.sleep);
  if (!bo) return null;
  // the latest day train that keeps the change time, over all day-train legs to the hub (one per operator)
  const day = dayLegsFrom(a)
    .filter((l) => l.to === via)
    .flatMap((l) => dayTrains(l, d).filter((x) => x.arr < 24 * 60 && x.arr + changeFor(l) <= minutesOf(bo.dep.time)))
    .sort((x, y) => x.arr - y.arr)
    .pop();
  if (!day) return null;
  const c: Conn = { kind: 'dn', via, b: bo, day, dayDay: d, stay: 0, arrDay: d + bo.dest.plus, delta: 0 };
  return dnAdjust({ k, depDay: d, opt: null, noRoute: false, conn: c }, d, k);
}
function tripConnRank(c: Conn) {
  const start = c.kind === 'dn' ? c.day!.dep : minutesOf(c.a!.dep.time);
  return (c.kind === 'nn' ? 1e6 : 0) + (legPenalty(c.a) + legPenalty(c.b) + (c.day?.approx ? 1 : 0) + (c.day && dayLegGuess(c.day.leg, c.dayDay!) ? 1 : 0)) * 1e4 + connWait(c) * 2 - start / 10;
}
// day the traveller is in the next city, and nights spent on trains, for a planned leg
const legArrDay = (l: Leg) => (l.day ? l.depDay : l.conn ? l.conn.arrDay : l.opt ? l.depDay + l.opt.dest.plus : l.depDay + 1);
const legTrainNights = (l: Leg) => (l.day ? 0 : l.conn ? l.conn.arrDay - l.depDay : l.opt ? l.opt.dest.plus : 0);
const legHasDayTrain = (l: Leg) => !!(l.day || l.conn?.day);

async function planTrip(stops: Stop[]): Promise<Plan> {
  // fetch every stop's departures at once, not one round trip per stop
  await Promise.all(stops.map((s) => departuresFrom(s.city)));
  const legs: Leg[] = [];
  let day = dayIndex(state.date);
  let arrDay = day;
  for (let k = 0; k < stops.length - 1; k++) {
    const a = stops[k], b = stops[k + 1];
    const candidates = k === 0 ? [day] : Array.from({ length: a.hi - a.lo + 1 }, (_, n) => arrDay + a.lo + n);
    let leg: Leg | null = null;
    // the train the traveller chose wins on any of the stop's days, before the usual order on the first day
    const pin = state.pins[`${a.city}~${b.city}`];
    const [pinTrain, pinVia] = (pin ?? '').split('@');
    if (pin) {
      const deps = await departuresFrom(a.city);
      for (const d of candidates) {
        const o = pinVia ? null : legOptions(deps, b.city, d).find((x) => x.dep.trip === pinTrain);
        const l = o ? { k, depDay: d, opt: o, noRoute: false } : pinVia ? await pinnedConn(a.city, b.city, pinVia, pinTrain, d, k) : null;
        if (l) {
          leg = { ...l, nights: k ? d - arrDay : 0, extra: k ? d - (arrDay + a.lo) : 0 };
          break;
        }
      }
    }
    if (!leg) for (const d of candidates) {
      const l = await planLeg(a.city, b.city, d, k);
      if (l) {
        leg = { ...l, nights: k ? d - arrDay : 0, extra: k ? d - (arrDay + a.lo) : 0 };
        break;
      }
    }
    if (!leg) {
      const deps = await departuresFrom(a.city);
      const direct = deps.some((dep) => dep.dest.some((x) => x.city === b.city && x.sleep));
      const via = direct || (await viaConnections(a.city, b.city, candidates[0], 'dep')).length > 0;
      leg = { k, depDay: candidates[0], opt: null, nights: k ? a.lo : 0, extra: 0, noRoute: !via };
    }
    const used = pinVia ? (leg.conn?.via === pinVia ? leg.conn.b?.dep.trip : undefined) : leg.opt?.dep.trip;
    if (pin && used !== pinTrain) leg.pinMissed = trips[pinTrain]?.train ?? pinTrain;
    // the other kind of train on the same day, so the traveller can choose
    if (leg.day) leg.altNight = legOptions(await departuresFrom(a.city), b.city, leg.depDay).find((o) => o.dest.sleep)?.dep.trip;
    else if (leg.opt && pin === leg.opt.dep.trip) {
      const dl = shortDayLeg(a.city, b.city, leg.depDay);
      leg.altDay = !!(dl && pickDayTrain(dl, leg.depDay));
    }
    legs.push(leg);
    arrDay = legArrDay(leg);
  }
  const last = stops[stops.length - 1];
  return { legs, arrDay, nextDay: stops.length > 1 ? arrDay + last.lo : day };
}

const undoStack: string[] = [];
function setTrip(stops: Stop[] | null, opts: { undoText?: string; date?: string; pins?: Record<string, string> } = {}) {
  if (state.trip) undoStack.push(`${state.date}|${encodeTrip(state.trip)}`);
  if (undoStack.length > 50) undoStack.shift();
  if (opts.date) state.date = opts.date;
  if (stops && stops.length) try { localStorage.setItem('sa.home', stops[0].city); } catch {}
  // a chosen train stays chosen while its two cities follow each other in the trip
  const legs = new Set((stops ?? []).slice(1).map((s, k) => `${stops![k].city}~${s.city}`));
  const pins = Object.fromEntries(Object.entries({ ...state.pins, ...opts.pins }).filter(([k]) => legs.has(k)));
  go({ trip: stops && stops.length ? stops : null, from: null, to: null, swap: null, dt: {}, pins, end: stops && stops.length ? state.end : null });
  if (opts.undoText) toast(opts.undoText, undo);
}
function undo() {
  const prev = undoStack.pop();
  if (!prev) return;
  const [date, enc] = prev.split('|');
  state.date = date;
  go({ trip: decodeTrip(enc), swap: null, from: null, to: null });
}
// Holiday plan: a trip from the home city with a period (default 14 nights from the chosen date)
let wantPlan = false;
function startPlan(home: string) {
  wantPlan = false;
  $<HTMLInputElement>('#city-input').placeholder = t('search.placeholder');
  state.end = isoOf(dateAt(Math.min(meta.days - 1, dayIndex(state.date) + 14)));
  setTrip([{ city: home, lo: 0, hi: 0 }]);
}
function startTrip(stops: Stop[], pins?: Record<string, string>) {
  setTrip(stops, { pins });
}

async function renderTrip(stops: Stop[], refit = true) {
  const plan = await planTrip(stops);
  const swapping = state.swap !== null && state.swap > 0 && state.swap < stops.length ? state.swap : null;
  const last = stops[stops.length - 1];
  const home = stops[0].city;

  // candidates for the next stop (or for the stop being swapped)
  const pivot = swapping !== null ? stops[swapping - 1] : last;
  const pivotDay = swapping !== null ? (plan.legs[swapping - 1]?.depDay ?? plan.nextDay) : plan.nextDay;
  const pivotDeps = await departuresFrom(pivot.city);
  const nextStop = swapping !== null ? stops[swapping + 1] : undefined;
  // kind: night = direct night train; via = day train to a hub + night train the same evening; day = day journey
  type Cand = { city: string; opt?: Option; fits: boolean; kind: 'night' | 'via' | 'day'; via?: string; day?: DayTrip };
  const cands = new Map<string, Cand>();
  const inTrip = new Set(stops.map((s) => s.city));
  for (const dep of pivotDeps)
    for (const dest of dep.dest) {
      if (!dest.sleep || dest.city === pivot.city) continue;
      if (swapping !== null && dest.city === stops[swapping].city) continue;
      const status = dep.days[pivotDay];
      if (!status || !RUNS.has(status)) continue;
      const prev = cands.get(dest.city);
      const opt: Option = { dep, dest, depDay: pivotDay, status, cat: 'on' };
      if (!prev || STATUS_RANK[status] < STATUS_RANK[prev.opt!.status] || dest.min < prev.opt!.dest.min) cands.set(dest.city, { city: dest.city, opt, fits: false, kind: 'night' });
    }
  // hubs reached by a hand-checked day train: the hub itself (a day journey, if short), and the night
  // trains leaving it the same evening with the change time kept (the hubs come from the data, not a fixed list)
  // the hubs' departures in parallel (from Paris that is ~40 files; one at a time it took a round trip each)
  await Promise.all(dayLegsFrom(pivot.city).filter((l) => dayTrains(l, pivotDay).some((x) => x.arr < 24 * 60)).map((l) => departuresFrom(l.to)));
  for (const leg of dayLegsFrom(pivot.city)) {
    const trains = dayTrains(leg, pivotDay).filter((x) => x.arr < 24 * 60);
    if (!trains.length) continue;
    const short = trains.some((x) => x.arr - x.dep <= SHORT_DAY_MIN);
    if (short && leg.to !== pivot.city) {
      const day = pickDayTrain(leg, pivotDay);
      if (day) cands.set(leg.to, { city: leg.to, fits: false, kind: 'day', day }); // short day train wins over a night train
    }
    for (const dep of await departuresFrom(leg.to)) {
      const status = dep.days[pivotDay];
      if (!status || !RUNS.has(status)) continue;
      const day = trains.filter((x) => x.arr + changeFor(leg) <= minutesOf(dep.time)).pop();
      if (!day) continue;
      for (const dest of dep.dest) {
        // only the main night-train cities, so the map stays readable; any other city can be typed in the To field
        if (!dest.sleep || !HUB_RANK.has(dest.city) || dest.city === pivot.city || dest.city === leg.to) continue;
        if (isDetour(pivot.city, leg.to, dest.city)) continue;
        // a later day train to the same hub for the same night train (another operator's leg) replaces the earlier one,
        // as the trip uses the latest day train that keeps the change time
        const had = cands.get(dest.city);
        if (had && !(had.kind === 'via' && had.via === leg.to && had.opt!.dep.trip === dep.trip && had.day!.arr < day.arr)) continue;
        cands.set(dest.city, { city: dest.city, opt: { dep, dest, depDay: pivotDay, status, cat: 'on' }, fits: false, kind: 'via', via: leg.to, day });
      }
    }
  }
  if (nextStop) await Promise.all([...cands.keys()].map(departuresFrom));
  if (nextStop)
    for (const c of cands.values()) {
      const deps = await departuresFrom(c.city);
      c.fits = deps.some((d) => d.dest.some((x) => x.city === nextStop.city));
    }
  // cities already in the trip are not offered again, except the way home at the end
  for (const id of inTrip) if (swapping !== null || id !== home || stops.length < 2) cands.delete(id);
  // the train shown in the list is the train the trip uses: night train, or day train + night train via a hub
  const candPin = (c: Cand): Record<string, string> | undefined =>
    c.kind === 'night' ? { [`${last.city}~${c.city}`]: c.opt!.dep.trip } : c.kind === 'via' ? { [`${last.city}~${c.city}`]: `${c.opt!.dep.trip}@${c.via}` } : undefined;
  const KIND_RANK = { night: 0, via: 1, day: 2 } as const;
  const allCands = [...cands.values()];
  const nNight = allCands.filter((c) => c.kind === 'night').length; // direct night trains only: from Copenhagen the hubs stay offered as day stops
  const dayCands = allCands.filter((c) => c.kind === 'day');
  // night trains are the point of the site: plain day journeys are offered only where no direct night train leaves the city
  // that day, or when the traveller turns them on (kept in the link, so a shared trip looks the same)
  const dayOn = state.dayTrips || nNight === 0;
  const smallCands = allCands.filter((c) => (dayOn || c.kind !== 'day') && !MAJOR.has(c.city));
  const candList = allCands
    .filter((c) => dayOn || c.kind !== 'day')
    .filter((c) => major(c.city) || (swapping !== null && c.fits))
    .sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || Number(b.fits) - Number(a.fits) || importance(b.city) - importance(a.city));
  const homeLeg = swapping === null && stops.length > 1 && last.city !== home ? await planLeg(last.city, home, pivotDay, stops.length - 1) : null;
  const homeAsked = swapping === null && stops.length > 1 && last.city !== home;
  const homeText = (() => {
    if (!homeLeg) return '';
    if (homeLeg.day) return `${t('trip.byDay')} · ${hhmm(homeLeg.day.dep)} → ${hhmm(homeLeg.day.arr)}`;
    if (homeLeg.opt) return `${homeLeg.opt.dep.time} → ${homeLeg.opt.dest.time}`;
    const c = homeLeg.conn!;
    return `${t('conn.via', { city: cityName(c.via) })} · ${c.kind === 'dn' ? hhmm(c.day!.dep) : c.a!.dep.time} → ${connBody(c).arrTime}`;
  })();

  // caveats
  const caveats: string[] = [];
  const nightOpts = (l: Leg) => [l.opt, l.conn?.a, l.conn?.b].filter((o): o is Option => !!o);
  const used = plan.legs.flatMap(nightOpts);
  const expected = used.filter((o) => o.status === 'E').length;
  if (expected) caveats.push(t('caveat.expected', { n: expected, m: used.length, ...ttVars() }));
  for (const l of plan.legs) {
    const from = cityName(stops[l.k].city), to = cityName(stops[l.k + 1].city);
    if (!l.opt && !l.day && !l.conn) {
      caveats.push(t('caveat.broken', { from, to }));
      continue;
    }
    for (const o of nightOpts(l)) {
      const train = trips[o.dep.trip]?.train ?? '';
      const p = pattern(o.dep, o.depDay);
      if (p.unknown) caveats.push(t('caveat.unknown', { train }));
      else if (!p.daily) caveats.push(t('caveat.days', { train, days: daysList(p.runs) }));
      if (p.seasonal && p.first >= 0) caveats.push(t('caveat.season', { train, from: shortDate(p.first), to: shortDate(p.last) }));
    }
    const dt = l.day ?? l.conn?.day;
    const dtDay = l.day ? l.depDay : l.conn?.dayDay;
    if (dt && dtDay !== undefined && worksOn(dt.leg, dtDay)) caveats.push(t('caveat.works', { from: cityName(dt.leg.from), to: cityName(dt.leg.to) }));
    if (dt && dtDay !== undefined && dayLegGuess(dt.leg, dtDay)) caveats.push(t('caveat.dayGuess', { from: cityName(dt.leg.from), to: cityName(dt.leg.to), period: periodText(dt.leg) }));
  }

  // holiday period: nights in cities, nights on trains, day journeys, and what is left
  const startDay = dayIndex(state.date);
  const endsHome = stops.length > 1 && last.city === home;
  const usedNights = (endsHome ? plan.arrDay : plan.nextDay) - startDay;
  const trainNights = plan.legs.reduce((n, l) => n + legTrainNights(l), 0);
  const dayJourneys = plan.legs.filter(legHasDayTrain).length;
  const periodNights = state.end ? dayIndex(state.end) - startDay : null;
  const spare = periodNights === null ? null : periodNights - usedNights;

  const exp = stops.length > 1 ? exportPlan(stops, plan, caveats, usedNights - trainNights, trainNights, dayJourneys) : null;

  // ---- panel ----
  const stepper = (k: number, s: Stop) => `
    <div class="nights-ctl" role="group" aria-label="${esc(t('trip.nights'))}">
      <button type="button" data-act="less" data-k="${k}" aria-label="${esc(t('trip.less'))}" ${s.lo <= (k > 0 && k < stops.length - 1 ? 0 : 1) ? 'disabled' : ''}>−</button>
      <span>${esc(s.lo === s.hi ? nightsText(s.lo) : t('trip.nightsRange', { lo: s.lo, hi: s.hi }))}</span>
      <button type="button" data-act="more" data-k="${k}" aria-label="${esc(t('trip.more'))}">+</button>
      <button type="button" class="range" data-act="range" data-k="${k}" aria-pressed="${s.hi > s.lo}" title="${esc(t('trip.nightsRange', { lo: s.lo, hi: s.lo + 1 }))}">±</button>
    </div>`;
  const legHtml = (l: Leg) => pinNote(l) + legBody(l) + legSwitch(l);
  const pinNote = (l: Leg) => (l.pinMissed ? `<div class="warn">${esc(t('trip.pinMissed', { train: l.pinMissed, date: shortDate(l.depDay) }))}</div>` : '');
  const legSwitch = (l: Leg) =>
    l.altNight
      ? `<div class="leg-copy"><button type="button" class="link" data-act="usenight" data-k="${l.k}" data-train="${esc(l.altNight)}">${esc(t('trip.useNight', { train: trips[l.altNight]?.train ?? '' }))}</button></div>`
      : l.altDay
        ? `<div class="leg-copy"><button type="button" class="link" data-act="useday" data-k="${l.k}">${esc(t('trip.useDay'))}</button></div>`
        : '';
  const legBody = (l: Leg) => {
    if (l.day)
      return `<div class="leg leg-day"><div class="leg-line"><span class="train">${esc(t('trip.byDay'))}</span></div>${dayLegHtml(l.day, l.depDay)}</div>`;
    if (l.conn) {
      const c = l.conn;
      const wait = connWait(c);
      const ctl: string[] = [];
      if (c.kind === 'dn') {
        const lim = fmtDuration(changeFor(c.day!.leg));
        const btns = [
          l.canEarlier ? `<button type="button" class="btn secondary small-btn" data-act="earlier" data-k="${l.k}">${esc(t('trip.earlier', { city: cityName(c.via) }))}</button>` : '',
          l.earlier ? `<button type="button" class="btn secondary small-btn" data-act="later" data-k="${l.k}">${esc(t('trip.later'))}</button>` : '',
        ].join('');
        if (btns) ctl.push(`<div class="actions">${btns}</div>`);
        if (!l.earlier && l.tight)
          ctl.push(`<div class="small muted">${esc(t('trip.tight', { time: hhmm(l.tight.dep), wait: fmtDuration(minutesOf(c.b!.dep.time) - l.tight.arr), city: cityName(c.via), limit: lim }))}</div>`);
      }
      if (wait >= WAIT_LONG_MIN && (spare === null || spare > 0))
        ctl.push(`<div class="small note">${esc(t('trip.longWait', { h: Math.round(wait / 60), city: cityName(c.via) }))} <button type="button" class="link" data-act="overnight" data-k="${l.k}" data-via="${c.via}">${esc(t('trip.overnight', { city: cityName(c.via) }))}</button></div>`);
      return `<div class="leg leg-conn"><div class="leg-line"><span class="train">${esc(t('conn.kind.' + c.kind))} · ${esc(cityName(c.via))}</span> ${ajcBadge(ajcOf(c))}</div>${connBody(c).body}${ctl.join('')}</div>`;
    }
    if (!l.opt)
      return `<div class="leg broken"><div class="warn bad">${esc(l.noRoute ? t('trip.legNoRoute') : t('trip.legNone', { city: cityName(stops[l.k].city) }))}</div></div>`;
    const o = l.opt;
    const trip = trips[o.dep.trip];
    const p = pattern(o.dep, l.depDay);
    const book = bookLinks(trip);
    return `<div class="leg">
      <div class="leg-line"><span class="train">${esc(trip.train)}</span> <span class="status st-${o.status}">${esc(t('status.' + o.status))}</span></div>
      <div class="small">${esc(shortDate(l.depDay))} ${esc(o.dep.time)} ${esc(o.dep.station)} → ${esc(o.dest.time)}${o.dest.plus ? `<span class="plus">+${o.dest.plus}</span>` : ''} ${esc(o.dest.station)}</div>
      <div class="small runs">${stripe(p.runs)} <span class="muted">${esc(fmtDuration(o.dest.min))}</span></div>
      ${stationNotes(o)}
      ${RUNS.has(o.status) ? salesWarn(trip, l.depDay) : ''}
      <div class="small">${book}</div>
    </div>`;
  };
  const stopHtml = (s: Stop, k: number) => {
    const legIn = plan.legs[k - 1];
    const legOut = plan.legs[k];
    const info =
      legOut && legOut.extra > 0 && legOut.opt
        ? `<div class="small note">${esc(t('trip.chosen', { n: legOut.nights, train: trips[legOut.opt.dep.trip]?.train ?? '', days: daysList(pattern(legOut.opt.dep, legOut.depDay).runs) }))}</div>`
        : '';
    const arrTime = !legIn ? '' : legIn.opt ? legIn.opt.dest.time : legIn.day ? hhmm(legIn.day.arr) : legIn.conn ? connBody(legIn.conn).arrTime : '';
    const arr = arrTime ? `<span class="muted small">${esc(shortDate(legArrDay(legIn!)))} ${esc(arrTime)}</span>` : '';
    return `<li class="stop${swapping === k ? ' swapping' : ''}" data-k="${k}" style="--leg:${legColor(k)};--leg-in:${k ? legColor(k - 1) : legColor(0)}">
      <div class="stop-head"><span class="num">${k + 1}</span><span class="name">${esc(cityName(s.city))}</span>${arr}
        ${k > 0 ? `<span class="stop-acts"><button type="button" class="link" data-act="swap" data-k="${k}">${esc(t('trip.swap'))}</button><button type="button" class="x" data-act="remove" data-k="${k}" aria-label="${esc(t('trip.remove'))} ${esc(cityName(s.city))}">×</button></span>` : ''}
      </div>
      ${k > 0 ? stepper(k, s) : `<div class="small muted">${esc(t('trip.departs', { date: shortDate(dayIndex(state.date)) }))}</div>`}
      ${info}
      ${legOut ? legHtml(legOut) : ''}
      ${legOut && (legOut.opt || legOut.day || legOut.conn) ? `<div class="leg-copy"><button type="button" class="link" data-act="copyleg" data-k="${k}">${esc(t('export.copyLeg'))}</button></div>` : ''}
    </li>`;
  };
  const candRow = (c: Cand) => {
    const fits = c.fits ? ` · ${esc(t('trip.legend.fits'))}` : '';
    const dot = `<span class="dot" style="background:${c.fits || swapping === null ? (c.kind === 'night' ? COLORS.on : c.kind === 'via' ? COLORS.via : COLORS.day) : COLORS.none}"></span>`;
    let sub = '', time = '';
    if (c.kind === 'day') {
      sub = `${esc(t('trip.byDay'))} · ${esc(fmtDuration(c.day!.arr - c.day!.dep))}`;
      time = `${esc(hhmm(c.day!.dep))} → ${esc(hhmm(c.day!.arr))}`;
    } else {
      const o = c.opt!;
      sub = c.kind === 'via'
        ? `${esc(t('trip.viaSub', { city: cityName(c.via!), train: trips[o.dep.trip]?.train ?? '' }))}`
        : `${esc(trips[o.dep.trip]?.train ?? '')} · ${esc(fmtDuration(o.dest.min))}`;
      time = `${esc(c.kind === 'via' ? hhmm(c.day!.dep) : o.dep.time)} → ${esc(o.dest.time)}${o.dest.plus ? `<span class="plus">+${o.dest.plus}</span>` : ''}`;
    }
    return `<li><button class="dest" data-id="${c.city}" data-act="${swapping !== null ? 'replace' : 'add'}">
      ${dot}
      <span><span class="name">${esc(cityName(c.city))}</span><br><span class="sub">${sub}${fits}</span>${c.opt ? stationFlags(c.opt) : ''}</span>
      <span class="time">${time}</span></button></li>`;
  };

  const nextBlock =
    swapping !== null
      ? `<div class="next-box swap">
          <p>${esc(nextStop ? t('trip.swapping', { city: cityName(stops[swapping].city), next: cityName(nextStop.city) }) : t('trip.swappingLast', { city: cityName(stops[swapping].city) }))}</p>
          <button type="button" class="btn secondary" data-act="cancel">${esc(t('trip.cancel'))}</button>
          <ul class="dest-list">${candList.map(candRow).join('')}</ul>
        </div>`
      : `<div class="next-box">
          <h3>${esc(t('trip.next'))}</h3>
          ${candList.length ? `<p class="small muted">${esc(t('trip.nextHint', { date: shortDate(plan.nextDay) }))}</p>` : `<p class="small">${esc(t('trip.nextNone', { city: cityName(last.city), date: shortDate(plan.nextDay) }))}</p>`}
          ${homeLeg ? `<button type="button" class="btn wide" data-act="home">${esc(t('trip.home', { city: cityName(home) }))} · ${esc(homeText)}</button>` : homeAsked ? `<p class="small muted">${esc(t('trip.homeNone', { city: cityName(home) }))}</p>` : ''}
          ${(() => {
            const g = (kind: Cand['kind']) => {
              const xs = candList.filter((c) => c.kind === kind);
              return xs.length ? `<h4 class="grp">${esc(t('trip.grp.' + kind, { n: xs.length }))}</h4><ul class="dest-list">${xs.map(candRow).join('')}</ul>` : '';
            };
            const tog = dayCands.length && nNight
              ? `<button type="button" class="daytog" data-act="toggleday" aria-pressed="${state.dayTrips}">${esc(state.dayTrips ? t('trip.dayHide') : t('trip.dayShow', { n: dayCands.length }))}</button>`
              : '';
            return g('night') + g('via') + g('day') + smallToggle(smallCands.length) + tog;
          })()}
        </div>`;

  view().innerHTML = `
    <div class="trip-head"><h2>${esc(t('trip.title'))}</h2><button type="button" class="link" data-act="clear">${esc(t('trip.clear'))}</button></div>
    ${stops.length > 1 ? `<div class="trip-sum">
      <div>${esc(t('trip.sum', { used: usedNights, cities: usedNights - trainNights, train: trainNights, days: dayJourneys }))}</div>
      ${spare === null ? `<div class="small muted">${esc(t('trip.noPeriod'))}</div>` : spare > 0 ? `<div class="small">${esc(t(spare === 1 ? 'trip.spare1' : 'trip.spareN', { n: spare, end: shortDate(dayIndex(state.end!)) }))}</div>` : spare < 0 ? `<div class="small warn bad">${esc(t(spare === -1 ? 'trip.over1' : 'trip.overN', { n: -spare, end: shortDate(dayIndex(state.end!)) }))}</div>` : `<div class="small">${esc(t('trip.exact', { end: shortDate(dayIndex(state.end!)) }))}</div>`}
    </div>` : state.end ? `<p class="small muted">${esc(t('trip.planHint', { n: periodNights! }))}</p>` : ''}
    ${caveats.length ? `<div class="caveats"><strong>${esc(t('trip.caveats'))}</strong><ul>${caveats.map((c) => `<li>${esc(c)}</li>`).join('')}</ul><a href="?view=status" class="to-status small">${esc(t('status.link'))}</a></div>` : ''}
    <ol class="trip">${stops.map(stopHtml).join('')}</ol>
    ${nextBlock}
    ${exp ? exportBar(exp) : ''}`;
  setPrintSheet(exp);

  view().querySelectorAll<HTMLElement>('[data-act]').forEach((el) =>
    el.addEventListener('click', () => {
      const k = Number(el.dataset.k);
      const s = stops.map((x) => ({ ...x }));
      switch (el.dataset.act) {
        case 'print':
          return window.print();
        case 'share':
          return void copyText(exp!.url).then((ok) => toast(t(ok ? 'export.linkCopied' : 'export.copyFailed')));
        case 'copytext':
          return void copyText(planText(exp!, t)).then((ok) => toast(t(ok ? 'export.textCopied' : 'export.copyFailed')));
        case 'copyleg': {
          const leg = exp!.legs[k];
          return void copyText([leg.title, ...legText(leg, t)].join('\n')).then((ok) => toast(t(ok ? 'export.legCopied' : 'export.copyFailed')));
        }
        case 'ics':
          return void buildIcs(exp!, t).then((ics) => {
            download(`sleeper-atlas-${stops.map((x) => x.city.replace(/-[a-z]{2}$/, '')).join('-')}-${state.date}.ics`, ics, 'text/calendar;charset=utf-8');
            toast(t('export.icsDone'));
          });
        case 'less':
          s[k].lo = Math.max(1, s[k].lo - 1);
          s[k].hi = Math.max(s[k].lo, s[k].hi - 1);
          return setTrip(s);
        case 'more':
          s[k].lo = Math.min(14, s[k].lo + 1);
          s[k].hi = Math.min(14, s[k].hi + 1);
          return setTrip(s);
        case 'range':
          s[k].hi = s[k].hi > s[k].lo ? s[k].lo : s[k].lo + 1;
          return setTrip(s);
        case 'remove': {
          const name = cityName(s[k].city);
          s.splice(k, 1);
          return setTrip(s, { undoText: t('trip.removed', { city: name }) });
        }
        case 'swap':
          state.swap = k;
          return render(false);
        case 'cancel':
          state.swap = null;
          return render(false);
        case 'toggleday':
          return go({ dayTrips: !state.dayTrips });
        case 'togglesmall':
          return go({ allStops: !state.allStops });
        case 'clear':
          return setTrip(null, { undoText: t('trip.removed', { city: t('trip.title') }) });
        case 'home':
          s.push({ city: home, lo: DEFAULT_NIGHTS, hi: DEFAULT_NIGHTS });
          return setTrip(s);
        case 'earlier':
        case 'later': {
          const dt = { ...state.dt, [k]: Math.max(0, (state.dt[k] ?? 0) + (el.dataset.act === 'earlier' ? 1 : -1)) };
          state.dt = dt;
          writeURL(false);
          return render(false);
        }
        case 'overnight': {
          // a night in the change city instead of a long wait: it becomes a stop of its own
          const via = el.dataset.via!;
          s.splice(k + 1, 0, { city: via, lo: 1, hi: 1 });
          return setTrip(s, { undoText: t('trip.overnightDone', { city: cityName(via) }) });
        }
        case 'usenight':
        case 'useday': {
          const key = `${stops[k].city}~${stops[k + 1].city}`;
          const pins = { ...state.pins };
          if (el.dataset.act === 'usenight') pins[key] = el.dataset.train!;
          else delete pins[key];
          state.pins = pins;
          return setTrip(s);
        }
        case 'add': {
          s.push({ city: el.dataset.id!, lo: DEFAULT_NIGHTS, hi: DEFAULT_NIGHTS });
          const c = cands.get(el.dataset.id!);
          return setTrip(s, { pins: c ? candPin(c) : undefined });
        }
        case 'replace':
          s[swapping!] = { ...s[swapping!], city: el.dataset.id! };
          return setTrip(s);
      }
    })
  );
  view().querySelectorAll<HTMLButtonElement>('.dest').forEach((b) => {
    b.addEventListener('mouseenter', () => hoverRoute(b.dataset.id!));
    b.addEventListener('mouseleave', () => hoverRoute(null));
  });

  // ---- map ----
  const feats: GeoJSON.Feature[] = [];
  const routes: GeoJSON.Feature[] = [];
  const coords: [number, number][] = [];
  let i = 0;
  routeIndex = new Map();
  const ll = (id: string): [number, number] => [cityById.get(id)!.lon, cityById.get(id)!.lat];
  for (const c of candList) {
    const city = cityById.get(c.city)!;
    const color = swapping === null || c.fits ? COLORS.on : COLORS.none;
    const id = routes.length;
    const line = c.kind === 'day' ? [ll(pivot.city), ll(c.city)] : c.kind === 'via' ? [ll(pivot.city), ...pathOf(c.opt!, true)] : pathOf(c.opt!, true);
    routes.push({ type: 'Feature', id, geometry: { type: 'LineString', coordinates: line }, properties: { color, width: c.kind === 'night' ? 2 : 1.6, opacity: c.kind === 'night' ? 0.8 : 0.7, dashed: c.kind !== 'night' } });
    routeIndex.set(c.city, id);
    feats.push(cityFeature(city, { color, r: 5, opacity: 1 }, i++));
    coords.push([city.lon, city.lat]);
  }
  for (const l of plan.legs) {
    const a = cityById.get(stops[l.k].city)!, b = cityById.get(stops[l.k + 1].city)!;
    const night = (coordinates: [number, number][]) =>
      routes.push({ type: 'Feature', id: routes.length, geometry: { type: 'LineString', coordinates }, properties: { color: legColor(l.k), width: 5, opacity: 0.95 } });
    const dayLine = (x: string, y: string) =>
      routes.push({ type: 'Feature', id: routes.length, geometry: { type: 'LineString', coordinates: [ll(x), ll(y)] }, properties: { color: legColor(l.k), width: 3, opacity: 0.9, dashed: true } });
    if (l.opt) night(pathOf(l.opt, true));
    else if (l.day) dayLine(stops[l.k].city, stops[l.k + 1].city);
    else if (l.conn) {
      const c = l.conn;
      if (c.a) night(pathOf(c.a, true));
      if (c.b) night(pathOf(c.b, true));
      if (c.kind === 'dn') dayLine(stops[l.k].city, c.via);
      if (c.kind === 'nd') dayLine(c.via, stops[l.k + 1].city);
    } else routes.push({ type: 'Feature', id: routes.length, geometry: { type: 'LineString', coordinates: [[a.lon, a.lat], [b.lon, b.lat]] }, properties: { color: COLORS.bad, width: 3, opacity: 0.9, dashed: true } });
  }
  const lbl: Label[] = [];
  stops.forEach((s, k) => {
    const c = cityById.get(s.city)!;
    feats.push(cityFeature(c, { color: '#FFFFFF', r: 10, opacity: 1, stroke: k ? legColor(k - 1) : legColor(0), sw: 2.5 }, i++));
    coords.push([c.lon, c.lat]);
    lbl.push({ id: s.city, prio: k, kind: 'stop', num: k + 1 });
  });
  for (const c of candList) lbl.push({ id: c.city, prio: 100 + (1000 - importance(c.city) / 2), kind: 'main' });
  setMapData(feats, routes);
  setLabels([...lbl, ...hubLabels(new Set(lbl.map((l) => l.id))).map((l) => ({ ...l, kind: 'bg' as const }))]);
  setLegend(
    swapping !== null && nextStop
      ? [[legColor(0), t('trip.legend.leg')], [COLORS.on, t('trip.legend.fits')], [COLORS.none, t('trip.legend.other')]]
      : [
          ...plan.legs.slice(0, 4).map((l) => [legColor(l.k), `${l.k + 1}–${l.k + 2}`] as LegendItem),
          [COLORS.on, t('trip.legend.next')],
          ...smallLegend(smallCands.length),
          ...(dayCands.length && nNight
            ? [[COLORS.day, t('trip.legend.dayN', { n: dayCands.length }), { pressed: dayOn, onToggle: () => go({ dayTrips: !state.dayTrips }) }] as LegendItem]
            : []),
        ]
  );

  onCityClick = (id, ll) => {
    const k = stops.findIndex((s) => s.city === id);
    if (swapping !== null && cands.has(id)) {
      const s = stops.map((x) => ({ ...x }));
      s[swapping] = { ...s[swapping], city: id };
      return setTrip(s);
    }
    if (k > 0) {
      const s0 = stops[k];
      return cityCard(id, ll, `<span class="muted">${esc(s0.lo === s0.hi ? nightsText(s0.lo) : t('trip.nightsRange', { lo: s0.lo, hi: s0.hi }))}</span>`, [
        { label: t('trip.more'), run: () => setTrip(stops.map((x, j) => (j === k ? { ...x, lo: Math.min(14, x.lo + 1), hi: Math.min(14, x.hi + 1) } : x))) },
        { label: t('trip.less'), run: () => setTrip(stops.map((x, j) => (j === k ? { ...x, lo: Math.max(1, x.lo - 1), hi: Math.max(Math.max(1, x.lo - 1), x.hi - 1) } : x))) },
        { label: t('trip.swap'), run: () => ((state.swap = k), render(false)) },
        { label: t('trip.remove'), run: () => setTrip(stops.filter((_, j) => j !== k), { undoText: t('trip.removed', { city: cityName(id) }) }) },
      ]);
    }
    if (swapping === null && cands.has(id)) {
      const c = cands.get(id)!;
      return setTrip([...stops, { city: id, lo: DEFAULT_NIGHTS, hi: DEFAULT_NIGHTS }], { pins: candPin(c) });
    }
    if (swapping === null && id === home && homeLeg) return setTrip([...stops, { city: id, lo: DEFAULT_NIGHTS, hi: DEFAULT_NIGHTS }]);
    defaultCard(id, ll);
  };
  if (refit) fit(coords);
}

// ---------- export: print/PDF, link, e-mail, calendar ----------
// Time zone of a city, from its country (the city id ends with the country code, as in the data).
// Each of these countries has one time zone on its mainland; ONTD gives station times in local time.
const COUNTRY_TZ: Record<string, string> = {
  UK: 'Europe/London', GB: 'Europe/London', IE: 'Europe/Dublin', PT: 'Europe/Lisbon',
  ES: 'Europe/Madrid', FR: 'Europe/Paris', BE: 'Europe/Brussels', NL: 'Europe/Amsterdam', LU: 'Europe/Luxembourg',
  DE: 'Europe/Berlin', DK: 'Europe/Copenhagen', NO: 'Europe/Oslo', SE: 'Europe/Stockholm', CH: 'Europe/Zurich',
  AT: 'Europe/Vienna', IT: 'Europe/Rome', CZ: 'Europe/Prague', SK: 'Europe/Bratislava', PL: 'Europe/Warsaw',
  HU: 'Europe/Budapest', SI: 'Europe/Ljubljana', HR: 'Europe/Zagreb', BA: 'Europe/Sarajevo', RS: 'Europe/Belgrade',
  ME: 'Europe/Podgorica', MK: 'Europe/Skopje', AL: 'Europe/Tirane', XK: 'Europe/Belgrade',
  FI: 'Europe/Helsinki', EE: 'Europe/Tallinn', LV: 'Europe/Riga', LT: 'Europe/Vilnius', RO: 'Europe/Bucharest',
  BG: 'Europe/Sofia', GR: 'Europe/Athens', UA: 'Europe/Kyiv', MD: 'Europe/Chisinau', TR: 'Europe/Istanbul',
  BY: 'Europe/Minsk', RU: 'Europe/Moscow',
};
const tzOf = (city: string) => COUNTRY_TZ[(cityById.get(city)?.country ?? city.slice(-2)).toUpperCase()] ?? 'Europe/Berlin';
const exportDate = (day: number) => fmtDate(dateAt(day), { weekday: 'short', day: 'numeric', month: 'short' }).replace(/\.$/, '');

function exportNight(o: Option, fromCity: string): ExportTrain {
  const trip = trips[o.dep.trip];
  const p = pattern(o.dep, o.depDay);
  const notes: string[] = [];
  for (const st of [o.dep.station, o.dest.station]) if (stationNote(st)) notes.push(`${st}: ${stationNote(st)}`);
  if (p.unknown) notes.push(t('caveat.unknown', { train: trip.train }));
  else if (!p.daily) notes.push(t('caveat.days', { train: trip.train, days: daysList(p.runs) }));
  if (p.seasonal && p.first >= 0) notes.push(t('caveat.season', { train: trip.train, from: shortDate(p.first), to: shortDate(p.last) }));
  if (trip.note) notes.push(`${t('route.note')}: ${trip.note}`);
  const arrDay = o.depDay + o.dest.plus;
  return {
    kind: 'night',
    train: trip.train,
    operators: agenciesOf(trip).map((x) => x.a.brand),
    fromCity: cityName(fromCity), toCity: cityName(o.dest.city),
    fromStation: o.dep.station, toStation: o.dest.station,
    depIso: isoOf(dateAt(o.depDay)), depTime: o.dep.time, arrIso: isoOf(dateAt(arrDay)), arrTime: o.dest.time,
    depLabel: exportDate(o.depDay), arrLabel: exportDate(arrDay),
    fromTz: tzOf(fromCity), toTz: tzOf(o.dest.city),
    approx: false,
    duration: fmtDuration(o.dest.min),
    status: t('status.' + o.status),
    guess: o.status === 'E',
    classes: trip.classes.map((c) => t('class.' + c)),
    notes,
    links: bookingOf(trip).map((b) => ({ label: t('route.book', { operator: b.brand }), url: b.url })),
  };
}
function exportDay(d: DayTrip, day: number): ExportTrain {
  const guess = dayLegGuess(d.leg, day);
  const notes: string[] = [];
  if (guess) notes.push(t('guess.dayLeg', { period: periodText(d.leg) }));
  const w = worksOn(d.leg, day);
  if (w) notes.push((cfg.locale === 'da' && w.da) || w.en);
  if (d.approx) notes.push(t('conn.approxNote'));
  if (d.leg.note) notes.push((cfg.locale === 'da' && d.leg.note_da) || d.leg.note);
  return {
    kind: 'day',
    train: `${t('conn.dayTrain')}${d.train ? ` ${d.train}` : ''}`,
    operators: [d.leg.operator],
    fromCity: cityName(d.leg.from), toCity: cityName(d.leg.to),
    fromStation: d.leg.fromStation ?? cityName(d.leg.from), toStation: d.leg.toStation ?? cityName(d.leg.to),
    depIso: isoOf(dateAt(day)), depTime: hhmm(d.dep), arrIso: isoOf(dateAt(day)), arrTime: hhmm(d.arr),
    depLabel: exportDate(day), arrLabel: exportDate(day),
    fromTz: tzOf(d.leg.from), toTz: tzOf(d.leg.to),
    approx: d.approx,
    duration: fmtDuration(d.arr - d.dep),
    status: guess ? t('guess.short') : t('export.checked', { date: d.leg.checked }),
    guess,
    classes: [],
    notes,
    links: [{ label: t('conn.planner', { operator: d.leg.operator }), url: d.leg.url }],
  };
}
function exportLeg(l: Leg, stops: Stop[]): ExportLeg {
  const a = stops[l.k].city, b = stops[l.k + 1].city;
  const title = `${cityName(a)} → ${cityName(b)}`;
  if (l.day) return { title, kind: t('trip.byDay'), trains: [exportDay(l.day, l.depDay)], gap: [] };
  if (l.opt) return { title, kind: t('export.kind.night'), trains: [exportNight(l.opt, a)], gap: [] };
  if (l.conn) {
    const c = l.conn;
    const trains =
      c.kind === 'nn' ? [exportNight(c.a!, a), exportNight(c.b!, c.via)]
      : c.kind === 'nd' ? [exportNight(c.a!, a), exportDay(c.day!, c.dayDay!)]
      : [exportDay(c.day!, c.dayDay!), exportNight(c.b!, c.via)];
    const st = connStations(c);
    return { title, kind: `${t('conn.kind.' + c.kind)} · ${cityName(c.via)}`, trains, gap: [connGapText(c), ...(st ? [t('conn.station', { a: st[0], b: st[1] })] : [])] };
  }
  return { title, kind: '', trains: [], gap: [], missing: l.noRoute ? t('trip.legNoRoute') : t('trip.legNone', { city: cityName(a) }) };
}
function exportPlan(stops: Stop[], plan: Plan, caveats: string[], cityNights: number, trainNights: number, dayJourneys: number): ExportPlan {
  const legs = plan.legs.map((l) => exportLeg(l, stops));
  const startDay = dayIndex(state.date);
  const arrTimeOf = (l: Leg) => (l.opt ? l.opt.dest.time : l.day ? hhmm(l.day.arr) : l.conn ? connBody(l.conn).arrTime : '');
  const exportStops = stops.map((s, k) => {
    const legIn = plan.legs[k - 1], legOut = plan.legs[k];
    const when = k === 0 ? t('trip.departs', { date: exportDate(startDay) }) : legIn && arrTimeOf(legIn) ? `${exportDate(legArrDay(legIn))} ${arrTimeOf(legIn)}` : '';
    const stay = k === 0 || (k === stops.length - 1 && s.city === stops[0].city) ? '' : legOut ? nightsText(legOut.nights) : s.lo === s.hi ? nightsText(s.lo) : t('trip.nightsRange', { lo: s.lo, hi: s.hi });
    return { city: cityName(s.city), when, stay };
  });
  // one entry per booking page, with the trains to book there
  const booking = new Map<string, { operator: string; url: string; trains: string[] }>();
  for (const leg of legs)
    for (const x of leg.trains)
      x.links.forEach((link, i) => {
        const b = booking.get(link.url) ?? { operator: x.kind === 'day' ? x.operators[0] : x.operators[i] ?? x.operators[0], url: link.url, trains: [] };
        b.trains.push(`${x.train} ${x.depLabel}`);
        booking.set(link.url, b);
      });
  return {
    title: t('export.title', { route: stops.map((s) => cityName(s.city)).join(' → ') }),
    dates: `${longDate(state.date)} – ${longDate(isoOf(dateAt(plan.arrDay)))}`,
    summary: t('trip.sum', { used: cityNights + trainNights, cities: cityNights, train: trainNights, days: dayJourneys }),
    url: location.href,
    stops: exportStops,
    legs,
    caveats,
    booking: [...booking.values()],
  };
}
const exportBar = (exp: ExportPlan) => `<section class="export" aria-labelledby="export-h">
    <h3 id="export-h">${esc(t('export.heading'))}</h3>
    <div class="export-btns">
      <button type="button" class="btn secondary" data-act="print">${esc(t('export.print'))}</button>
      <button type="button" class="btn secondary" data-act="share">${esc(t('export.share'))}</button>
      <a class="btn secondary" href="${esc(mailtoHref(exp, t))}">${esc(t('export.mail'))}</a>
      <button type="button" class="btn secondary" data-act="ics">${esc(t('export.ics'))}</button>
    </div>
    <p class="small muted">${esc(t('export.hint'))} <button type="button" class="link" data-act="copytext">${esc(t('export.copyText'))}</button></p>
  </section>`;
// The print sheet is kept up to date with the trip, so the browser's own Print (Ctrl+P) prints it too
function setPrintSheet(exp: ExportPlan | null) {
  const el = document.getElementById('print-sheet');
  if (!el) return;
  el.innerHTML = exp ? printHtml(exp, t) : '';
  document.body.classList.toggle('has-print', !!exp);
}

// ---------- service status: timetable changes, guesses, known disruptions ----------
const longDate = (iso: string) => fmtDate(toDate(iso.slice(0, 10)), { day: 'numeric', month: 'long', year: 'numeric' });
const ttVars = () => {
  const tt = meta.timetable;
  return { cur: tt?.current ?? '', next: tt?.next ?? '', from: tt?.nextFrom ? longDate(tt.nextFrom) : '' };
};
const periodText = (leg: DayLeg) =>
  leg.validFrom && leg.validTo ? `${longDate(leg.validFrom)}–${longDate(leg.validTo)}` : leg.validTo ? longDate(leg.validTo) : '';
// Warning shown wherever the site shows a guess: the old timetable repeated into a year the data does not have yet
function guessWarn() {
  const tt = meta.timetable;
  const key = tt && tt.nextFrom && isoOf(new Date()) >= tt.nextFrom ? 'guess.warn.after' : 'guess.warn';
  const text = tt && tt.nextFrom ? t(key, { ...ttVars(), n: tt.active - tt.publishedNext, m: tt.active }) : t('route.dataWarn');
  return `<div class="warn">${esc(text)} <a href="?view=status" class="to-status">${esc(t('status.link'))}</a></div>`;
}
function wireStatusLinks() {
  view().querySelectorAll<HTMLAnchorElement>('a.to-status').forEach((a) =>
    a.addEventListener('click', (e) => {
      e.preventDefault();
      go({ info: true });
    })
  );
}
const statusLink = (url: string, label = t('conn.source')) => `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(label)} ↗</a>`;

function renderStatus() {
  currentDestinations = new Set();
  const tt = meta.timetable;
  const today = isoOf(new Date());
  const daysTo = (iso: string) => Math.round((toDate(iso).getTime() - toDate(today).getTime()) / dayMs);
  const parts: string[] = [];

  // 1. timetables: which one is valid, when the next starts, how much of the data is a guess
  if (tt && tt.nextFrom) {
    const nextNext = meta.timetableYears?.[String(tt.next + 1)]?.[0];
    const changeIn = daysTo(tt.nextFrom);
    const lines: string[] = [];
    if (changeIn > 0) lines.push(t('status.tt.current', { cur: tt.current, to: longDate(tt.currentTo!), next: tt.next, from: longDate(tt.nextFrom), n: changeIn }));
    else lines.push(t('status.tt.now', { next: tt.next, from: longDate(tt.nextFrom), to: longDate(tt.nextTo!) }));
    const k = tt.publishedNext;
    lines.push(k === 0 ? t('status.tt.none', { next: tt.next, m: tt.active }) : k >= tt.active ? t('status.tt.all', { next: tt.next }) : t('status.tt.some', { next: tt.next, k, m: tt.active }));
    if (tt.guessing && tt.firstGuess) lines.push(t('status.tt.guess', { n: tt.guessing, date: longDate(tt.firstGuess), cur: tt.current }));
    if (tt.undated) lines.push(t('status.tt.undated', { n: tt.undated }));
    lines.push(t('status.tt.switch', { next: tt.next }));
    if (nextNext) lines.push(t('status.tt.nextNext', { date: longDate(nextNext), year: tt.next + 1 }));
    const upd = [meta.built ? t('status.built', { date: longDate(meta.built) }) : '', meta.sourceUpdated ? t('status.sourceUpdated', { date: longDate(meta.sourceUpdated) }) : ''].filter(Boolean).join(' ');
    parts.push(`<section class="status-sec"><h3>${esc(t('status.tt.head'))}</h3>
      <div class="status-pill ${k >= tt.active ? 'ok' : 'guess'}">${esc(k >= tt.active ? t('status.pill.ok', { next: tt.next }) : t('status.pill.guess', { next: tt.next }))}</div>
      ${lines.map((l) => `<p class="small">${esc(l)}</p>`).join('')}
      <div class="night-legend"><span><i style="background:repeating-linear-gradient(90deg,var(--st-run) 0 3px,transparent 3px 5px)"></i>${esc(t('status.E'))}</span> <span class="badge warnb">${esc(t('guess.short'))}</span></div>
      ${upd ? `<p class="small muted">${esc(upd)} ${statusLink('https://github.com/Back-on-Track-eu/night-train-data', 'Open Night Train Database')}</p>` : ''}
    </section>`);
  }

  // 1b. per country: how far the official night-train timetable reaches, when the site guesses, and day-train data
  if (meta.countries) {
    let names: Intl.DisplayNames | null = null;
    try { names = new Intl.DisplayNames([cfg.locale], { type: 'region' }); } catch {}
    const cname = (code: string) => names?.of(code === 'UK' ? 'GB' : code) ?? code;
    const countryOf = (id: string) => id.slice(-2).toUpperCase();
    const rows = Object.entries(meta.countries).sort(([a], [b]) => cname(a).localeCompare(cname(b), cfg.locale));
    const row = ([code, c]: [string, NonNullable<Meta['countries']>[string]]) => {
      const night = [
        c.officialTo ? t('status.c.official', { date: longDate(c.officialTo) }) : t('status.c.noOfficial'),
        c.guessFrom ? t(c.guessFrom <= today ? 'status.c.guessNow' : 'status.c.guessFrom', { date: longDate(c.guessFrom) }) : '',
        c.undated ? t('status.c.undated', { n: c.undated }) : '',
      ].filter(Boolean).join(' · ');
      const fs = feeds.filter((f) => f.country === code);
      const okFeeds = fs.filter((f) => f.ok && f.fullUntil);
      const d: CountryDay = okFeeds.length
        ? { day: 'feed', url: okFeeds[0].page }
        : cfg.countries[code] ?? { day: 'none' };
      let day: string;
      if (d.day === 'feed') {
        const n = cfg.daylegs.filter((l) => l.feed && okFeeds.some((f) => f.id === l.feed) && (countryOf(l.from) === code || countryOf(l.to) === code)).length;
        const until = okFeeds.map((f) => f.fullUntil!).sort()[0];
        const ops = [...new Set(okFeeds.flatMap((f) => (f.operators ?? []).slice(0, 3).map((o) => o.name)))].join(', ');
        day = [
          t('status.c.feed', { n }),
          t(until < today ? 'status.c.feedOld' : 'status.c.feedTo', { date: longDate(until) }),
          okFeeds.map((f) => `${f.name}, ${f.licence}${f.stale ? ` (${t('status.c.feedStale', { date: f.fetched ? longDate(f.fetched) : '?' })})` : ''}`).join('; '),
          ops ? t('status.c.feedOps', { ops }) : '',
        ].filter(Boolean).join(' · ');
      } else if (d.day === 'hand') {
        const legs = cfg.daylegs.filter((l) => countryOf(l.from) === code || countryOf(l.to) === code);
        const tos = legs.map((l) => l.validTo).filter((x): x is string => !!x).sort();
        day = t('status.c.hand', { n: legs.length }) + (tos.length ? ` · ${t(tos[0] < today ? 'status.c.handOld' : 'status.c.handTo', { date: longDate(tos[0]) })}` : '');
      } else {
        const hz = (cfg.locale === 'da' && d.horizon_da) || d.horizon_en;
        day = t('status.c.' + d.day) + (d.source ? ` · ${d.source}` : '') + (d.licence ? `, ${d.licence}` : '') + (hz ? ` · ${t('status.c.horizon', { h: hz })}` : '');
        const failed = fs.filter((f) => !f.ok);
        if (failed.length) day += ` · ${t('status.c.feedFail', { names: failed.map((f) => f.name).join(', ') })}`;
      }
      // imported: green when the official timetable reaches at least two months ahead, amber when shorter
      const feedUntil = okFeeds.map((f) => f.fullUntil!).sort()[0];
      const soon = isoOf(new Date(toDate(today).getTime() + 60 * dayMs));
      const community = okFeeds.length > 0 && okFeeds.every((f) => f.kind === 'community');
      const pillKey = d.day === 'feed' && community ? 'feedCommunity' : d.day;
      const pill = d.day === 'feed' ? (feedUntil >= soon ? 'ok' : 'soon') : d.day === 'hand' ? 'ok' : d.day === 'open' ? 'soon' : d.day === 'none' ? 'unknown' : 'guess';
      return `<li><span><b>${esc(cname(code))}</b> <span class="muted small">${esc(t('status.c.trips', { n: c.trips }))}</span><br>
        <span class="small">${esc(t('status.c.night'))}: ${esc(night)}</span><br>
        <span class="small muted">${esc(t('status.c.day'))}: ${esc(day)}${d.url ? ` · ${statusLink(d.url)}` : ''}</span></span>
        <span class="status-pill ${pill}">${esc(t('status.c.pill.' + pillKey))}</span></li>`;
    };
    parts.push(`<section class="status-sec"><h3>${esc(t('status.c.head'))}</h3>
      <p class="small">${esc(t('status.c.body'))}</p>
      <ul class="status-list">${rows.map(row).join('')}</ul></section>`);
  }

  // 2. hand-checked day trains: which period their times were checked for
  const legs = cfg.daylegs.filter((l) => !l.feed).sort((a, b) => (a.validTo ?? '9999').localeCompare(b.validTo ?? '9999') || cityName(a.from).localeCompare(cityName(b.from)));
  const lastDay = isoOf(dateAt(meta.days - 1));
  const legRow = (l: DayLeg) => {
    let pill: string, cls: string;
    if (!l.validTo) { pill = t('status.leg.unknown'); cls = 'unknown'; }
    else if (l.validTo < today) { pill = t('status.leg.old', { date: longDate(l.validTo) }); cls = 'guess'; }
    else if (l.validTo < lastDay) { pill = t('status.leg.until', { date: longDate(l.validTo) }); cls = 'soon'; }
    else { pill = t('status.leg.ok', { date: longDate(l.validTo) }); cls = 'ok'; }
    return `<li><span><b>${esc(cityName(l.from))} → ${esc(cityName(l.to))}</b> <span class="muted">${esc(l.operator)}</span><br>
      <span class="small muted">${esc(t('conn.checked', { date: l.checked }))}${l.validFrom ? ` · ${esc(t('status.leg.period', { period: periodText(l) }))}` : ''} · ${statusLink(l.source)}</span></span>
      <span class="status-pill ${cls}">${esc(pill)}</span></li>`;
  };
  parts.push(`<section class="status-sec"><h3>${esc(t('status.day.head'))}</h3>
    <p class="small">${esc(t('status.day.body'))}</p>
    <ul class="status-list">${legs.map(legRow).join('')}</ul></section>`);

  // 3. known disruptions: hand-checked notes, track works on day legs, suspensions in the open data
  const items: string[] = [];
  for (const [id, st] of Object.entries(cfg.status)) {
    const train = trips[id]?.train ?? id;
    const brand = trips[id] ? agenciesOf(trips[id]).map((x) => x.a.brand).join(' · ') : '';
    items.push(`<li><span><b>${esc(train)}</b>${brand ? ` <span class="muted">${esc(brand)}</span>` : ''}${st.resumes ? ` · ${esc(t('next.resumes', { date: longDate(st.resumes) }))}` : ''}<br><span class="small">${esc((cfg.locale === 'da' && st.da) || st.en)}</span><br><span class="small muted">${esc(t('conn.checked', { date: st.checked }))} · ${statusLink(st.source)}</span></span></li>`);
  }
  const seenWorks = new Set<string>();
  for (const l of cfg.daylegs) {
    const w = l.works;
    if (!w || w.to < today) continue;
    const key = w.from + w.to + w.en;
    if (seenWorks.has(key)) continue;
    seenWorks.add(key);
    const pair = cfg.daylegs.filter((x) => x.works && x.works.from + x.works.to + x.works.en === key).map((x) => `${cityName(x.from)} → ${cityName(x.to)}`);
    items.push(`<li><span><b>${esc(t('status.works', { from: longDate(w.from), to: longDate(w.to) }))}</b><br><span class="small">${esc((cfg.locale === 'da' && w.da) || w.en)}</span><br><span class="small muted">${esc(pair.join(' · '))} · ${statusLink(w.source)}</span></span></li>`);
  }
  for (const s of meta.suspended ?? []) {
    if (cfg.status[s.trip]) continue;
    items.push(`<li><span><b>${esc(trips[s.trip]?.train ?? s.train)}</b> <span class="muted">${esc(agenciesOf(trips[s.trip] ?? ({ agency: '' } as Trip)).map((x) => x.a.brand).join(' · '))}</span><br><span class="small">${esc(t('status.susp.note', { note: s.note }))}</span></span></li>`);
  }
  const salesRows = Object.entries(cfg.operators)
    .filter(([id, o]) => o.sales && agencies[id])
    .map(([id, o]) => {
      const s = o.sales!;
      const next = s.kind === 'batch' ? salesNext(s) : '';
      return `<li><span><b>${esc(agencies[id].brand)}</b> · ${esc(salesSummary(s, agencies[id].brand))}<br><span class="small">${esc(loc(s))}${next ? ` ${esc(next)}` : ''}</span><br><span class="small muted">${statusLink(s.source)} · ${esc(t('sales.checked', { date: longDate(s.checked) }))}</span></span></li>`;
    });
  if (salesRows.length)
    parts.push(`<section class="status-sec"><h3>${esc(t('sales.head'))}</h3>
    <p class="small muted">${esc(t('sales.batchWhat'))}</p>
    <ul class="status-list">${salesRows.join('')}</ul>
  </section>`);
  parts.push(`<section class="status-sec"><h3>${esc(t('status.dis.head'))}</h3>
    ${items.length ? `<ul class="status-list">${items.join('')}</ul>` : `<p class="small muted">${esc(t('status.dis.none'))}</p>`}
    <p class="small muted">${esc(t('status.realtime'))}</p>
    <div class="actions">${Object.entries(cfg.operators).filter(([, o]) => o.trafficUrl).map(([id, o]) => `<a class="btn secondary" href="${esc(o.trafficUrl!)}" target="_blank" rel="noopener">${esc(t('route.traffic', { operator: agencies[id]?.brand ?? id }))} ↗</a>`).join('')}</div>
  </section>`);

  view().innerHTML = `
    <button class="back" type="button">← ${esc(t('back'))}</button>
    <h2>${esc(t('status.title'))}</h2>
    <p class="muted small">${esc(t('status.intro'))}</p>
    ${parts.join('')}`;
  view().querySelector('.back')!.addEventListener('click', () => go({ info: false }));
  introMap();
}

// ---------- navigation ----------
let renderSeq = 0;
async function render(refit = true) {
  const seq = ++renderSeq;
  actionPopup?.remove();
  const from = $<HTMLInputElement>('#city-input');
  const to = $<HTMLInputElement>('#to-input');
  const trip = state.trip;
  from.value = trip ? cityName(trip[0].city) : state.from ? cityName(state.from) : '';
  to.value = trip ? '' : state.to ? cityName(state.to) : '';
  $('#to-label').textContent = t(trip ? 'to.labelTrip' : 'to.label');
  const mode = $<HTMLSelectElement>('#mode-input');
  mode.value = trip ? 'dep' : state.mode;
  mode.disabled = !!trip;
  $('#date-label').textContent = t('date.field');
  $<HTMLInputElement>('#date-input').value = state.date;
  $('#end-field').hidden = !trip;
  const end = $<HTMLInputElement>('#end-input');
  end.value = state.end ?? '';
  end.min = isoOf(dateAt(dayIndex(state.date) + 1));
  document.body.classList.toggle('trip-mode', !!trip);
  if (!trip || state.info) setPrintSheet(null);
  if (state.info || trip || (!state.from && !state.to)) renderStrip(null);
  if (state.info) renderStatus();
  else if (trip) await renderTrip(trip, refit);
  else if (state.from && state.to) await renderRoute(state.from, state.to);
  else if (state.from) await renderFrom(state.from, refit);
  else if (state.to) await renderTo(state.to, refit);
  else renderIntro();
  if (seq !== renderSeq) return;
  wireStatusLinks();
  const swapBox = view().querySelector('.next-box.swap');
  if (swapBox) swapBox.scrollIntoView({ block: 'start' });
  else view().scrollTop = 0;
}

function go(change: Partial<typeof state>, push = true) {
  if ('from' in change || 'to' in change) dayPick.clear();
  if (!('info' in change)) state.info = false; // any other navigation leaves the status page
  Object.assign(state, change);
  if (state.from && state.from === state.to) state.to = null;
  writeURL(push);
  render();
}

function initControls() {
  const list = $<HTMLDataListElement>('#city-list');
  const byLabel = new Map<string, string>();
  const opts: string[] = [];
  for (const c of [...cities].sort((a, b) => importance(b.id) - importance(a.id))) {
    const labels = new Set([cityName(c.id), c.name, c.name_en, ...Object.values(cfg.cityNames[c.id] ?? {})]);
    for (const l of labels) {
      if (!l || byLabel.has(l.toLowerCase())) continue;
      byLabel.set(l.toLowerCase(), c.id);
      opts.push(`<option value="${esc(l)}"></option>`);
    }
  }
  list.innerHTML = opts.join('');
  const from = $<HTMLInputElement>('#city-input');
  const to = $<HTMLInputElement>('#to-input');
  const idOf = (v: string) => byLabel.get(v.trim().toLowerCase());
  const pickFrom = () => {
    const v = from.value.trim();
    if (!v) {
      if (state.trip) return setTrip(null);
      if (state.from) go({ from: null });
      return;
    }
    const id = idOf(v);
    if (!id) return;
    if (wantPlan) return startPlan(id);
    if (state.trip) {
      if (id !== state.trip[0].city) setTrip([{ city: id, lo: 0, hi: 0 }, ...state.trip.slice(1)]);
    } else if (id !== state.from) go({ from: id });
  };
  const pickTo = () => {
    const v = to.value.trim();
    if (!v) {
      if (state.to && !state.trip) go({ to: null });
      return;
    }
    const id = idOf(v);
    if (!id) return;
    if (state.trip) setTrip([...state.trip, { city: id, lo: DEFAULT_NIGHTS, hi: DEFAULT_NIGHTS }]);
    else if (id !== state.to) go({ to: id });
  };
  for (const [input, pick] of [[from, pickFrom], [to, pickTo]] as const) {
    input.addEventListener('change', pick);
    input.addEventListener('input', () => {
      // datalist selection fires input; act on exact matches and on clearing the field
      if (!input.value.trim() || idOf(input.value)) pick();
    });
  }

  const date = $<HTMLInputElement>('#date-input');
  date.min = isoOf(dateAt(1));
  date.max = isoOf(dateAt(meta.days - 2));
  date.addEventListener('change', () => {
    if (!date.value) return;
    if (state.end) state.end = isoOf(dateAt(Math.max(dayIndex(state.end), dayIndex(date.value) + 1)));
    state.date = date.value;
    writeURL(false);
    render(false);
  });
  const end = $<HTMLInputElement>('#end-input');
  end.max = isoOf(dateAt(meta.days - 1));
  end.addEventListener('change', () => {
    state.end = end.value && end.value > state.date ? end.value : null;
    writeURL(false);
    render(false);
  });
  const mode = $<HTMLSelectElement>('#mode-input');
  mode.addEventListener('change', () => {
    state.mode = mode.value === 'arr' ? 'arr' : 'dep';
    writeURL(false);
    render(false);
  });
  window.addEventListener('popstate', () => {
    readURL();
    render();
  });
  window.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement;
    if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !/INPUT|SELECT|TEXTAREA/.test(target.tagName) && state.trip && undoStack.length) {
      e.preventDefault();
      undo();
    }
    if (e.key === 'Escape' && state.swap !== null) {
      state.swap = null;
      render(false);
    }
  });
}

// Day trains imported from official timetables. Hand-checked legs win: an imported leg is only used
// for a pair of cities that has no hand-checked leg. Missing files (local dev without feeds) are fine.
async function loadDayTrains() {
  const [d, f] = await Promise.all([
    getJSON<{ start: string; patterns: string[]; legs: DayLeg[] }>('daytrains.json').catch(() => null),
    getJSON<{ feeds: FeedStatus[] }>('feeds.json').catch(() => null),
  ]);
  feeds = f?.feeds ?? [];
  if (!d) return;
  dayPatterns = d.patterns;
  dayStart = d.start;
  const hand = new Set(cfg.daylegs.map((l) => `${l.from}|${l.to}`));
  cfg.daylegs = [...cfg.daylegs, ...d.legs.filter((l) => !hand.has(`${l.from}|${l.to}`))];
}

export async function start() {
  try {
    // all at once: day trains used to wait for the other four files
    const day = loadDayTrains();
    const [m, c, tr, ag] = await Promise.all([
      getJSON<Meta>('meta.json'),
      getJSON<City[]>('cities.json'),
      getJSON<Record<string, Trip>>('trips.json'),
      getJSON<Record<string, Agency>>('agencies.json'),
    ]);
    meta = m;
    await day;
    cities = c;
    trips = tr;
    agencies = ag;
    for (const x of cities) cityById.set(x.id, x);
    MAJOR = new Set([...cfg.hubs, ...cfg.daycities.map((d) => d.id), ...cfg.destinations]);
    for (const tr of Object.values(trips)) { const st = tr.stops; if (st.length) { MAJOR.add(st[0][0] as string); MAJOR.add(st[st.length - 1][0] as string); } }
    // start cities without a night train of their own (Aarhus, Aalborg), reached by day trains to a hub
    for (const x of cfg.daycities) if (!cityById.has(x.id)) { const c = { ...x, trips: 0, dest: 0 }; cities.push(c); cityById.set(c.id, c); }
  } catch (e) {
    view().innerHTML = `<p class="warn bad">${esc(t('error.data'))}</p>`;
    console.error(e);
    return;
  }
  initMap();
  readURL();
  initControls();
  document.querySelector<HTMLAnchorElement>('#status-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    go({ info: true });
  });
  writeURL(false);
  render();
}
