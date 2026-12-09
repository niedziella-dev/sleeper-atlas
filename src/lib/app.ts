import maplibregl, { type GeoJSONSource, type LngLatBoundsLike } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';

// ---------- types ----------
type City = { id: string; name: string; name_en: string; country: string; lon: number; lat: number; trips: number; dest: number };
// [cityId, station, lon, lat, arr, dep, dayOffset]
type TripStop = [string, string, number, number, string | null, string | null, number];
type Trip = { id: string; train: string; agency: string; classes: string[]; service: string; note: string; stops: TripStop[] };
type Dest = { city: string; station: string; time: string; plus: number; idx: number; min: number; sleep: boolean };
type Departure = { trip: string; station: string; time: string; idx: number; days: string; dest: Dest[] };
type Agency = { name: string; brand: string; url: string; logo: string };
type Meta = { start: string; days: number };
type Config = {
  locale: string;
  base: string;
  messages: Record<string, string>;
  cityNames: Record<string, { en?: string; da?: string }>;
  operators: Record<string, { bookingUrl?: string; trafficUrl?: string }>;
  stations: Record<string, Record<string, string>>;
};
type Category = 'before' | 'on' | 'after';
type Option = { dep: Departure; dest: Dest; depDay: number; status: string; cat: Category };

// ---------- state ----------
const cfg: Config = JSON.parse(document.getElementById('config')!.textContent!);
const M = cfg.messages;
const t = (key: string, vars: Record<string, string | number> = {}) =>
  (M[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));
const DATA = `${cfg.base}data/`;

let meta: Meta;
let cities: City[] = [];
const cityById = new Map<string, City>();
let trips: Record<string, Trip> = {};
let agencies: Record<string, Agency> = {};
const cityCache = new Map<string, Departure[]>();

const state = { from: null as string | null, to: null as string | null, date: '' };
let map: maplibregl.Map;
const COLORS = { before: '#C08214', on: '#2E7D4F', after: '#6A4C93', none: '#9AA0A6', accent: '#1E3A5F' };
const RUNS = new Set(['R', 'E', 'U']);
const STATUS_RANK: Record<string, number> = { R: 0, E: 1, U: 2, S: 3 };
const CAT_RANK: Record<Category, number> = { on: 0, before: 1, after: 2 };

// ---------- helpers ----------
const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const dayMs = 86400000;
const toDate = (iso: string) => new Date(iso + 'T00:00:00Z');
const isoOf = (d: Date) => d.toISOString().slice(0, 10);
const dayIndex = (iso: string) => Math.round((toDate(iso).getTime() - toDate(meta.start).getTime()) / dayMs);
const dateAt = (i: number) => new Date(toDate(meta.start).getTime() + i * dayMs);
const latin = (s: string) => /^[\p{Script=Latin}\s\p{P}\d]+$/u.test(s);

function cityName(id: string): string {
  const c = cityById.get(id);
  const o = cfg.cityNames[id] as Record<string, string> | undefined;
  if (o?.[cfg.locale]) return o[cfg.locale];
  if (!c) return id;
  return cfg.locale === 'en' ? c.name_en : latin(c.name) ? c.name : c.name_en;
}

