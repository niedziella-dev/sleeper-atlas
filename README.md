# Sleeper Atlas

Night trains across Europe, on one map. Pick a starting city, pick the day you want to arrive, and see every place you can wake up in tomorrow, coloured by whether the train arrives the day before, on, or after your day. Pick a destination to see each train's times, stops, the nights it runs, and a fee-free link to book with the operator.

Prototype. English and Danish.

## Run it

```sh
npm install
npm run data      # downloads the Open Night Train Database and writes public/data/
npm run dev       # http://localhost:4321/sleeper-atlas/en/
```

`npm run data -- --start 2026-12-08 --days 180` sets the date window. `--src <dir>` reads local copies of the ONTD JSON files instead of downloading.

## How it is built

| Part | Where |
| --- | --- |
| Data build (ONTD → one file per city, weekdays turned into dates) | `scripts/build-data.mjs` |
| Pages, one per language (`/en/`, `/da/`) | `src/pages/[lang]/index.astro` |
| Map and panel logic (MapLibre, plain TypeScript, no UI framework) | `src/lib/app.ts` |
| Text per language | `src/i18n/<lang>.json`, city display names in `src/i18n/cities.json` |
| Hand-checked operator links (booking, traffic info) | `src/data/operators.json` |
| Design tokens (colours, type) | `src/styles/global.css` |
| Build data + deploy to GitHub Pages, twice a day | `.github/workflows/deploy.yml` |

### Data files (`public/data/`)

- `cities.json`: every city with a night-train stop, with coordinates and counts.
- `trips.json`: each train with its stops `[cityId, station, lon, lat, arr, dep, dayOffset]`.
- `city/<id>.json`: every departure from that city, the destinations reachable overnight, and a status string with one character per day from `meta.start`:
  - `R` runs per the published timetable
  - `E` guess: the 2026 pattern repeated into the 2027 timetable year, which ONTD has not published yet. Not confirmed.
  - `U` runs on some days, pattern not in the data ("every 2nd day")
  - `S` suspended according to the ONTD note
  - `-` does not run

A destination counts as a night you sleep through when the train arrives 05:00–13:00 local time after at least 5 hours on board. Other stops are listed separately.

### Add a language

1. Copy `src/i18n/en.json` to `src/i18n/<code>.json` and translate.
2. Import it in `src/i18n/index.ts` and add the code to `i18n.locales` in `astro.config.mjs`.
3. Add the code to `supported` in `src/pages/index.astro`.

## Known limits

- ONTD has no real-time data. Delays, construction work and cancellations need other sources, see `docs/driftsinfo.md`.
- The 2027 timetable (from 13 Dec 2026) is not in ONTD yet. Dates after 12 Dec 2026 are marked "Guess" (the 2026 pattern repeated). The service status page (`?view=status`) shows how much of the data is a guess, when the next timetable starts, which hand-checked day trains are outside their checked period, and known disruptions. See `docs/driftsinfo.md`.
- Route lines are straight between stops, not the real track.
- GitHub Pages on a **private** repository needs a paid GitHub plan (Pro/Team). On GitHub Free, make the repository public or host `dist/` elsewhere.

## Credits

Timetables: [Open Night Train Database](https://github.com/Back-on-Track-eu/night-train-data) by Back-on-Track, ODbL 1.0. Map: [Natural Earth](https://www.naturalearthdata.com/) (public domain).
