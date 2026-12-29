# Hyderabad Bus Navigator

A phone-first web app for Hyderabad's TGSRTC city bus network. Enter where you are and where you want to go; it tells you which bus to take, which stop to wait at, where to change, and where to get down.

<img src="src/assets/emblem.png" alt="Transit emblem — a T made of green, yellow and red route lines with stop dots, on black" width="160">

## What it does

- **Transit loading screen** — the app opens on the Transit logo (green route lines with stop dots on black) for about a second, then fades into the planner; tap to skip it.
- **Transit emblem icon** — the T emblem (green, yellow and red route lines with stop dots on black) is the home-screen, PWA and favicon icon, so it stays readable at small sizes where the full wordmark would not.
- **Plan** — direct buses and multimodal journeys (walk/bus + metro + last-mile bus) ranked simplest-first: vehicle changes carry a heavy penalty (a metro interchange much less), so the route with fewer changes leads unless another is faster by more than the penalty, with honest totals shown either way. Every walk leg is surfaced explicitly as its own pill — "~12 min walk · 878 m to Secunderabad West" (road-factored: the 703 m straight line is ~878 m on foot) — in the journey card, the step-by-step directions and the station strip, never hidden inside a change pill. Exact boarding stop/station, alternative buses on the same stretch, and a route map (bus legs road-traced, metro legs following the actual track alignment between stations, in line colour).
- **Nearby** — bus stops and metro stations (with line-colour dots) around your current location within a 0–3 km radius, with walking distance and the routes serving each stop. When two stops share a name (opposite sides of the road), a sub-label tells them apart the phone-call way — "opposite Indian Oil petrol pump", "beside Lakshmikala cinema" — scored by landmark category and distance from OpenStreetMap data under a two-pass gate (strict first; then, only where strict found nothing, a lower floor for bank/hospital/school and restated-name landmarks whose beside/opposite preposition separates the twins), with "Stop A / Stop B" as the fallback when no landmark is trustworthy. The same hint appears on the Plan boarding stop.
- **Routes** — look up any bus route number to see every stop in each direction on a line diagram and map, plus the three Hyderabad Metro lines (Red Miyapur–LB Nagar, Blue Nagole–Raidurg, Green JBS Parade Ground–MG Bus Station; 57 stations, bundled offline) as line-colour diagrams with interchanges marked. Metro stations and lines are searchable in Plan, Nearby and Routes.
- **Stop alerts** — start alerts for a journey (bus, metro, walk, or mixed; or after boarding) and the app tracks your location leg by leg with progress-based, monotonic stop advancement: a GPS dropout across your stop fast-forwards the card (inferred ready/get-down/passed) instead of freezing it, an elapsed-time fallback nudges short hops through a blackout, and legs auto-advance past an interchange on movement evidence — the Deboarded tap is an override, so a missed tap never kills later alerts. Walk legs never show riding telemetry, and the ETA is EMA-smoothed with hysteresis so it cannot swing wildly. Alerts land with sound and voice (plus vibration where the platform has it — iPhone Safari does not, so the card says "No buzz" and offers a one-tap Test ring before boarding). The live navigator is a compact card on a pitch-black screen to save OLED battery. Synthetic messy-trip traces: `bun scripts/simulate-ride-tracking.ts`.
- **Service-window heads-up** — no full timetable, just a notice near the edges of the service day when you plan a journey or view a route: "Service starts in 35 mins" before the first bus, "Service ends in 40 mins" before the last, and "Service has ended" with the resume time after it. Nothing is shown mid-day.
- **MMTS backup mode (separate track — not in the scheduled bus/metro pushes)** — an opt-in "Include MMTS" toggle in Plan, **off by default** on every load, so bus+metro behaviour is unchanged until you turn it on. MMTS shares tracks with express/freight and is often held 20–30 min or cancelled, so it is treated as honest backup/budget rail (₹5–₹11), never turn-up-and-go: a heavy uncertainty penalty in ranking, scheduled departure windows only (never "every X min") with "confirm on NTES/station board" on the card, tight station-walk caps with awkward approaches over 500 m flagged, and bus transfers only at the manual interchange links Secunderabad, Begumpet and Kacheguda (road-factored walk + entrance hint). Core corridors (Lingampalli–Falaknuma via Secunderabad, Hyderabad Deccan–Lingampalli, Hyderabad Deccan–Falaknuma) are bundled offline in `src/standalone/mmts-data.ts` — keep that file and the MMTS-marked sections flagged separate when syncing; station approaches still need real-world verification in Hyderabad before any deploy decision.
- **Works through data outages** — a bundled copy of the official TGSRTC timetable answers planning, nearby stops, route lookup, and frequencies even when the live bus-data service is unreachable.

