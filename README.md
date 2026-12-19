# Sleeper Atlas

Night trains across Europe, on one map. Pick a starting city, pick the day you want to arrive, and see every place you can wake up in tomorrow, coloured by whether the train arrives the day before, on, or after your day. Pick a destination to see each train's times, stops, the nights it runs, and a fee-free link to book with the operator.

Prototype. English and Danish.

## Run it

```sh
npm install
npm run data      # downloads the Open Night Train Database and writes public/data/
npm run daytrains # optional: official day-train timetables (GTFS) for the countries in scripts/feeds.json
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
| Day trains from official timetables (GTFS → legs between night-train cities, measured horizon per feed) | `scripts/build-daytrains.mjs`, sources in `scripts/feeds.json` |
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

- `feeds.json`: per day-train feed: source, licence, when fetched, operators, trains per day, and `fullUntil`, the last day with a full timetable (at least half the normal number of trains). The service status page shows it per country.
- `daytrains.json`: day trains between night-train cities from those feeds, in the shape of `src/data/daylegs.json`. Each time points to a day pattern (`1` runs, `0` does not, `E` guess after `fullUntil`: the same weekday as in the last two published weeks). A pair of cities with a hand-checked leg in `daylegs.json` keeps the hand-checked times.

Day-train feeds are downloaded from the sources themselves (where they live comes from the [Transitous feed list](https://github.com/public-transport/transitous/tree/main/feeds), CC0). Most of the hosts are blocked from the Claude cloud sandbox, so the import runs in GitHub Actions. Add a country by adding an entry to `scripts/feeds.json`.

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

Timetables: [Open Night Train Database](https://github.com/Back-on-Track-eu/night-train-data) by Back-on-Track, ODbL 1.0. Day trains: the sources and licences listed in `scripts/feeds.json` (SNCF Voyageurs ODbL, Fintraffic CC BY 4.0, Entur NLOD, OpenOV CC0, NMBS-SNCB CC BY 4.0, HŽPP, Informatică Feroviară OGL-ROU, ŽSR, NAP Slovenia CC BY-SA 4.0, gtfs.kasznia.net CC BY 4.0, livetransport.eu CC BY 4.0, Rejseplanen CC BY 4.0). Map: [Natural Earth](https://www.naturalearthdata.com/) (public domain).
