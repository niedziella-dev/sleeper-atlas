# Forsinkelser, sporarbejde og aflysninger

Status 9. december 2026. Driftsinfo-siden (`?view=status`) er bygget for køreplansskift, gæt og kendte afbrydelser. Overvågning af sporarbejde (lag 1) og realtid (lag 3) er stadig plan.

## Driftsinfo-siden (bygget 9/12-2026)

Link i bunden af panelet ("Driftsinfo"/"Service status") og fra alle gæt-advarsler. Tre afsnit:

1. **Køreplaner.** Hvilken køreplan gælder, hvornår den næste starter (og om hvor mange dage), hvor mange nattog der har den nye køreplan i Open Night Train Database, fra hvilken dato siden gætter, og næste køreplansskift derefter. Tallene beregnes af `scripts/build-data.mjs` og ligger i `meta.json` under `timetable` (+ `sourceUpdated` = sidste commit i ONTD's `data/latest`, hentet via GitHub API i CI).
2. **Dagtog (tjekket i hånden).** Hver strækning i `src/data/daylegs.json` med tjekdato, kilde og den køreplansperiode tiderne er tjekket for (`validFrom`/`validTo`). Udløbet eller ikke-gyldig periode = "Gæt".
2b. **Pr. land.** For hvert land med nattog: sidste dag med offentliggjort nattogskøreplan i ONTD og første dag siden gætter (`meta.json.countries`, beregnet i `build-data.mjs` ud fra togenes stop), plus hvor dagtogstiderne kommer fra (`src/data/countries.json`: håndtjekket / åben officiel kilde klar / fællesskabsfeed / kræver registrering / uklar licens / ingen kilde, med horisont som kilden selv oplyser).
2c. **Officielle dagtogskøreplaner (fra 9/12-2026).** `scripts/build-daytrains.mjs` henter GTFS-feeds fra `scripts/feeds.json` i GitHub Actions og måler i selve filerne, hvor langt frem køreplanen er fuld (`feeds.json.fullUntil` = sidste dag med mindst halvdelen af det normale antal tog). Et land med et feed, der virker, får mærket "Officiel køreplan" med målt dato, kilde, licens og operatører. Fejler et feed, bruges den sidste gode kopi ("kunne ikke opdateres"), eller landet falder tilbage til `countries.json`.
3. **Kendte afbrydelser.** Håndtjekkede noter (`src/data/status.json`), sporarbejde på dagtogsstrækninger (`works`) og tog, som ONTD-noten siger er indstillet.

### Hvornår siden gætter

- **Nattog:** dagstatus `E` = køreplanen for det nuværende år (eller sidste års sæson) gentaget på samme ugedage, fordi det næste år ikke er i ONTD. Vises som "Gæt" i lister, på togkort og i rejseplanen, stiplet i kalenderne, og med en advarsel med link til driftsinfo. Når ONTD får den nye køreplan, skifter dagene selv til `R` ved næste byg.
- **Dagtog:** når rejsedagen ligger uden for `validFrom`–`validTo`. For importerede strækninger er `validTo` feedets `fullUntil`; derefter gentages de samme ugedage som i de sidste to offentliggjorte uger (dagsmønster `E`). Badge "Gæt" + forklaring + punkt under "Før du booker". Gæt rangeres efter bekræftede forbindelser.
- **Forsiden** viser en kort besked, så længe den næste køreplan mangler i data.

### Vedligehold

- Ved hvert køreplansskift (anden weekend i december): tilføj næste år i `TIMETABLE_YEARS` i `build-data.mjs`, og gentjek dagtogene i `daylegs.json` (opdatér `validFrom`/`validTo`, `checked`, `source`).
- Enkelt-tog med begrænsede dage: fjerde felt i `times`, fx `{"from":"2027-07-02"}` eller `{"exceptDays":[1],"exceptUntil":"2027-10-16"}` (0 = søndag).

## Hvad Open Night Train Database har

Kun fritekstfeltet `irregularities` pr. tog (planlagte afvigelser, fx "currently suspended due to construction works", "Postponed to 2027", "Does not run on 06/12,17,24"). Ingen realtid, ingen strukturerede datoer. Prototypen viser teksten ved toget og markerer tog som "Indstillet", når teksten siger suspended/postponed.

## Tre lag

1. **Planlagt sporarbejde (uger frem)**
   - Natligt job (GitHub Actions) henter ÖBB's byggeinfo-sider, fx `oebb.at/de/fahrplan/baustelleninformation` og underside for Deutsche Bahn, og gemmer en kopi.
   - Ved ændring: find Nightjet-tognumre (NJ/EN + nummer) og datoer i teksten, og omskriv til en status pr. tog og dato (sporarbejde / ændret station / kører ikke).
   - Hver ny status kontrolleres af et menneske, før den vises. Kilden linkes altid ved toget.
   - Samme mønster kan senere bruges for SJ, Snälltåget, European Sleeper, PKP Intercity m.fl.
2. **Aflysninger og indstillede linjer**: ONTD-noten (allerede i prototypen) + samme overvågning som lag 1.
3. **Realtid på rejsedagen**: nationale åbne API'er: SNCF GTFS-RT, Rejseplanen, Trafikverket, DB Timetables. Vises kun for dagens og morgendagens afgange.

## Begrænsninger

- Bookingdelen af nightjet.com sidder bag captcha og må ikke hentes automatisk.
- ÖBB's vilkår for automatisk læsning af informationssiderne er ikke tjekket. Det skal ske, før jobbet sættes i drift.
- Ingen åben samlet kilde for sporarbejde i Europa. RNE's TCR-værktøj har et offentligt kortoverblik, men ikke tognumre.

## Datamodel (forslag)

`public/data/disruptions.json`: `[{ trip, from, to, kind: "works"|"cancelled"|"changed_station", text, sourceUrl, checkedBy, checkedAt }]`. Kalenderstrengen får et nyt tegn `W` (sporarbejde) for de berørte datoer.