Times are timetable-based, not live tracking. Bus ride times are estimates from route distance at typical city-bus speeds; metro times use station spacing and typical headways.

## Download and run it

You need [Node.js](https://nodejs.org/) 20.19 or newer (22 LTS recommended), which includes npm. Git is optional.

### Option A — Download ZIP from GitHub

1. Open this repository on GitHub.
2. Click the green **Code** button, then **Download ZIP**.
3. Unzip the downloaded file.
4. Open a terminal inside the unzipped `hyderabad-bus-navigator` folder.
5. Install dependencies and start the app:

   ```bash
   npm ci
   npm run dev
   ```

6. Open the local address Vite prints — normally <http://localhost:5173>.

### Option B — Clone with Git

```bash
git clone https://github.com/Rashblaster25/hyderabad-bus-navigator.git
cd hyderabad-bus-navigator
npm ci
npm run dev
```

Then open <http://localhost:5173>.

Stop the development server at any time with `Ctrl+C`.

## Build the production app

```bash
npm run build
npm run preview
```

`npm run build` type-checks the project and writes the finished static app to `dist/`. `npm run preview` serves that build locally, normally at <http://localhost:4173>.

The contents of `dist/` can be deployed to any static HTTPS host. There is no application server or database to run: journey planning happens in the browser, saved places and recent journeys stay in that browser's local storage, and the timetable is bundled with the app.

## Put it on your phone's home screen

The app is an installable PWA. For location, stop alerts, and installation to work properly, open it from an **HTTPS** address (or `localhost` on the same device).

### Easiest: deploy with GitHub Pages

This repository includes a manual GitHub Pages workflow.

1. On GitHub, open **Settings → Pages**.
2. Under **Build and deployment → Source**, choose **GitHub Actions**.
3. Open the **Actions** tab, select **Deploy to GitHub Pages**, and click **Run workflow**.
4. When it finishes, open the Pages URL shown by the workflow — normally `https://Rashblaster25.github.io/hyderabad-bus-navigator/`.
5. Open that URL on your phone and add it to the home screen:
   - **iPhone (Safari):** tap **Share → Add to Home Screen → Add**.
   - **Android (Chrome):** tap the **⋮** menu → **Install app** (or **Add to Home screen**), then confirm.

### Try it from your computer first

With the phone and computer on the same Wi-Fi network:

```bash
npm run dev
```

Vite prints both a local URL and a network URL. Open the network URL on the phone to try the interface. Note that browsers usually block geolocation, service workers, and PWA installation on plain-HTTP network addresses, so use the HTTPS deployment above for “use my location”, stop alerts, and home-screen installation.

## Using stop alerts

1. Plan a journey and tap **Notify me when to get down**, or open a route, tap your stop, and choose the notify option after boarding.
2. Allow location access when the browser asks.
3. Keep the app open while riding. A web app cannot track your location after it is closed.
4. **Ring** controls sound and spoken announcements. **Alert** controls vibration where available; on iPhone Safari there is no vibration API, so it reads **No buzz** — use **Test ring before you board** and keep the silent switch off.
5. Tap **Deboarded** when you get down.

If the page reloads mid-ride, the active ride is restored from local storage and tracking resumes.

## Data and privacy

- No account, sign-in, analytics, or application server.
- Saved places, recent journeys, recent route searches, alert preferences, and an in-progress ride are stored only in your browser.
- When available, the app requests timetable/search data from the reclaim.city transit API and road geometry from OSRM. Map tiles come from OpenStreetMap.
- A bundled TGSRTC timetable snapshot is included so core planning still works if the live service is down.
- Your location is used in the browser for nearby stops and stop alerts; it is not stored in this repository or sent to an app server.

See [DATA-ATTRIBUTION.md](DATA-ATTRIBUTION.md) for sources and attribution.

## Project structure

```text
.
├── public/                 PWA manifest, service worker, and icons
├── src/
│   ├── App.tsx             Plan / Nearby / Routes UI and stop alerts
│   ├── api.ts              Typed in-browser action client
│   ├── components/         Leaflet map and safe-area components
│   ├── metro-track.ts      Slices bundled track geometry between metro stations
│   ├── metro-track-data.ts Bundled OpenStreetMap metro track geometry (3 lines)
│   └── standalone/
│       ├── actions.ts      Journey-planning engine
│       ├── local-gtfs.ts   Offline timetable queries
│       ├── gtfs-data.ts    Bundled compact TGSRTC timetable
│       ├── metro-data.ts   Bundled Hyderabad Metro network (3 lines, 57 stations)
│       ├── landmark.ts     Duplicate-stop landmark hints + fallback chain
│       ├── landmark-data.ts Bundled OpenStreetMap landmark hints
│       └── runtime.ts      Browser-local saved places and recents
├── scripts/
│   ├── precompute-landmarks.mjs  Regenerates landmark-data.ts from OpenStreetMap
│   ├── precompute-metro-track.mjs Regenerates metro-track-data.ts from OpenStreetMap
│   └── landmark-diagnostics.log  Top-3 landmark candidates + scores for 15 messy stops
├── landmark_overrides.json       Hand-checked hints that survive regeneration
├── index.html
├── package.json
└── vite.config.ts
```

## Commands

| Command | What it does |
| --- | --- |
| `npm ci` | Install the exact dependency versions in `package-lock.json` |
| `npm run dev` | Start the development server |
| `npm run typecheck` | Run TypeScript checks |
| `npm run build` | Type-check and build the production app into `dist/` |
| `npm run preview` | Serve the production build locally |
| `node scripts/precompute-landmarks.mjs --gtfs src/standalone/gtfs-data.ts --out src/standalone/landmark-data.ts` | Regenerate duplicate-stop landmark hints from OpenStreetMap (reads `landmark_overrides.json`) |
| `node scripts/precompute-metro-track.mjs src/metro-track-data.ts` | Regenerate bundled metro track geometry from the OpenStreetMap route relations |
| `node scripts/precompute-landmarks.mjs --gtfs src/standalone/gtfs-data.ts --diagnostics scripts/landmark-diagnostics.log` | Log top-3 landmark candidates, scores and gate pass/fail for 15 messy stops (junctions, markets, PG corridors, sparse edges) without rewriting hints |

## Troubleshooting

- **`npm: command not found`** — install Node.js 20.19+ or 22 LTS, then reopen the terminal.
- **Port already in use** — stop the other server, or run `npm run dev -- --port 5174` and open that port instead.
- **Location does not work** — use HTTPS or `localhost`, allow location permission for the site, and make sure device location services are on.
- **Map tiles do not load** — check the internet connection. The station list still works without the map.
- **A place is not found** — pick a stop from the suggestions while typing, or try a nearby area/landmark name.
- **Alerts are silent** — check the Ring toggle, media volume, and silent mode; keep the app open while riding.

## Licence

The application code is available under the [MIT Licence](LICENSE). Bus timetable data, map data, routing data, fonts, and third-party libraries remain under their respective licences — see [DATA-ATTRIBUTION.md](DATA-ATTRIBUTION.md).

This is an independent project and is not affiliated with or endorsed by TGSRTC.
