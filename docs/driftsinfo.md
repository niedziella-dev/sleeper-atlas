# Forsinkelser, sporarbejde og aflysninger

Status 8. december 2026. Plan, ikke bygget endnu.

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
