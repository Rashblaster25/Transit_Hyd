# Data sources and attribution

The MIT Licence in `LICENSE` covers this project's application code. It does
not replace the licences or terms for the data and third-party components
below.

## Hyderabad bus timetable

- Bus stops, routes, patterns, frequencies, and timetable information come
  from the official TGSRTC Hyderabad city open-data GTFS feed, published via
  Open Data Telangana and served by the reclaim.city transit API:
  <https://api.reclaim.city/transit/v1>
- `src/standalone/gtfs-data.ts` is a compact bundled snapshot of that feed
  (feed version `20260201`, valid 2026-02-01 to 2031-02-01), downloaded on
  26 December 2026 from the India_GTFS mirror:
  <https://raw.githubusercontent.com/reclaimchennai/India_GTFS/main/telangana/hyderabad/bus.zip>
- The official producer copy is listed by Open Data Telangana:
  <https://data.opencity.in/dataset/88e2d145-7ec6-4666-88dd-6cf18b18312e/resource/1b0d18bb-b2fb-4a79-8ed0-1e071da5790c/download/telangana_opendata_gtfs_tgsrtc_08_february_2026.zip>

Timetable information can change. Check local stop information before
travelling, and allow extra time for traffic and service changes. This
project is not affiliated with or endorsed by TGSRTC.

## Hyderabad Metro network

- `src/standalone/metro-data.ts` is a bundled snapshot of the three
  Hyderabad Metro lines (Red, Blue, Green; 57 stations) — station order
  and coordinates from the OpenStreetMap route relations (Red 8297636,
  Blue 8297688, Green 10692235), fetched via the OSM API on
  28 December 2026. Same ODbL terms as the map data below.
- `src/metro-track-data.ts` is the track geometry of the same three
  lines (the relations' way members, stitched in running order and
  simplified at 6 m by `scripts/precompute-metro-track.mjs`), fetched
  via the OSM API on 29 December 2026, so metro legs on the route map
  follow the actual alignment between stations instead of straight
  lines. Same ODbL terms. Metro ride
  times and headways in the app are estimates, not an official metro
  timetable. This project is not affiliated with or endorsed by HMRL/L&T
  Metro Rail Hyderabad.

## Hyderabad MMTS (separate track, backup mode only)

- `src/standalone/mmts-data.ts` is a bundled snapshot for the opt-in
  MMTS backup mode (off by default; not part of the scheduled
  bus/metro pushes). Station order/codes for the core corridors were
  cross-checked against
  <https://en.wikipedia.org/wiki/Falaknuma%E2%80%93Lingampalli_route>
  and <https://www.trainhelp.in/hyderabad-mmts-local-train-time-table/>;
  station coordinates are OpenStreetMap railway station nodes fetched
  via the Overpass API on 29 December 2026 (same ODbL terms as below).
- The timetable is termini departure/arrival times from the
  trainhelp.in compilation above (accessed 29 December 2026). It is
  not an official South Central Railway feed; intermediate-station
  times are interpolated and shown as scheduled windows. Confirm on
  NTES or the station board before travelling. Medchal/Umdanagar
  extension services are not included yet. This project is not
  affiliated with or endorsed by South Central Railway / Indian
  Railways.

## Maps and road tracing

- Map data © OpenStreetMap contributors, available under the Open Database
  Licence (ODbL): <https://www.openstreetmap.org/copyright>
- Route lines are traced along roads using OSRM on OpenStreetMap data via the
  FOSSGIS routing server: <https://routing.openstreetmap.de/>
- `src/standalone/landmark-data.ts` is a precomputed snapshot of named
  OpenStreetMap places near duplicate-name bus stops (petrol pumps, hospitals,
  schools, malls, …), fetched from the Overpass API on 27 December 2026 and
  scored by `scripts/precompute-landmarks.mjs`, so the app can label twin
  stops "opposite …" / "beside …" / "near …". Same ODbL terms as above.
- The interactive map is rendered with Leaflet, © Vladimir Agafonkin and
  Leaflet contributors, under the BSD 2-Clause Licence.

## Fonts and libraries

- Nunito is distributed through Fontsource under the SIL Open Font Licence.
- React, React DOM, TanStack Query, Lucide, Zod, Vite, Tailwind CSS, and the
  other JavaScript dependencies remain under their respective open-source
  licences. See `package.json`, `package-lock.json`, and each package's
  licence file after installation.