const fmtDate = (d: Date, opts: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(cfg.locale, { timeZone: 'UTC', ...opts }).format(d);
const fmtDuration = (min: number) => t('duration', { h: Math.floor(min / 60), m: String(min % 60).padStart(2, '0') });

// Hand-checked note for a station that is not the city's central station
const stationNote = (station: string) => {
  const n = cfg.stations[station];
  return n ? n[cfg.locale] ?? n.en : null;
};

function agenciesOf(trip: Trip) {
  return trip.agency.split('/').map((id) => ({ id, a: agencies[id], extra: cfg.operators[id] ?? {} })).filter((x) => x.a);
}

async function getJSON<T>(path: string): Promise<T> {
  const r = await fetch(DATA + path);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}

async function departuresFrom(id: string): Promise<Departure[]> {
  if (!cityCache.has(id)) {
    try {
      cityCache.set(id, (await getJSON<{ departures: Departure[] }>(`city/${id}.json`)).departures);
    } catch {
      cityCache.set(id, []);
    }
  }
  return cityCache.get(id)!;
}

// Every way to arrive in `to` within ±1 day of the chosen date, best first.
function optionsTo(deps: Departure[], to: string, target: number): Option[] {
  const out: Option[] = [];
  for (const dep of deps) {
    for (const dest of dep.dest) {
      if (dest.city !== to) continue;
      for (const [delta, cat] of [[0, 'on'], [-1, 'before'], [1, 'after']] as [number, Category][]) {
        const depDay = target + delta - dest.plus;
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

function pathOf(o: Option): [number, number][] {
  const st = trips[o.dep.trip]?.stops ?? [];
  return st.slice(o.dep.idx, o.dest.idx + 1).map((s) => [s[2], s[3]]);
}

// ---------- URL state ----------
function readURL() {
  const p = new URLSearchParams(location.search);
  state.from = p.get('from') && cityById.has(p.get('from')!) ? p.get('from') : null;
  state.to = state.from && p.get('to') && cityById.has(p.get('to')!) ? p.get('to') : null;
  const d = p.get('date');
  state.date = d && /^\d{4}-\d\d-\d\d$/.test(d) && dayIndex(d) >= 1 && dayIndex(d) < meta.days ? d : defaultDate();
}

function writeURL(push = true) {
  const p = new URLSearchParams();
  if (state.from) p.set('from', state.from);
  if (state.to) p.set('to', state.to);
  p.set('date', state.date);
  const url = `${location.pathname}?${p}`;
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
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': ['get', 'color'],
            'line-width': ['case', ['boolean', ['feature-state', 'hover'], false], 5, ['get', 'width']],
            'line-opacity': ['get', 'opacity'],
          },
        },
        {
          id: 'cities',
          type: 'circle',
          source: 'cities',
          paint: {
            'circle-color': ['get', 'color'],
            'circle-radius': ['get', 'r'],
            'circle-stroke-color': '#FFFFFF',
            'circle-stroke-width': ['case', ['boolean', ['feature-state', 'hover'], false], 2.5, 1],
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

  const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 8 });
  let hoverId: string | number | undefined;
  map.on('mousemove', 'cities', (e) => {
    const f = e.features?.[0];
    if (!f) return;
    map.getCanvas().style.cursor = 'pointer';
    if (hoverId !== undefined) map.setFeatureState({ source: 'cities', id: hoverId }, { hover: false });
    hoverId = f.id;
    map.setFeatureState({ source: 'cities', id: hoverId! }, { hover: true });
    popup.setLngLat((f.geometry as GeoJSON.Point).coordinates as [number, number]).setHTML(f.properties.label).addTo(map);
    highlightRow(f.properties.id);
  });
  map.on('mouseleave', 'cities', () => {
    map.getCanvas().style.cursor = '';
    if (hoverId !== undefined) map.setFeatureState({ source: 'cities', id: hoverId }, { hover: false });
    hoverId = undefined;
    popup.remove();
    highlightRow(null);
  });
  map.on('click', 'cities', (e) => {
    const id = e.features?.[0]?.properties.id as string;
    if (!id) return;
    if (state.from && id !== state.from && currentDestinations.has(id)) go({ to: id });
    else go({ from: id, to: null });
  });
}

let currentDestinations = new Set<string>();

function cityFeature(c: City, props: Record<string, unknown>, i: number): GeoJSON.Feature {
  return {
    type: 'Feature',
    id: i,
    geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
    properties: { id: c.id, label: esc(cityName(c.id)), ...props },
  };
}

function setMapData(cityFeatures: GeoJSON.Feature[], routeFeatures: GeoJSON.Feature[]) {
  const apply = () => {
    (map.getSource('cities') as GeoJSONSource).setData({ type: 'FeatureCollection', features: cityFeatures });
    (map.getSource('routes') as GeoJSONSource).setData({ type: 'FeatureCollection', features: routeFeatures });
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

// ---------- views ----------
const view = () => $('#view');

function renderIntro() {
  currentDestinations = new Set();
  const ops = new Set(Object.values(trips).flatMap((x) => x.agency.split('/')));
  view().innerHTML = `
    <h2>${esc(t('intro.title'))}</h2>
    <p class="muted">${esc(t('intro.body'))}</p>
    <p class="small muted">${esc(t('intro.stats', { cities: cities.filter((c) => c.dest).length, trains: Object.keys(trips).length, operators: ops.size }))}</p>
    <h3>${cfg.locale === 'da' ? 'Populære startbyer' : 'Popular starting points'}</h3>
    <ul class="dest-list">${cities
      .filter((c) => c.dest)
      .slice(0, 12)
      .map(
        (c) => `<li><button class="dest" data-id="${c.id}"><span class="dot" style="background:var(--accent)"></span>
        <span><span class="name">${esc(cityName(c.id))}</span><br><span class="sub">${esc(t('dest.count', { n: c.dest }))}</span></span><span></span></button></li>`
      )
      .join('')}</ul>`;
  view().querySelectorAll<HTMLButtonElement>('.dest').forEach((b) => b.addEventListener('click', () => go({ from: b.dataset.id!, to: null })));

  const maxDest = Math.max(...cities.map((c) => c.dest));
  setMapData(
    cities
      .filter((c) => c.dest)
      .map((c, i) => cityFeature(c, { color: COLORS.accent, r: 2.5 + 6 * Math.sqrt(c.dest / maxDest), opacity: 0.85 }, i)),
    []
  );
  fit([[-11, 35], [32, 63]]);
}

async function renderFrom(from: string, refit = true) {
  const deps = await departuresFrom(from);
  const target = dayIndex(state.date);
  const rows = bestPerDestination(deps, target);
  currentDestinations = new Set(rows.map((r) => r.city));
  // main list: places you can sleep your way to; the rest (arrives mid-night, short hops) folded away
  const withTrain = rows.filter((r) => r.best && r.sleep);
  const without = rows.filter((r) => !(r.best && r.sleep));
  const fromCity = cityById.get(from)!;

  const row = (r: (typeof rows)[number]) => {
    const o = r.best;
    const right = o
      ? `${esc(o.dep.time)} → ${esc(o.dest.time)}${o.dest.plus ? `<span class="plus">+${o.dest.plus}</span>` : ''}<small>${esc(t('dest.departs', { date: fmtDate(dateAt(o.depDay), { weekday: 'short', day: 'numeric', month: 'short' }) }))} · ${esc(trips[o.dep.trip]?.train ?? '')}</small>`
      : '';
    return `<li><button class="dest" data-id="${r.city}">
      <span class="dot ${o ? o.cat : ''}" aria-label="${o ? esc(t('legend.' + o.cat)) : esc(t('legend.none'))}"></span>
      <span><span class="name">${esc(cityName(r.city))}</span><br><span class="sub">${o ? esc(fmtDuration(o.dest.min)) : esc(t('legend.none'))}</span>${o && stationNote(o.dep.station) ? `<br><span class="station-flag">ⓘ ${esc(t('station.from', { station: o.dep.station }))}</span>` : ''}${o && stationNote(o.dest.station) ? `<br><span class="station-flag">ⓘ ${esc(t('station.to', { station: o.dest.station }))}</span>` : ''}</span>
      <span class="time">${right}</span></button></li>`;
  };

  view().innerHTML = `
    <button class="back" type="button">← ${esc(t('back'))}</button>
    <h2>${esc(cityName(from))}</h2>
    <p class="muted small">${esc(t('dest.count', { n: rows.filter((r) => r.sleep).length }))} · ${esc(t('date.hint'))}</p>
    ${withTrain.length ? `<ul class="dest-list">${withTrain.map(row).join('')}</ul>` : `<p>${esc(t('dest.none'))}</p>`}
    ${without.length ? `<details><summary class="small muted" style="margin-top:14px;cursor:pointer">${esc(t('dest.showAll'))} (${without.length})</summary><ul class="dest-list">${without.map(row).join('')}</ul></details>` : ''}`;
  view().querySelector('.back')!.addEventListener('click', () => go({ from: null, to: null }));
  view().querySelectorAll<HTMLButtonElement>('.dest').forEach((b) => {
    b.addEventListener('click', () => go({ to: b.dataset.id! }));
    b.addEventListener('mouseenter', () => hoverRoute(b.dataset.id!));
    b.addEventListener('mouseleave', () => hoverRoute(null));
  });

  // map: start city, destinations coloured by arrival day, routes along the train's stops
  const feats: GeoJSON.Feature[] = [];
  const routes: GeoJSON.Feature[] = [];
  let i = 0;
  const coords: [number, number][] = [[fromCity.lon, fromCity.lat]];
  for (const r of rows) {
    const c = cityById.get(r.city);
    if (!c) continue;
    const main = !!(r.best && r.sleep);
    const color = main ? COLORS[r.best!.cat] : COLORS.none;
    feats.push(cityFeature(c, { color, r: main ? 5 : 3, opacity: main ? 1 : 0.55 }, i++));
    if (main) coords.push([c.lon, c.lat]);
    if (main && r.best)
      routes.push({
        type: 'Feature',
        id: routes.length,
        geometry: { type: 'LineString', coordinates: pathOf(r.best) },
        properties: { color, width: 2.2, opacity: 0.75, city: r.city },
      });
  }
  feats.push(cityFeature(fromCity, { color: COLORS.accent, r: 8, opacity: 1 }, i++));
  routeIndex = new Map(routes.map((f) => [f.properties!.city as string, f.id as number]));
  setMapData(feats, routes);
  if (refit) fit(coords);
}

let routeIndex = new Map<string, number>();
let hovered: number | undefined;
function hoverRoute(city: string | null) {
  if (hovered !== undefined) map.setFeatureState({ source: 'routes', id: hovered }, { hover: false });
  hovered = city ? routeIndex.get(city) : undefined;
  if (hovered !== undefined) map.setFeatureState({ source: 'routes', id: hovered }, { hover: true });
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
      if (dest.city === to && !byTrip.has(dep.trip))
        byTrip.set(dep.trip, { dep, dest, depDay: target - dest.plus, status: dep.days[target - dest.plus] ?? '-', cat: 'on' });
  const list = [...byTrip.values()].sort((a, b) => (RUNS.has(a.status) ? 0 : 1) - (RUNS.has(b.status) ? 0 : 1) || CAT_RANK[a.cat] - CAT_RANK[b.cat] || a.dep.time.localeCompare(b.dep.time));
  const anyExpected = list.some((o) => o.dep.days.slice(Math.max(0, o.depDay - 3), o.depDay + 11).includes('E'));

  const weekdays = t('weekday.short').split(',');
  const nightCell = (o: Option, k: number) => {
    const d = o.depDay + k;
    const s = o.dep.days[d] ?? '-';
    const date = dateAt(d);
    const wd = weekdays[(date.getUTCDay() + 6) % 7];
    const isTarget = d + o.dest.plus === target;
    return `<div class="night st-${s}${isTarget ? ' target' : ''}" title="${esc(fmtDate(date, { dateStyle: 'full' }))}: ${esc(t('status.' + s))}"><span>${esc(wd)}</span><b>${date.getUTCDate()}</b><i></i></div>`;
  };

  const card = (o: Option) => {
    const trip = trips[o.dep.trip];
    const ags = agenciesOf(trip);
    const depDate = dateAt(o.depDay);
    const arrDate = dateAt(o.depDay + o.dest.plus);
    const runs = RUNS.has(o.status);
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
      <div class="small muted">${esc(t('route.duration'))}: ${esc(fmtDuration(o.dest.min))}${runs ? ` · <span class="dot ${o.cat}"></span> ${esc(t('legend.' + o.cat))}` : ''}</div>
      ${statusWarn}
      ${[o.dep.station, o.dest.station].filter((st) => stationNote(st)).map((st) => `<div class="station-note"><strong>ⓘ ${esc(st)}:</strong> ${esc(stationNote(st)!)}</div>`).join('')}
      ${classes ? `<div class="chips">${classes}</div>` : ''}
      ${trip.note ? `<div class="warn"><strong>${esc(t('route.note'))}:</strong> ${esc(trip.note)}</div>` : ''}
      <h3>${esc(t('route.nights'))}</h3>
      <div class="nights">${Array.from({ length: 14 }, (_, k) => nightCell(o, k - 3)).join('')}</div>
      <div class="actions">${book}${traffic}</div>
      <details class="stops"><summary>${esc(t('route.stops'))} (${trip.stops.length})</summary><ol>${stops}</ol></details>
    </article>`;
  };

  view().innerHTML = `
    <button class="back" type="button">← ${esc(cityName(from))}</button>
    <h2>${esc(cityName(from))} → ${esc(cityName(to))}</h2>
    <p class="muted small">${esc(t('route.options', { n: list.length }))} · ${esc(t('route.bookHint'))}</p>
    ${anyExpected ? `<div class="warn">${esc(t('route.dataWarn'))}</div>` : ''}
    <div class="night-legend">
      <span><i style="background:var(--st-run)"></i>${esc(t('status.R'))}</span>
      <span><i style="background:repeating-linear-gradient(90deg,var(--st-run) 0 3px,transparent 3px 5px)"></i>${esc(t('status.E'))}</span>
      <span><i style="background:var(--st-unknown)"></i>${esc(t('status.U'))}</span>
      <span><i style="background:var(--st-susp)"></i>${esc(t('status.S'))}</span>
      <span><i style="background:var(--st-none)"></i>${esc(t('status.-'))}</span>
    </div>
    ${list.map(card).join('')}`;
  view().querySelector('.back')!.addEventListener('click', () => go({ to: null }));

  // map: full train paths faint, travelled leg strong
  const feats: GeoJSON.Feature[] = [];
  const routes: GeoJSON.Feature[] = [];
  const coords: [number, number][] = [];
  list.forEach((o, n) => {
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
    feats.push(cityFeature(c, { color: '#FFFFFF', r: 2.5, opacity: 1 }, i++));
  }
  feats.push(cityFeature(cityById.get(from)!, { color: COLORS.accent, r: 8, opacity: 1 }, i++));
  const best = list[0];
  feats.push(cityFeature(cityById.get(to)!, { color: best && RUNS.has(best.status) ? COLORS[best.cat] : COLORS.none, r: 8, opacity: 1 }, i++));
  currentDestinations = new Set([to]);
  setMapData(feats, routes);
  fit(coords);
}

// ---------- navigation ----------
async function render(refit = true) {
  const input = $<HTMLInputElement>('#city-input');
  input.value = state.from ? cityName(state.from) : '';
  $<HTMLInputElement>('#date-input').value = state.date;
  if (!state.from) renderIntro();
  else if (!state.to) await renderFrom(state.from, refit);
  else await renderRoute(state.from, state.to);
  view().scrollTop = 0;
}

function go(change: Partial<typeof state>, push = true) {
  Object.assign(state, change);
  if (!state.from) state.to = null;
  writeURL(push);
  render();
}

function initControls() {
  const list = $<HTMLDataListElement>('#city-list');
  const byLabel = new Map<string, string>();
  const opts: string[] = [];
  for (const c of cities) {
    if (!c.dest) continue;
    const labels = new Set([cityName(c.id), c.name, c.name_en, ...Object.values(cfg.cityNames[c.id] ?? {})]);
    for (const l of labels) {
      if (!l || byLabel.has(l.toLowerCase())) continue;
      byLabel.set(l.toLowerCase(), c.id);
      opts.push(`<option value="${esc(l)}"></option>`);
    }
  }
  list.innerHTML = opts.join('');
  const input = $<HTMLInputElement>('#city-input');
  const pick = () => {
    const id = byLabel.get(input.value.trim().toLowerCase());
    if (id && id !== state.from) go({ from: id, to: null });
  };
  input.addEventListener('change', pick);
  input.addEventListener('input', () => {
    // datalist selection fires input; only act on exact matches
    if (byLabel.has(input.value.trim().toLowerCase())) pick();
  });

  const date = $<HTMLInputElement>('#date-input');
  date.min = isoOf(dateAt(1));
  date.max = isoOf(dateAt(meta.days - 2));
  date.addEventListener('change', () => {
    if (!date.value) return;
    state.date = date.value;
    writeURL(false);
    render(false);
  });
  window.addEventListener('popstate', () => {
    readURL();
    render();
  });
}

export async function start() {
  try {
    const [m, c, tr, ag] = await Promise.all([
      getJSON<Meta>('meta.json'),
      getJSON<City[]>('cities.json'),
      getJSON<Record<string, Trip>>('trips.json'),
      getJSON<Record<string, Agency>>('agencies.json'),
    ]);
    meta = m;
    cities = c;
    trips = tr;
    agencies = ag;
    for (const x of cities) cityById.set(x.id, x);
  } catch (e) {
    view().innerHTML = `<p class="warn bad">${esc(t('error.data'))}</p>`;
    console.error(e);
    return;
  }
  initMap();
  readURL();
  initControls();
  writeURL(false);
  render();
}
