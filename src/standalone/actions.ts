// Hyderabad Bus Navigator standalone engine.
//
// Bus data comes live from the reclaim.city transit API, which serves the
// official TGSRTC (Hyderabad city) open-data GTFS timetable: 1,031 routes,
// 5,028 stops. No key required. A bundled copy of that same timetable
// (gtfs-data.ts + local-gtfs.ts) answers everything core when the live
// service is unreachable — on 26 Dec 2026 it timed out / returned
// Cloudflare 522, and swallowed fetch errors made the app claim
// Secunderabad was not in the network and that there were 0 stops
// nearby. Upstream failures are now a distinct state from "not found",
// never reported as either.
//
// IMPORTANT data-quality finding (verified 25 Dec 2026): the feed's
// stop-to-stop running times are wildly inflated (~15-30 min per stop;
// Secunderabad -> Vayupuri on the direct 16AK is listed as 312 min for a
// ~9 km, 17-stop ride). Any planner that optimises on those times ranks
// absurd multi-transfer journeys above the obvious direct bus, which is
// exactly what the upstream RAPTOR planner does. So this app does NOT trust
// feed ride durations:
//   * Direct buses are discovered by intersecting the routes departing the
//     origin stop with the routes serving the destination stop, then
//     verifying each candidate against its real stop list (board stop
//     before alight stop, both near the requested places).
//   * Ride times are estimated from the route's actual stop-to-stop
//     distance at typical Hyderabad city-bus speeds, and labelled "~".
//   * Frequencies ("every ~13 min") and next-bus times come from the
//     timetable departures feed, which is plausible.
//   * The upstream planner is only used for transfer-journey skeletons,
//     which are then re-timed with the same distance estimate and
//     re-ranked with a heavy penalty per change.
// Map lines are road-traced by `tracePaths` (OSRM/OpenStreetMap), since
// the feed has stop coordinates only and straight joins cut across blocks.

import { z } from "zod";
import { defineAction, desc, eq, schema } from "./runtime";
import {
  haversineM as localHaversineM,
  localData,
  localDepartures,
  localNearby,
  localResolve,
  localRoute,
  localSearch,
  localServiceWindow,
  patternServiceWindow,
  localStopCoords,
  localStopsNear,
  type LocalPattern,
} from "./local-gtfs";
import { boardHint, duplicateHints } from "./landmark";
import {
  METRO_EVERY_MIN,
  METRO_LINES,
  METRO_WAIT_MIN,
  findMetroStation,
  metroInterchangeLines,
  metroLine,
  metroPath,
  metroServiceWindow,
  metroStationsNear,
  searchMetroStations,
} from "./metro-data";
import {
  MMTS_PAINLESS_TRANSFERS,
  findMmtsStation,
  mmtsRide,
  mmtsStationsNear,
  searchMmtsStations,
  type MmtsStation,
} from "./mmts-data";

const API = "https://api.reclaim.city/transit/v1";
const SYSTEM = "hyderabad";

/** The live service could not be reached or answered with a server
 *  error. Distinct from "the service answered and the place/route does
 *  not exist" — conflating the two is what produced "Couldn't find
 *  Secunderabad" during the 26 Dec 2026 outage. */
class UpstreamError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "UpstreamError";
    this.status = status;
  }
}

// Circuit breaker: once the live service fails, stop waiting on it for a
// while and answer from the bundled timetable straight away. A healthy
// response closes the breaker again.
let upstreamDownUntil = 0;

async function apiGetOnce(
  path: string,
  params: Record<string, string>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const url = new URL(`${API}/${path}`);
  url.searchParams.set("system", SYSTEM);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url.toString(), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new UpstreamError("Bus data service unreachable.");
  }
  if (res.status === 404) throw new UpstreamError("Not found in the live feed.", 404);
  if (!res.ok) throw new UpstreamError(`Bus data service returned ${res.status}.`, res.status);
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    throw new UpstreamError("Bus data service sent an unreadable reply.");
  }
}

async function apiGet(
  path: string,
  params: Record<string, string>,
  timeoutMs = 7_000,
): Promise<Record<string, unknown>> {
  if (Date.now() < upstreamDownUntil) {
    throw new UpstreamError("Bus data service unreachable.");
  }
  const started = Date.now();
  try {
    const data = await apiGetOnce(path, params, timeoutMs);
    upstreamDownUntil = 0;
    return data;
  } catch (e) {
    // One retry with backoff for fast failures (connection reset, quick
    // 502/503). A timeout already burned the whole budget — retrying it
    // would just delay the offline answer, so it trips the breaker.
    const fast = Date.now() - started < 2_500;
    const retryable = e instanceof UpstreamError && e.status !== 404;
    if (fast && retryable) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const data = await apiGetOnce(path, params, timeoutMs);
        upstreamDownUntil = 0;
        return data;
      } catch (e2) {
        upstreamDownUntil = Date.now() + 90_000;
        throw e2;
      }
    }
    if (retryable) upstreamDownUntil = Date.now() + 90_000;
    throw e;
  }
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}
function arr(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Record<string, unknown>[]) : [];
}
function strArr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6_371_000;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const x = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

/** Estimated ride minutes from route distance: ~15 km/h commercial speed
 *  (4 min/km) plus a little dwell time per stop. */
function estimateRideMin(distM: number, stops: number | null): number {
  return Math.max(3, Math.round((distM / 1000) * 4.0 + (stops ?? 0) * 0.3));
}
function walkMinFor(m: number): number {
  return Math.max(1, Math.round(m / 72)); // ~4.3 km/h, m is road distance
}

/** Straight-line distance understates the walk on foot. Every
 *  displayed walk distance/time carries a 1.25x road factor unless
 *  a precomputed interchange distance is known — the 703 m
 *  straight line Secunderabad bus stop -> Secunderabad West
 *  station is ~878 m / ~12 min on foot, and the UI now says so.
 *  Search/display thresholds stay on the straight line so the
 *  same journeys are found; only the honest cost changes. */
const WALK_ROAD_FACTOR = 1.25;
function roadWalkM(straightM: number): number {
  return Math.round(straightM * WALK_ROAD_FACTOR);
}
function walkMinForStraight(straightM: number): number {
  return walkMinFor(roadWalkM(straightM));
}
const KNOWN_WALK_M: Record<string, number> = {
  "secunderabad|secunderabad west": 878,
  "secunderabad west|secunderabad": 878,
  "jbs parade ground|parade ground": 794,
  "parade ground|jbs parade ground": 794,
};
function knownWalkM(
  fromName: string | null,
  toName: string | null,
  straightM?: number,
): number | null {
  if (!fromName || !toName) return null;
  const norm = (n: string) => n.toLowerCase().replace(/\s+station$/i, "").trim();
  const known = KNOWN_WALK_M[`${norm(fromName)}|${norm(toName)}`] ?? null;
  if (known === null) return null;
  // Same-name twin stops sit hundreds of metres apart (the
  // "Secunderabad" stop south of the station is ~215 m from
  // Secunderabad West, the main one 703 m): the precomputed walk
  // only applies to the stop it was measured from, identified by
  // its straight-line distance being in the same ballpark.
  if (straightM !== undefined) {
    const expectedStraight = known / WALK_ROAD_FACTOR;
    if (straightM < expectedStraight * 0.7 || straightM > expectedStraight * 1.4) {
      return null;
    }
  }
  return known;
}
function waitMinFor(everyMin: number | null): number {
  return everyMin ? Math.min(15, Math.max(2, Math.round(everyMin / 2))) : 7;
}

// Resolve a stop name to coordinates (for map pins / walking directions).
// The bundled timetable answers instantly for real stops; the live
// service is only asked about names it alone knows (landmarks). Only
// successes are cached — caching a failure during an outage used to
// poison lookups for the page session.
const coordCache = new Map<string, { lat: number; lon: number }>();
async function stopCoords(name: string): Promise<{ lat: number; lon: number } | null> {
  const local = localStopCoords(name);
  if (local) return local;
  const key = name.toLowerCase();
  const cachedCoords = coordCache.get(key);
  if (cachedCoords) return cachedCoords;
  try {
    const data = await apiGet("stops", { q: name, limit: "5" });
    const places = arr(data.places);
    const exact = places.find((p) => str(p.name)?.toLowerCase() === key) ?? places[0];
    if (exact) {
      const lat = num(exact.lat);
      const lon = num(exact.lon);
      if (lat !== null && lon !== null) {
        const result = { lat, lon };
        coordCache.set(key, result);
        return result;
      }
    }
  } catch {
    return null;
  }
  return null;
}

// Route stop-lists are static timetable data; cache per process.
const routeCache = new Map<string, Promise<Record<string, unknown>>>();
function fetchRoute(route: string): Promise<Record<string, unknown>> {
  const key = route.toUpperCase();
  let p = routeCache.get(key);
  if (!p) {
    p = apiGet("route", { route }).catch((e) => {
      routeCache.delete(key);
      throw e;
    });
    routeCache.set(key, p);
  }
  return p;
}

interface ResolvedPlace {
  name: string | null; // null when the user gave raw coordinates
  lat: number;
  lon: number;
  query: string;
}

const LATLON_RE = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/;

type ResolveResult =
  | { kind: "place"; place: ResolvedPlace; offline: boolean }
  | { kind: "not_found" }
  | { kind: "unavailable" };

/** Resolve a typed place. The live service knows landmarks the bundled
 *  timetable does not, so it is asked first; the bundled timetable is
 *  the fallback both when it is unreachable and when it finds nothing.
 *  "unavailable" (service down, nothing offline either) is never
 *  collapsed into "not_found". */
async function resolvePlace(query: string, includeMmts = false): Promise<ResolveResult> {
  const m = LATLON_RE.exec(query.trim());
  if (m) {
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      return { kind: "place", place: { name: null, lat, lon, query }, offline: false };
    }
    return { kind: "not_found" };
  }
  // MMTS stations resolve only when the rider turned MMTS on, so
  // deployed bus/metro behaviour is unchanged with the toggle off.
  if (includeMmts) {
    const mmtsStation = findMmtsStation(query);
    if (mmtsStation) {
      return {
        kind: "place",
        place: { name: mmtsStation.name, lat: mmtsStation.lat, lon: mmtsStation.lon, query },
        offline: false,
      };
    }
  }
  const metroStation = findMetroStation(query);
  if (metroStation) {
    return {
      kind: "place",
      place: { name: metroStation.name, lat: metroStation.lat, lon: metroStation.lon, query },
      offline: false,
    };
  }
  const local = localResolve(query);
  try {
    const data = await apiGet("stops", { q: query, limit: "8" });
    const q = query.trim().toLowerCase();
    const places = arr(data.places).flatMap((p) => {
      const name = str(p.name);
      const lat = num(p.lat);
      const lon = num(p.lon);
      if (!name || lat === null || lon === null) return [];
      return [{ name, lat, lon, trips: num(p.trips_a_day) ?? 0 }];
    });
    if (places.length === 0) {
      return local
        ? { kind: "place", place: { name: local.name, lat: local.lat, lon: local.lon, query }, offline: true }
        : { kind: "not_found" };
    }
    const score = (p: (typeof places)[number]) =>
      (p.name.toLowerCase() === q ? 1_000_000 : 0) +
      (p.name.toLowerCase().startsWith(q) ? 100_000 : 0) +
      Math.min(p.trips, 50_000);
    places.sort((a, b) => score(b) - score(a));
    const best = places[0];
    if (!best) return { kind: "not_found" };
    return { kind: "place", place: { name: best.name, lat: best.lat, lon: best.lon, query }, offline: false };
  } catch (e) {
    if (local) {
      return { kind: "place", place: { name: local.name, lat: local.lat, lon: local.lon, query }, offline: true };
    }
    if (e instanceof UpstreamError && e.status === 404) return { kind: "not_found" };
    return { kind: "unavailable" };
  }
}

interface DepartureEntry {
  route: string;
  towards: string | null;
  first: string | null;
  everyMin: number | null;
}

async function fetchDepartures(stopQuery: string, time?: string): Promise<DepartureEntry[]> {
  try {
    const params: Record<string, string> = { stop: stopQuery, window_min: "240", limit: "200" };
    if (time) params.time = time;
    const data = await apiGet("departures", params);
    const timetable = (data.timetable ?? {}) as Record<string, unknown>;
    return arr(timetable.routes).flatMap((r) => {
      const route = str(r.route);
      if (!route) return [];
      return [{ route, towards: str(r.towards), first: str(r.first), everyMin: num(r.every_min) }];
    });
  } catch {
    return [];
  }
}

async function nearbyRouteNames(lat: number, lon: number): Promise<string[]> {
  try {
    const data = await apiGet("stops", { lat: String(lat), lon: String(lon), limit: "12" });
    const names = new Set<string>();
    for (const s of arr(data.stops)) {
      if ((num(s.walk_m) ?? 9999) <= 1000) for (const r of strArr(s.routes)) names.add(r);
    }
    return [...names];
  } catch {
    return [];
  }
}

interface DirectRoute {
  route: string;
  towards: string | null;
  board: string;
  boardLat: number;
  boardLon: number;
  alight: string;
  alightLat: number;
  alightLon: number;
  stops: number;
  rideMin: number;
  walkFromM: number;
  walkToM: number;
  everyMin: number | null;
  nextAt: string | null;
  tripsPerDay: number;
  score: number;
  /** First/last bus at the boarding stop (minutes since midnight,
   *  last may exceed 1440; last null when unknown). */
  serviceFirstMin: number | null;
  serviceLastMin: number | null;
  /** Every stop ridden through, board..alight inclusive — for the route map. */
  path: { name: string; lat: number; lon: number }[];
}

const BOARD_RADIUS_M = 1000;

/** Grouping key for "flag down any of these" stretches: same board
 *  and alight stop names AND the same physical stops (rounded to a
 *  ~220 m grid). Same-name twins can sit 400 m apart — merging the
 *  two "Secunderabad" stops priced one stretch's walk on the other
 *  stop's distance. Across-the-road twins still group together. */
function stretchGroupKey(r: DirectRoute): string {
  const grid = (lat: number, lon: number) =>
    `${Math.round(lat * 500)},${Math.round(lon * 500)}`;
  return `${r.board.toLowerCase()}@${grid(r.boardLat, r.boardLon)}|` +
    `${r.alight.toLowerCase()}@${grid(r.alightLat, r.alightLon)}`;
}

async function verifyDirectRoute(
  route: string,
  from: ResolvedPlace,
  to: ResolvedPlace,
  originDepartures: DepartureEntry[],
): Promise<DirectRoute | null> {
  let data: Record<string, unknown>;
  try {
    data = await fetchRoute(route);
  } catch {
    return null;
  }
  let best: DirectRoute | null = null;
  // Prefer real patterns (>=3 trips/day); only fall back to rare variants
  // when nothing regular serves the trip.
  for (const minTrips of [3, 1]) {
    for (const dir of arr(data.directions)) {
      if ((num(dir.trips_a_day) ?? 0) < minTrips) continue;
      const stops = arr(dir.stops).flatMap((s) => {
        const name = str(s.name);
        const lat = num(s.lat);
        const lon = num(s.lon);
        return name && lat !== null && lon !== null ? [{ name, lat, lon }] : [];
      });
      if (stops.length < 2) continue;
      const prefix: number[] = [0];
      for (let i = 1; i < stops.length; i++) {
        const a = stops[i - 1];
        const b = stops[i];
        prefix.push((prefix[i - 1] ?? 0) + (a && b ? haversineM(a.lat, a.lon, b.lat, b.lon) : 0));
      }
      const boardIdx = stops
        .map((s, i) => ({ i, d: haversineM(from.lat, from.lon, s.lat, s.lon) }))
        .filter((x) => x.d <= BOARD_RADIUS_M);
      const alightIdx = stops
        .map((s, i) => ({ i, d: haversineM(to.lat, to.lon, s.lat, s.lon) }))
        .filter((x) => x.d <= BOARD_RADIUS_M);
      for (const b of boardIdx) {
        for (const a of alightIdx) {
          if (a.i <= b.i) continue;
          const boardStop = stops[b.i];
          const alightStop = stops[a.i];
          if (!boardStop || !alightStop) continue;
          const rideDistM = (prefix[a.i] ?? 0) - (prefix[b.i] ?? 0);
          if (rideDistM < 250) continue;
          let score = rideDistM + (b.d + a.d) * 2.2;
          if (from.name && boardStop.name.toLowerCase() === from.name.toLowerCase()) score -= 900;
          if (to.name && alightStop.name.toLowerCase() === to.name.toLowerCase()) score -= 900;
          // Near-tie between the main pattern and a rare variant over
          // the same stretch: the regular one is the real service
          // (117 Kushaiguda->Uppal: 135-trip main pattern, not the
          // 3-trip Uppal Depot variant whose first bus is 21:21).
          score -= Math.min(num(dir.trips_a_day) ?? 0, 120) * 2;
          if (best && score >= best.score) continue;
          const towards = str(dir.towards);
          const entries = originDepartures.filter((e) => e.route === route);
          const entry =
            entries.find((e) => e.towards && towards && e.towards.toLowerCase() === towards.toLowerCase()) ??
            [...entries].sort((x, y) => (x.everyMin ?? 999) - (y.everyMin ?? 999))[0];
          const window = localServiceWindow(route, towards, boardStop.name);
          best = {
            route,
            towards,
            board: boardStop.name,
            boardLat: boardStop.lat,
            boardLon: boardStop.lon,
            alight: alightStop.name,
            alightLat: alightStop.lat,
            alightLon: alightStop.lon,
            stops: a.i - b.i,
            rideMin: estimateRideMin(rideDistM, a.i - b.i),
            walkFromM: Math.round(b.d),
            walkToM: Math.round(a.d),
            everyMin: entry?.everyMin ?? null,
            nextAt: entry?.first ?? null,
            tripsPerDay: num(dir.trips_a_day) ?? 0,
            score,
            serviceFirstMin: window?.firstMin ?? null,
            serviceLastMin: window?.lastMin ?? null,
            path: stops.slice(b.i, a.i + 1),
          };
        }
      }
    }
    if (best) break;
  }
  return best;
}

const placeSchema = z.object({
  name: z.string(),
  kind: z.string(),
  lat: z.number().nullable(),
  lon: z.number().nullable(),
  tripsPerDay: z.number().nullable(),
  /** Metro lines serving this place when it is a metro station
   *  (interchanges carry both colours); empty for bus stops. */
  metroLines: z.array(z.string()),
});

const legSchema = z.object({
  kind: z.enum(["bus", "walk", "metro", "mmts"]),
  bus: z.string().nullable(),
  /** Metro line id ("red" | "blue" | "green") on a metro leg. */
  metroLine: z.string().nullable(),
  /** Where a walk leg is heading ("Tarnaka station"), when known. */
  walkTo: z.string().nullable(),
  towards: z.string().nullable(),
  board: z.string().nullable(),
  /** Landmark sub-label telling this boarding stop apart from its
   *  same-name twin across the road ("opposite Indian Oil petrol
   *  pump"), when one honestly can. Null otherwise — see landmark.ts. */
  boardHint: z.string().nullable(),
  boardLat: z.number().nullable(),
  boardLon: z.number().nullable(),
  alight: z.string().nullable(),
  alightLat: z.number().nullable(),
  alightLon: z.number().nullable(),
  stops: z.number().nullable(),
  everyMin: z.number().nullable(),
  rideMin: z.number().nullable(),
  alsoWorks: z.array(z.string()),
  walkMin: z.number().nullable(),
  walkM: z.number().nullable(),
  walkRole: z.string().nullable(),
  /** First/last bus at this leg's boarding stop, minutes since
   *  midnight (last may exceed 1440). For the service-window notice
   *  near the start/end of the service day; null when unknown. */
  serviceFirstMin: z.number().nullable(),
  serviceLastMin: z.number().nullable(),
  /** MMTS backup legs only (separate track): the specific scheduled
   *  wait for the next train — never an "every X min" headway — and
   *  the next scheduled departure windows at the boarding station.
   *  Windows, not points: intermediate times are interpolated and
   *  the timetable itself is a snapshot, so zero fake precision. */
  waitMin: z.number().nullable().optional(),
  trainNo: z.string().nullable().optional(),
  scheduledWindows: z.array(z.object({
    trainNo: z.string(),
    startMin: z.number(),
    endMin: z.number(),
  })).optional(),
  scheduledArrivalMin: z.number().nullable().optional(),
  /** Explicit approach guidance where honesty needs it: awkward
   *  station approaches over 500 m, on the walk leg itself. */
  note: z.string().nullable().optional(),
  /** MMTS backup legs only: the short entrance hint for the
   *  boarding station (shown on the wait card) and for the alighting
   *  station (shown only on the get-down step) — never both together
   *  on the boarding card. Null where no painless transfer is known. */
  boardNote: z.string().nullable().optional(),
  alightNote: z.string().nullable().optional(),
  /** Stops ridden through on a bus leg (board..alight), for the route map. */
  path: z.array(z.object({ name: z.string(), lat: z.number(), lon: z.number() })),
});

type Leg = z.infer<typeof legSchema>;

const directRouteSchema = z.object({
  route: z.string(),
  towards: z.string().nullable(),
  everyMin: z.number().nullable(),
  nextAt: z.string().nullable(),
  stops: z.number(),
  rideMin: z.number(),
  serviceFirstMin: z.number().nullable(),
  serviceLastMin: z.number().nullable(),
});

const optionSchema = z.object({
  label: z.string(),
  totalMin: z.number().nullable(),
  walkMin: z.number().nullable(),
  waitMin: z.number().nullable(),
  rideMin: z.number().nullable(),
  changes: z.number(),
  everyMin: z.number().nullable(),
  nextBusAt: z.string().nullable(),
  /** Service window of the first bus leg at its boarding stop; for a
   *  direct group, the earliest first / latest last across the group
   *  ("flag down any of these" — service runs while any of them does). */
  serviceFirstMin: z.number().nullable(),
  serviceLastMin: z.number().nullable(),
  /** Hard service-window gate verdict for the departure time asked
   *  about, set by annotateService before the option is returned:
   *  "running", "last-chance" (just past the last bus/train, inside
   *  the small grace window), "ended" or "not-started". Ended and
   *  not-started options never lead — the client folds them into a
   *  collapsed section at the bottom. */
  serviceState: z.enum(["running", "last-chance", "ended", "not-started"]).optional(),
  /** Plain-words reason for a non-running state ("Last 37 was
   *  ~8:02 pm from Shopping Complex"), null when running. */
  serviceNote: z.string().nullable().optional(),
  directRoutes: z.array(directRouteSchema),
  /** True when this option rides MMTS (backup mode, opt-in only). */
  backup: z.boolean().optional(),
  legs: z.array(legSchema),
});

type JourneyOption = z.infer<typeof optionSchema>;

function legBoardHint(
  board: string | null,
  lat: number | null,
  lon: number | null,
): string | null {
  return board && lat !== null && lon !== null ? boardHint(board, lat, lon) : null;
}

/* Ranking penalties, in minute-equivalents. Riders strongly prefer
 * fewer vehicles: changing between bus and metro (or bus to bus)
 * means a new stop to find, a new wait, a new fare — so it costs
 * heavily against raw journey time. A metro interchange is the same
 * system, same ticket, frequent trains, so it counts much less.
 * This is what makes e.g. Vayupuri -> LB Nagar lead with
 * 16A to Secunderabad, walk to Secunderabad West, Green line,
 * change at MG Bus Station, Red line to LB Nagar (one mode change
 * + one interchange) over Bus + Metro + Bus via Nagole (two mode
 * changes), even when the three-vehicle option is faster on paper.
 * A genuinely much faster multi-change option can still win: it
 * just has to beat the simpler journey by more than the penalty
 * difference, not by a minute or two. (24 -> 27 on 29 Dec 2026:
 * once access/egress buses were priced as flag-down-any groups,
 * the three-vehicle Nagole option's honest total dropped enough
 * to sneak back ahead of the simpler Bus + Metro route by a
 * fraction of a point; the rider's own suggested nudge.) */
const VEHICLE_CHANGE_PENALTY_MIN = 27;
const METRO_INTERCHANGE_PENALTY_MIN = 5;
/** MMTS uncertainty penalty (separate track, backup mode): shared
 *  tracks, 20-30+ min holds, random cancellations. Even with the
 *  toggle on, an MMTS journey must beat bus+metro by more than this
 *  on honest total time before it can lead — it is a deliberate
 *  budget choice, never an accidental suggestion. */
const MMTS_UNCERTAINTY_PENALTY_MIN = 40;

function changePenaltyMin(legs: Leg[]): number {
  const vehicles = legs.filter((l) => l.kind !== "walk");
  let penalty = 0;
  for (let i = 1; i < vehicles.length; i++) {
    const prev = vehicles[i - 1];
    const next = vehicles[i];
    if (!prev || !next) continue;
    penalty += prev.kind === "metro" && next.kind === "metro"
      ? METRO_INTERCHANGE_PENALTY_MIN
      : VEHICLE_CHANGE_PENALTY_MIN;
  }
  return penalty;
}

/* ---------------- Hard service-window gate ----------------
   Service windows used to render as a badge after ranking, so at
   21:30 a journey whose first bus last ran at 20:02 could still
   lead the list. Now every candidate leg — bus first/last at its
   boarding stop, metro first/last train model — is checked
   against the time the rider would actually board it (departure
   plus the walk/wait/ride before it) BEFORE ranking, and the
   verdict is a massive minute-equivalent penalty in every score:
   an ended or not-yet-started journey can never outrank a running
   one, and the client folds it into a collapsed "Ended for today"
   section. The one softening is a small grace window just past
   the last bus/train ("last chance" — timetables go stale and
   last buses run late), clearly labelled and still ranked below
   anything actually running. Boarding shortly before the first
   bus/train is a real wait, so it is scored as one. */

const SERVICE_GRACE_MIN = 15;
const LAST_CHANCE_PENALTY_MIN = 600;
const ENDED_PENALTY_MIN = 9999;
const FIRST_SERVICE_WAIT_MAX_MIN = 60;

type ServiceState = "running" | "last-chance" | "ended" | "not-started";

interface ServiceAssessment {
  state: ServiceState;
  /** 0 running, 1 last-chance, 2 ended/not-started. */
  tier: number;
  penaltyMin: number;
  note: string | null;
}

function fmtClockMin(min: number): string {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  const suffix = h >= 12 ? "pm" : "am";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m % 60).padStart(2, "0")} ${suffix}`;
}

interface WindowVerdict {
  state: ServiceState;
  tier: number;
  penaltyMin: number;
  /** The first/last minute the verdict hangs on, for the note. */
  boundaryMin: number | null;
  /** Minutes to that boundary; breaks ended vs not-started ties. */
  distanceMin: number;
}

/** Is boarding at `boardMin` inside [firstMin, lastMin]? Windows
 *  are minutes since midnight with last possibly past 1440, and
 *  boarding can fall either side of midnight, so yesterday's,
 *  today's and tomorrow's windows are all tried and the best
 *  verdict wins. Unknown windows never gate. */
function windowVerdict(
  firstMin: number | null,
  lastMin: number | null,
  boardMin: number,
): WindowVerdict {
  if (firstMin === null && lastMin === null) {
    return { state: "running", tier: 0, penaltyMin: 0, boundaryMin: null, distanceMin: 0 };
  }
  let best: WindowVerdict | null = null;
  for (const shift of [-1440, 0, 1440]) {
    const first = firstMin !== null ? firstMin + shift : null;
    const last = lastMin !== null ? lastMin + shift : null;
    let verdict: WindowVerdict;
    if (first !== null && boardMin < first) {
      const startsIn = first - boardMin;
      verdict = startsIn <= FIRST_SERVICE_WAIT_MAX_MIN
        ? { state: "running", tier: 0, penaltyMin: startsIn, boundaryMin: first, distanceMin: startsIn }
        : { state: "not-started", tier: 2, penaltyMin: ENDED_PENALTY_MIN, boundaryMin: first, distanceMin: startsIn };
    } else if (last !== null && boardMin > last) {
      const pastLast = boardMin - last;
      verdict = pastLast <= SERVICE_GRACE_MIN
        ? { state: "last-chance", tier: 1, penaltyMin: LAST_CHANCE_PENALTY_MIN, boundaryMin: last, distanceMin: pastLast }
        : { state: "ended", tier: 2, penaltyMin: ENDED_PENALTY_MIN, boundaryMin: last, distanceMin: pastLast };
    } else {
      verdict = { state: "running", tier: 0, penaltyMin: 0, boundaryMin: null, distanceMin: 0 };
    }
    if (
      !best ||
      verdict.tier < best.tier ||
      (verdict.tier === best.tier && verdict.distanceMin < best.distanceMin)
    ) {
      best = verdict;
    }
  }
  return best as WindowVerdict;
}

function legServiceLabel(leg: Leg): string {
  if (leg.kind === "mmts") return "MMTS train";
  if (leg.kind === "metro") {
    const line = leg.metroLine
      ? `${leg.metroLine.charAt(0).toUpperCase()}${leg.metroLine.slice(1)} line`
      : "metro";
    return `${line} train`;
  }
  return leg.bus ?? "bus";
}

/** Gate verdict for a whole journey at a departure time: walk the
 *  legs in order, checking each vehicle leg's service window at
 *  the minute the rider would reach its boarding stop/station.
 *  The worst leg decides the state; waiting-for-first-service
 *  minutes add up. */
function assessOption(option: JourneyOption, departMin: number): ServiceAssessment {
  let elapsed = 0;
  let worst: ServiceAssessment = { state: "running", tier: 0, penaltyMin: 0, note: null };
  let waitPenalty = 0;
  for (const leg of option.legs) {
    if (leg.kind === "walk") {
      elapsed += leg.walkMin ?? 0;
      continue;
    }
    // A direct group is "flag down any of these": service runs
    // while any route in the group does, so the group's union
    // window gates it, not just the primary route's.
    const isDirectGroup = option.directRoutes.length > 0 && leg.kind === "bus";
    const firstMin = isDirectGroup ? option.serviceFirstMin : leg.serviceFirstMin;
    const lastMin = isDirectGroup ? option.serviceLastMin : leg.serviceLastMin;
    const verdict = windowVerdict(firstMin, lastMin, departMin + elapsed);
    if (verdict.tier === 0) waitPenalty += verdict.penaltyMin;
    if (verdict.tier > worst.tier) {
      const label = isDirectGroup ? "bus on this stretch" : legServiceLabel(leg);
      const from = leg.board ? ` from ${leg.board}` : "";
      const boundary = verdict.boundaryMin !== null ? fmtClockMin(verdict.boundaryMin) : "";
      const note =
        verdict.state === "last-chance"
          ? `Last chance — the last ${label} was ~${boundary}${from}. Timetables go stale and last services run late, so it may still come, but don't count on it.`
          : verdict.state === "ended"
            ? `Service has ended for today — the last ${label} was ~${boundary}${from}.`
            : `Not running yet — the first ${label} is ~${boundary}${from}.`;
      worst = { state: verdict.state, tier: verdict.tier, penaltyMin: verdict.penaltyMin, note };
    }
    elapsed += (leg.waitMin ?? waitMinFor(leg.everyMin)) + (leg.rideMin ?? 0);
  }
  return {
    ...worst,
    penaltyMin: worst.penaltyMin + (worst.tier === 0 ? waitPenalty : 0),
  };
}

function serviceTier(option: JourneyOption, departMin: number): number {
  return assessOption(option, departMin).tier;
}

/** Stamp each option with its gate verdict for the client. */
function annotateService(options: JourneyOption[], departMin: number): JourneyOption[] {
  for (const option of options) {
    const assessment = assessOption(option, departMin);
    option.serviceState = assessment.state;
    option.serviceNote = assessment.note;
  }
  return options;
}

/** Keep the running/last-chance options (already ranked) plus a
 *  couple of ended ones for the collapsed section — ended options
 *  never crowd a running one out of the list. */
function capOptions(options: JourneyOption[], departMin: number): JourneyOption[] {
  const mainPool = options.filter((o) => serviceTier(o, departMin) < 2);
  const main = mainPool.slice(0, 4);
  // An opted-in MMTS backup option the rider asked to see is never
  // capped away; it rides as an extra deliberate-choice slot.
  const backup = mainPool.find((o) => o.backup);
  if (backup && !main.includes(backup)) main.push(backup);
  const endedPool = options.filter((o) => serviceTier(o, departMin) >= 2);
  const ended = endedPool.slice(0, 2);
  const endedBackup = endedPool.find((o) => o.backup);
  if (!backup && endedBackup && !ended.includes(endedBackup)) ended.push(endedBackup);
  return [...main, ...ended];
}

/** Departure minute for gating: the requested leave time, else
 *  now in Asia/Kolkata (bus and metro times are IST). */
function departMinute(time: string | undefined): number {
  if (time) {
    const [h = "0", m = "0"] = time.split(":");
    return Number(h) * 60 + Number(m);
  }
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const h = Number(parts.find((part) => part.type === "hour")?.value ?? 0);
  const m = Number(parts.find((part) => part.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

/** Distance actually ridden on a vehicle leg, from its stop/station
 *  path (straight board->alight when no path is known). */
function legPathM(leg: Leg): number {
  if (leg.path.length >= 2) {
    let distM = 0;
    for (let i = 1; i < leg.path.length; i++) {
      const a = leg.path[i - 1];
      const b = leg.path[i];
      if (a && b) distM += haversineM(a.lat, a.lon, b.lat, b.lon);
    }
    return distM;
  }
  return leg.boardLat !== null && leg.boardLon !== null &&
      leg.alightLat !== null && leg.alightLon !== null
    ? haversineM(leg.boardLat, leg.boardLon, leg.alightLat, leg.alightLon)
    : 0;
}

/** Circuitousness penalty, in minute-equivalents. Riding far out of
 *  the way and back — e.g. Vayupuri -> Mettuguda, Blue line west to
 *  Ameerpet, Red line back east to New Market, ~28 km ridden for a
 *  ~13 km trip — used to cost nothing beyond its (already counted)
 *  ride time, so saving a transfer walk could make a big detour
 *  lead over the direct corridor (bus to Secunderabad, walk to
 *  Secunderabad West, Green line to MG Bus Station, Red line to
 *  New Market, ~18 km). Riders feel that backtracking as wrongness
 *  beyond the minutes: the interchange is crowded, the direction
 *  feels backwards, and a missed connection strands them further
 *  from where they are going. Journeys whose ridden distance is
 *  within ~1.6x the straight-line trip (normal road/rail winding —
 *  a winding bus access leg plus two metro lines is ~1.6x)
 *  pay nothing; beyond that the penalty grows with the excess. */
function detourPenaltyMin(
  option: JourneyOption,
  from: { lat: number; lon: number } | null,
  to: { lat: number; lon: number } | null,
): number {
  if (!from || !to) return 0;
  const straightM = haversineM(from.lat, from.lon, to.lat, to.lon);
  if (straightM < 1500) return 0;
  const riddenM = option.legs
    .filter((l) => l.kind !== "walk")
    .reduce((sum, l) => sum + legPathM(l), 0);
  if (riddenM === 0) return 0;
  const excess = riddenM / straightM - 1.6;
  return excess > 0 ? Math.min(30, excess * 22) : 0;
}

/** One ranking score for every journey kind, so bus-only, metro and
 *  mixed options compete on the same terms: honest total time, the
 *  change penalties above, a mild dislike of walking, a detour
 *  penalty for riding out of the way and back, a small simplicity
 *  credit for a direct bus — and the service-window gate penalty,
 *  so nothing expired can ever lead. */
function journeyScore(
  option: JourneyOption,
  departMin: number,
  from: { lat: number; lon: number } | null = null,
  to: { lat: number; lon: number } | null = null,
): number {
  const isDirectBus = option.changes === 0 && option.legs.some((l) => l.kind === "bus");
  const mmtsPenalty = option.legs.some((l) => l.kind === "mmts")
    ? MMTS_UNCERTAINTY_PENALTY_MIN
    : 0;
  return (option.totalMin ?? 999) +
    changePenaltyMin(option.legs) +
    mmtsPenalty +
    (option.walkMin ?? 0) * 0.15 +
    detourPenaltyMin(option, from, to) -
    (isDirectBus ? 4 : 0) +
    assessOption(option, departMin).penaltyMin;
}

/** Walk leg from a straight-line distance: the leg carries the
 *  road-factored distance/time the rider will actually walk. */
function walkLeg(role: string, straightM: number, walkTo: string | null = null): Leg {
  return walkLegRoad(role, roadWalkM(straightM), walkTo);
}
/** Walk leg from an already road-factored or precomputed distance. */
function walkLegRoad(role: string, walkM: number, walkTo: string | null = null): Leg {
  return {
    kind: "walk", bus: null, metroLine: null, walkTo, towards: null, board: null, boardHint: null,
    boardLat: null, boardLon: null,
    alight: null, alightLat: null, alightLon: null, stops: null, everyMin: null,
    rideMin: null, alsoWorks: [], walkMin: walkMinFor(walkM), walkM, walkRole: role,
    serviceFirstMin: null, serviceLastMin: null, path: [],
  };
}

function directOption(group: DirectRoute[], departMin: number): JourneyOption {
  // Gate first: routes actually running at boarding time form the
  // group; an expired route never becomes the primary or inflates
  // the combined frequency late in the evening. Mid-day everything
  // is running and this changes nothing.
  const tierOf = (r: DirectRoute) =>
    windowVerdict(
      r.serviceFirstMin,
      r.serviceLastMin,
      departMin + (r.walkFromM > 200 ? walkMinForStraight(r.walkFromM) : 0),
    ).tier;
  const bestTier = Math.min(...group.map(tierOf));
  const inService = group.filter((r) => tierOf(r) === bestTier);
  const frequent = inService.filter((r) => r.everyMin !== null && r.everyMin <= 45);
  const usable = frequent.length >= 2 ? frequent : inService;
  const sorted = [...usable].sort(
    (a, b) => a.rideMin + waitMinFor(a.everyMin) - (b.rideMin + waitMinFor(b.everyMin)),
  );
  const primary = sorted[0] as DirectRoute;
  const freqPerHour = sorted.reduce(
    (sum, r) => sum + (r.everyMin && r.everyMin > 0 ? 60 / r.everyMin : 0),
    0,
  );
  const combinedEvery = freqPerHour > 0 ? Math.max(2, Math.round(60 / freqPerHour)) : null;
  const wait = waitMinFor(combinedEvery ?? primary.everyMin);
  // Display lists name each route once even when several patterns of it
  // serve the stretch (combined frequency above still counts them all).
  const seenRoutes = new Set<string>([primary.route]);
  const displayRoutes = sorted.filter((r) => {
    if (r !== primary && seenRoutes.has(r.route)) return false;
    seenRoutes.add(r.route);
    return true;
  });
  const legs: Leg[] = [];
  let walkTotal = 0;
  if (primary.walkFromM > 350) {
    legs.push(walkLeg("access", primary.walkFromM, primary.board));
    walkTotal += walkMinForStraight(primary.walkFromM);
  }
  legs.push({
    kind: "bus", bus: primary.route, metroLine: null, walkTo: null, towards: primary.towards,
    board: primary.board,
    boardHint: legBoardHint(primary.board, primary.boardLat, primary.boardLon),
    boardLat: primary.boardLat, boardLon: primary.boardLon,
    alight: primary.alight, alightLat: primary.alightLat, alightLon: primary.alightLon,
    stops: primary.stops, everyMin: primary.everyMin, rideMin: primary.rideMin,
    alsoWorks: displayRoutes.slice(1).map((r) => r.route),
    walkMin: null, walkM: null, walkRole: null,
    serviceFirstMin: primary.serviceFirstMin, serviceLastMin: primary.serviceLastMin,
    path: primary.path,
  });
  if (primary.walkToM > 350) {
    legs.push(walkLeg("egress", primary.walkToM));
    walkTotal += walkMinForStraight(primary.walkToM);
  }
  const nextTimes = sorted.map((r) => r.nextAt).filter((t): t is string => t !== null).sort();
  return {
    label: "Direct · no changes",
    totalMin: walkTotal + wait + primary.rideMin,
    walkMin: walkTotal,
    waitMin: wait,
    rideMin: primary.rideMin,
    changes: 0,
    everyMin: combinedEvery ?? primary.everyMin,
    nextBusAt: nextTimes[0] ?? null,
    serviceFirstMin: usable.reduce<number | null>(
      (acc, r) => (r.serviceFirstMin !== null && (acc === null || r.serviceFirstMin < acc)
        ? r.serviceFirstMin : acc),
      null,
    ),
    serviceLastMin: usable.reduce<number | null>(
      (acc, r) => (r.serviceLastMin !== null && (acc === null || r.serviceLastMin > acc)
        ? r.serviceLastMin : acc),
      null,
    ),
    directRoutes: displayRoutes.slice(0, 6).map((r) => ({
      route: r.route, towards: r.towards, everyMin: r.everyMin,
      nextAt:
        r.nextAt && nextTimes[0] && r.nextAt <= nextTimes[0].replace(/^(\d+):/, (h) => `${Number(h) + 2}:`)
          ? r.nextAt
          : null,
      stops: r.stops, rideMin: r.rideMin,
      serviceFirstMin: r.serviceFirstMin, serviceLastMin: r.serviceLastMin,
    })),
    legs,
  };
}

/** Group verified direct buses that board/alight at the same stops —
 *  "flag down any of these" is how riders actually use them — and keep
 *  only groups competitive with the best. Shared by the live and
 *  offline planners so both rank identically. */
function groupDirectOptions(verified: DirectRoute[], departMin: number): JourneyOption[] {
  const regular = verified.some((d) => d.tripsPerDay >= 10)
    ? verified.filter((d) => d.tripsPerDay >= 5)
    : verified;
  const groups = new Map<string, DirectRoute[]>();
  for (const d of regular) {
    const key = stretchGroupKey(d);
    const g = groups.get(key) ?? [];
    g.push(d);
    groups.set(key, g);
  }
  const rankedGroups = [...groups.values()]
    .map((g) => {
      const option = directOption(g, departMin);
      return { option, score: Math.min(...g.map((r) => r.score)), tier: serviceTier(option, departMin) };
    })
    // Service-window gate before ranking: a running group always
    // outranks an ended one, however good its geography.
    .sort((a, b) => a.tier - b.tier || a.score - b.score);
  return rankedGroups
    .filter((g, i) => {
      if (i === 0) return true;
      const first = rankedGroups[0]?.option;
      if (!first) return false;
      const firstRoutes = new Set(first.directRoutes.map((r) => r.route));
      const subset = g.option.directRoutes.every((r) => firstRoutes.has(r.route));
      // An ended group is kept for the collapsed "Ended for today"
      // section even when it is not competitive on time.
      if (g.tier >= 2) return !subset;
      const competitive = (g.option.totalMin ?? 999) <= (first.totalMin ?? 0) + 15;
      const longWalk = (g.option.walkMin ?? 0) >= 8 && (first.walkMin ?? 0) <= 2;
      return competitive && !longWalk && !subset;
    })
    .slice(0, 2)
    .map((g) => g.option);
}

/* ---------------- Offline journey planning ----------------
   The same direct-first logic over the bundled timetable's pattern
   graph, plus one-change journeys through a shared stop. Used when
   the live service is unreachable, and as a cross-check when a live
   answer contains no direct bus the timetable says exists. */

interface PatternRide {
  pattern: LocalPattern;
  boardPos: number;
  alightPos: number;
  boardDistM: number;
  alightDistM: number;
  rideDistM: number;
  rideMin: number;
  score: number;
}

const patternPrefixCache = new WeakMap<LocalPattern, number[]>();
function patternPrefix(pattern: LocalPattern): number[] {
  let prefix = patternPrefixCache.get(pattern);
  if (prefix) return prefix;
  const { stops } = localData();
  prefix = [0];
  for (let i = 1; i < pattern.stopIdx.length; i++) {
    const a = stops[pattern.stopIdx[i - 1] ?? -1];
    const b = stops[pattern.stopIdx[i] ?? -1];
    prefix.push((prefix[i - 1] ?? 0) + (a && b ? localHaversineM(a.lat, a.lon, b.lat, b.lon) : 0));
  }
  patternPrefixCache.set(pattern, prefix);
  return prefix;
}

function patternPath(pattern: LocalPattern, fromPos: number, toPos: number) {
  const { stops } = localData();
  return pattern.stopIdx.slice(fromPos, toPos + 1).flatMap((idx) => {
    const s = stops[idx];
    return s ? [{ name: s.name, lat: s.lat, lon: s.lon }] : [];
  });
}

/** Best board/alight pairing on one pattern for a place pair. */
function bestRideOnPattern(
  pattern: LocalPattern,
  boardCandidates: { pos: number; distM: number }[],
  alightCandidates: { pos: number; distM: number }[],
  from: ResolvedPlace,
  to: ResolvedPlace,
): PatternRide | null {
  const { stops } = localData();
  const prefix = patternPrefix(pattern);
  let best: PatternRide | null = null;
  for (const b of boardCandidates) {
    for (const a of alightCandidates) {
      if (a.pos <= b.pos) continue;
      const rideDistM = (prefix[a.pos] ?? 0) - (prefix[b.pos] ?? 0);
      if (rideDistM < 250) continue;
      const boardStop = stops[pattern.stopIdx[b.pos] ?? -1];
      const alightStop = stops[pattern.stopIdx[a.pos] ?? -1];
      if (!boardStop || !alightStop) continue;
      let score = rideDistM + (b.distM + a.distM) * 2.2;
      if (from.name && boardStop.name.toLowerCase() === from.name.toLowerCase()) score -= 900;
      if (to.name && alightStop.name.toLowerCase() === to.name.toLowerCase()) score -= 900;
      if (best && score >= best.score) continue;
      best = {
        pattern,
        boardPos: b.pos,
        alightPos: a.pos,
        boardDistM: b.distM,
        alightDistM: a.distM,
        rideDistM,
        rideMin: estimateRideMin(rideDistM, a.pos - b.pos),
        score,
      };
    }
  }
  return best;
}

function localDirectRoutes(from: ResolvedPlace, to: ResolvedPlace): DirectRoute[] {
  const data = localData();
  const nearFrom = new Map(localStopsNear(from.lat, from.lon, BOARD_RADIUS_M).map((s) => [s.idx, s.distM]));
  const nearTo = new Map(localStopsNear(to.lat, to.lon, BOARD_RADIUS_M).map((s) => [s.idx, s.distM]));
  const boardByPattern = new Map<LocalPattern, { pos: number; distM: number }[]>();
  for (const [idx, distM] of nearFrom) {
    for (const { pattern, pos } of data.byStop.get(idx) ?? []) {
      const list = boardByPattern.get(pattern) ?? [];
      list.push({ pos, distM });
      boardByPattern.set(pattern, list);
    }
  }
  const verified: DirectRoute[] = [];
  for (const [pattern, boardCandidates] of boardByPattern) {
    const alightCandidates: { pos: number; distM: number }[] = [];
    pattern.stopIdx.forEach((idx, pos) => {
      const distM = nearTo.get(idx);
      if (distM !== undefined) alightCandidates.push({ pos, distM });
    });
    if (alightCandidates.length === 0) continue;
    const ride = bestRideOnPattern(pattern, boardCandidates, alightCandidates, from, to);
    if (!ride) continue;
    const boardStop = data.stops[pattern.stopIdx[ride.boardPos] ?? -1];
    const alightStop = data.stops[pattern.stopIdx[ride.alightPos] ?? -1];
    if (!boardStop || !alightStop) continue;
    verified.push({
      route: pattern.route,
      towards: pattern.towards,
      board: boardStop.name,
      boardLat: boardStop.lat,
      boardLon: boardStop.lon,
      alight: alightStop.name,
      alightLat: alightStop.lat,
      alightLon: alightStop.lon,
      stops: ride.alightPos - ride.boardPos,
      rideMin: ride.rideMin,
      // Boarding/alighting at a stop with the place's own name means
      // you are there, even if the representative twin stop used for
      // the place coordinates sits a few hundred metres away.
      walkFromM: from.name && boardStop.name.toLowerCase() === from.name.toLowerCase()
        ? 0
        : Math.round(ride.boardDistM),
      walkToM: to.name && alightStop.name.toLowerCase() === to.name.toLowerCase()
        ? 0
        : Math.round(ride.alightDistM),
      everyMin: pattern.everyMin,
      nextAt: null,
      tripsPerDay: pattern.tripsPerDay,
      score: ride.score,
      ...(() => {
        const w = patternServiceWindow(pattern, ride.boardPos);
        return { serviceFirstMin: w.firstMin, serviceLastMin: w.lastMin };
      })(),
      path: patternPath(pattern, ride.boardPos, ride.alightPos),
    });
  }
  return verified;
}

function busLegFromRide(ride: PatternRide): Leg {
  const data = localData();
  const boardStop = data.stops[ride.pattern.stopIdx[ride.boardPos] ?? -1];
  const alightStop = data.stops[ride.pattern.stopIdx[ride.alightPos] ?? -1];
  return {
    kind: "bus",
    bus: ride.pattern.route,
    metroLine: null,
    walkTo: null,
    towards: ride.pattern.towards,
    board: boardStop?.name ?? null,
    boardHint: legBoardHint(boardStop?.name ?? null, boardStop?.lat ?? null, boardStop?.lon ?? null),
    boardLat: boardStop?.lat ?? null,
    boardLon: boardStop?.lon ?? null,
    alight: alightStop?.name ?? null,
    alightLat: alightStop?.lat ?? null,
    alightLon: alightStop?.lon ?? null,
    stops: ride.alightPos - ride.boardPos,
    everyMin: ride.pattern.everyMin,
    rideMin: ride.rideMin,
    alsoWorks: [],
    walkMin: null,
    walkM: null,
    walkRole: null,
    ...(() => {
      const w = patternServiceWindow(ride.pattern, ride.boardPos);
      return { serviceFirstMin: w.firstMin, serviceLastMin: w.lastMin };
    })(),
    path: patternPath(ride.pattern, ride.boardPos, ride.alightPos),
  };
}

/** One-change journeys: a pattern out of the origin area and a pattern
 *  into the destination area sharing a stop name. */
function localTransferOptions(
  from: ResolvedPlace,
  to: ResolvedPlace,
  directRouteNames: Set<string>,
  departMin: number,
): JourneyOption[] {
  const data = localData();
  const nearFrom = new Map(localStopsNear(from.lat, from.lon, BOARD_RADIUS_M).map((s) => [s.idx, s.distM]));
  const nearTo = new Map(localStopsNear(to.lat, to.lon, BOARD_RADIUS_M).map((s) => [s.idx, s.distM]));

  // Origin patterns with their best boarding stop; destination patterns
  // with their best alighting stop. Prune to the most useful patterns
  // so the shared-stop join stays small.
  const originBoard = new Map<LocalPattern, { pos: number; distM: number }>();
  for (const [idx, distM] of nearFrom) {
    for (const { pattern, pos } of data.byStop.get(idx) ?? []) {
      const prev = originBoard.get(pattern);
      if (!prev || distM < prev.distM) originBoard.set(pattern, { pos, distM });
    }
  }
  const destAlight = new Map<LocalPattern, { pos: number; distM: number }>();
  for (const [idx, distM] of nearTo) {
    for (const { pattern, pos } of data.byStop.get(idx) ?? []) {
      const prev = destAlight.get(pattern);
      if (!prev || distM < prev.distM) destAlight.set(pattern, { pos, distM });
    }
  }
  const usefulness = (p: LocalPattern) => (p.everyMin ?? 60) - Math.min(p.tripsPerDay, 100) / 10;
  const originPatterns = [...originBoard.entries()]
    .filter(([p]) => !directRouteNames.has(p.route))
    .sort((a, b) => usefulness(a[0]) - usefulness(b[0]))
    .slice(0, 160);
  const destPatterns = [...destAlight.entries()]
    .sort((a, b) => usefulness(a[0]) - usefulness(b[0]))
    .slice(0, 160);

  // Shared stop name -> destination pattern positions before the alight.
  const destByStopName = new Map<string, { pattern: LocalPattern; changePos: number; alightPos: number; alightDistM: number }[]>();
  for (const [pattern, alight] of destPatterns) {
    for (let pos = 0; pos < alight.pos; pos++) {
      const stop = data.stops[pattern.stopIdx[pos] ?? -1];
      if (!stop) continue;
      const key = stop.name.toLowerCase();
      const list = destByStopName.get(key) ?? [];
      list.push({ pattern, changePos: pos, alightPos: alight.pos, alightDistM: alight.distM });
      destByStopName.set(key, list);
    }
  }

  const candidates: { option: JourneyOption; score: number }[] = [];
  const seen = new Set<string>();
  for (const [pattern, board] of originPatterns) {
    const prefix = patternPrefix(pattern);
    for (let changePos = board.pos + 1; changePos < pattern.stopIdx.length; changePos++) {
      const changeStop = data.stops[pattern.stopIdx[changePos] ?? -1];
      if (!changeStop) continue;
      const ride1DistM = (prefix[changePos] ?? 0) - (prefix[board.pos] ?? 0);
      if (ride1DistM < 250) continue;
      for (const dest of destByStopName.get(changeStop.name.toLowerCase()) ?? []) {
        if (dest.pattern === pattern) continue;
        // Changing onto a bus that already runs direct from the origin
        // area (ride one stop, then board the direct bus) is never a
        // real option.
        if (directRouteNames.has(dest.pattern.route)) continue;
        const destPrefix = patternPrefix(dest.pattern);
        const ride2DistM = (destPrefix[dest.alightPos] ?? 0) - (destPrefix[dest.changePos] ?? 0);
        if (ride2DistM < 250) continue;
        const key = `${pattern.route}@${changeStop.name.toLowerCase()}>${dest.pattern.route}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const destChangeStop = data.stops[dest.pattern.stopIdx[dest.changePos] ?? -1];
        const changeWalkM = destChangeStop
          ? Math.round(localHaversineM(changeStop.lat, changeStop.lon, destChangeStop.lat, destChangeStop.lon))
          : 0;
        const ride1: PatternRide = {
          pattern, boardPos: board.pos, alightPos: changePos,
          boardDistM: board.distM, alightDistM: changeWalkM,
          rideDistM: ride1DistM,
          rideMin: estimateRideMin(ride1DistM, changePos - board.pos),
          score: 0,
        };
        const ride2: PatternRide = {
          pattern: dest.pattern, boardPos: dest.changePos, alightPos: dest.alightPos,
          boardDistM: changeWalkM, alightDistM: dest.alightDistM,
          rideDistM: ride2DistM,
          rideMin: estimateRideMin(ride2DistM, dest.alightPos - dest.changePos),
          score: 0,
        };
        const boardStop = data.stops[pattern.stopIdx[board.pos] ?? -1];
        const alightStop = data.stops[dest.pattern.stopIdx[dest.alightPos] ?? -1];
        const accessM = from.name && boardStop?.name.toLowerCase() === from.name.toLowerCase()
          ? 0
          : board.distM;
        const egressM = to.name && alightStop?.name.toLowerCase() === to.name.toLowerCase()
          ? 0
          : dest.alightDistM;
        const legs: Leg[] = [];
        let walkTotal = 0;
        if (accessM > 350) {
          legs.push(walkLeg("access", Math.round(accessM), boardStop?.name ?? null));
          walkTotal += walkMinForStraight(accessM);
        }
        legs.push(busLegFromRide(ride1));
        if (changeWalkM > 120) {
          legs.push(walkLeg("change", changeWalkM, destChangeStop?.name ?? changeStop.name));
          walkTotal += walkMinForStraight(changeWalkM);
        }
        legs.push(busLegFromRide(ride2));
        if (egressM > 350) {
          legs.push(walkLeg("egress", Math.round(egressM), to.name));
          walkTotal += walkMinForStraight(egressM);
        }
        const waitTotal = waitMinFor(pattern.everyMin) + waitMinFor(dest.pattern.everyMin);
        const rideTotal = ride1.rideMin + ride2.rideMin;
        const total = walkTotal + waitTotal + rideTotal;
        const option: JourneyOption = {
            label: "1 change",
            totalMin: total,
            walkMin: walkTotal,
            waitMin: waitTotal,
            rideMin: rideTotal,
            changes: 1,
            everyMin: pattern.everyMin,
            nextBusAt: null,
            ...(() => {
              const w = patternServiceWindow(pattern, board.pos);
              return { serviceFirstMin: w.firstMin, serviceLastMin: w.lastMin };
            })(),
          directRoutes: [],
          legs,
        };
        candidates.push({
          // Gate before ranking: either leg expired at its boarding
          // time sinks the candidate below every running one.
          score: total + VEHICLE_CHANGE_PENALTY_MIN + walkTotal * 0.3 +
            detourPenaltyMin(option, from, to) +
            assessOption(option, departMin).penaltyMin,
          option,
        });
      }
    }
  }
  candidates.sort((a, b) => a.score - b.score);
  // Different route numbers over the identical stop sequence (147 vs
  // 147W) are one choice to a rider, not two list entries.
  const seenShapes = new Set<string>();
  return candidates
    .filter((c) => {
      const shape = c.option.legs
        .filter((l) => l.kind === "bus")
        .map((l) => `${l.board}|${l.alight}|${l.stops}`)
        .join(">");
      if (seenShapes.has(shape)) return false;
      seenShapes.add(shape);
      return true;
    })
    .slice(0, 3)
    .map((c) => c.option);
}

function localPlan(from: ResolvedPlace, to: ResolvedPlace, departMin: number): JourneyOption[] {
  const verified = localDirectRoutes(from, to);
  const directOptions = groupDirectOptions(verified, departMin);
  const directRouteNames = new Set(verified.map((d) => d.route));
  const transfers = localTransferOptions(from, to, directRouteNames, departMin);
  // Competitiveness is judged against the best option actually
  // running, so an expired direct bus cannot crowd out a running
  // transfer (or vice versa).
  const runningTotals = [...directOptions, ...transfers]
    .filter((o) => serviceTier(o, departMin) < 2)
    .map((o) => o.totalMin ?? 999);
  const bestTotal = runningTotals.length > 0 ? Math.min(...runningTotals) : null;
  const keptTransfers = transfers
    .filter((t) =>
      serviceTier(t, departMin) >= 2 ||
      bestTotal === null ||
      (t.totalMin ?? 999) <= bestTotal + (directOptions.length > 0 ? 35 : 60))
    .slice(0, directOptions.length > 0 ? 3 : 4);
  const options: JourneyOption[] = [...directOptions, ...keptTransfers];
  const straightM = haversineM(from.lat, from.lon, to.lat, to.lon);
  if (straightM <= 1000) {
    const walkM = roadWalkM(straightM);
    options.unshift({
      label: "Just walk",
      totalMin: walkMinFor(walkM),
      walkMin: walkMinFor(walkM),
      waitMin: 0,
      rideMin: 0,
      changes: 0,
      everyMin: null,
      nextBusAt: null,
      serviceFirstMin: null,
      serviceLastMin: null,
      directRoutes: [],
      legs: [walkLegRoad("egress", walkM, to.name)],
    });
  }
  return mergeMetroOptions(options, from, to, departMin);
}

/* ---------------- Metro + bus multimodal planning ----------------
   Hyderabad Metro (bundled offline in metro-data.ts) combined with
   the bus timetable: walk or bus to a station, metro across the
   city, then walk or a last-mile bus. Metro only leads when it
   genuinely wins on total time — walk, bus wait, metro headway
   wait and interchange penalties all count — and a direct bus that
   is genuinely better still leads, with the metro option shown
   below it for honest comparison (and vice versa). */

interface AccessPlan {
  legs: Leg[];
  totalMin: number;
  walkMin: number;
  waitMin: number;
  rideMin: number;
  vehicle: boolean;
  key: string;
  /** Service-window gate penalty for the access/egress bus at its
   *  approximate boarding time; 0 for a walk. */
  penaltyMin: number;
}

/** Longest straight-line walk allowed between a bus stop and the
 *  metro station it feeds (or the reverse). Riders happily walk
 *  this far for the right station — e.g. Secunderabad bus stop to
 *  Secunderabad West station is 703 m straight-line, ~878 m on
 *  foot — and the road-factored walk time is counted in the total,
 *  so allowing it never makes a journey look faster than it is. */
const STATION_WALK_TRANSFER_MAX_M = 850;

/** Best direct-bus ride between two places as an access/egress leg
 *  group ("flag down any of these" over the same board/alight).
 *  `stationEnd` says which end is the metro station, so the
 *  walk-transfer cap above applies to that end's stop. */
function busAccessPlan(
  from: ResolvedPlace,
  to: ResolvedPlace,
  walkEndTo: string | null,
  stationEnd: "from" | "to",
  boardMinApprox: number,
  stationWalkCapM: number = STATION_WALK_TRANSFER_MAX_M,
): AccessPlan | null {
  const routes = localDirectRoutes(from, to).filter((r) =>
    (stationEnd === "to" ? r.walkToM : r.walkFromM) <= stationWalkCapM,
  );
  if (routes.length === 0) return null;
  const regular = routes.some((r) => r.tripsPerDay >= 10)
    ? routes.filter((r) => r.tripsPerDay >= 5)
    : routes;
  const walkOf = (r: DirectRoute) =>
    (r.walkFromM > 200 ? walkMinForStraight(r.walkFromM) : 0) +
    (r.walkToM > 200 ? walkMinForStraight(r.walkToM) : 0);
  // Gate before choosing: a bus still running at boarding time
  // beats a quicker-on-paper expired one (the 21:30 case: the 37
  // to Secunderabad last ran at 20:02, so another access bus that
  // is still running must surface instead).
  const verdictOf = (r: DirectRoute) =>
    windowVerdict(
      r.serviceFirstMin,
      r.serviceLastMin,
      boardMinApprox + (r.walkFromM > 200 ? walkMinForStraight(r.walkFromM) : 0),
    );
  // Evaluate board/alight GROUPS, not single patterns: riders flag
  // down any bus on the stretch, so a group's combined frequency
  // and union service window are what they actually experience.
  // Picking a primary pattern by its individual frequency first
  // priced the Vayupuri -> Secunderabad access leg on a lone
  // 16A/47L (43 min ride) and gated it on that pattern's window,
  // when the 16AK/16A group over the same stops runs every ~2 min
  // with a 39 min ride — enough to bury the Secunderabad West
  // walk-transfer journey under a Mettuguda -> Ameerpet detour.
  const groups = new Map<string, DirectRoute[]>();
  for (const r of regular) {
    const key = stretchGroupKey(r);
    const g = groups.get(key) ?? [];
    g.push(r);
    groups.set(key, g);
  }
  const evaluated = [...groups.values()].map((routesInGroup) => {
    const bestTier = Math.min(...routesInGroup.map((r) => verdictOf(r).tier));
    const inService = routesInGroup.filter((r) => verdictOf(r).tier === bestTier);
    const freqPerHour = inService.reduce(
      (sum, r) => sum + (r.everyMin && r.everyMin > 0 ? 60 / r.everyMin : 0),
      0,
    );
    const combinedEvery = freqPerHour > 0
      ? Math.max(2, Math.round(60 / freqPerHour))
      : inService[0]?.everyMin ?? null;
    const wait = waitMinFor(combinedEvery);
    const primary = [...inService].sort(
      (a, b) => walkOf(a) + a.rideMin - (walkOf(b) + b.rideMin),
    )[0] as DirectRoute;
    const unionFirst = inService.reduce<number | null>(
      (acc, r) => (r.serviceFirstMin !== null && (acc === null || r.serviceFirstMin < acc)
        ? r.serviceFirstMin : acc),
      null,
    );
    const unionLast = inService.reduce<number | null>(
      (acc, r) => (r.serviceLastMin !== null && (acc === null || r.serviceLastMin > acc)
        ? r.serviceLastMin : acc),
      null,
    );
    return {
      group: inService,
      primary,
      combinedEvery,
      wait,
      tier: bestTier,
      total: walkOf(primary) + wait + primary.rideMin,
      unionFirst,
      unionLast,
    };
  }).sort((a, b) => a.tier - b.tier || a.total - b.total);
  const chosen = evaluated[0];
  if (!chosen) return null;
  const { group, primary, combinedEvery, wait } = chosen;
  const legs: Leg[] = [];
  let walkTotal = 0;
  if (primary.walkFromM > 200) {
    legs.push(walkLeg("access", primary.walkFromM, primary.board));
    walkTotal += walkMinForStraight(primary.walkFromM);
  }
  const alsoWorks = [...new Set(group.map((r) => r.route))]
    .filter((r) => r !== primary.route)
    .slice(0, 5);
  legs.push({
    kind: "bus", bus: primary.route, metroLine: null, walkTo: null,
    towards: primary.towards,
    board: primary.board,
    boardHint: legBoardHint(primary.board, primary.boardLat, primary.boardLon),
    boardLat: primary.boardLat, boardLon: primary.boardLon,
    alight: primary.alight, alightLat: primary.alightLat, alightLon: primary.alightLon,
    stops: primary.stops, everyMin: combinedEvery, rideMin: primary.rideMin,
    alsoWorks,
    walkMin: null, walkM: null, walkRole: null,
    // "Flag down any of these": the leg's service window is the
    // group's union, so the gate never kills a journey whose
    // also-works bus is still running (or waves through one whose
    // whole group has ended).
    serviceFirstMin: chosen.unionFirst, serviceLastMin: chosen.unionLast,
    path: primary.path,
  });
  if (primary.walkToM > 200) {
    const known = knownWalkM(primary.alight, walkEndTo, primary.walkToM);
    if (known !== null) {
      legs.push(walkLegRoad(walkEndTo ? "change" : "egress", known, walkEndTo ?? to.name));
      walkTotal += walkMinFor(known);
    } else {
      legs.push(walkLeg(walkEndTo ? "change" : "egress", primary.walkToM, walkEndTo ?? to.name));
      walkTotal += walkMinForStraight(primary.walkToM);
    }
  }
  return {
    legs,
    totalMin: walkTotal + wait + primary.rideMin,
    walkMin: walkTotal,
    waitMin: wait,
    rideMin: primary.rideMin,
    vehicle: true,
    key: `bus:${primary.route}@${primary.board}>${primary.alight}`,
    penaltyMin: windowVerdict(
      chosen.unionFirst,
      chosen.unionLast,
      boardMinApprox + (primary.walkFromM > 200 ? walkMinForStraight(primary.walkFromM) : 0),
    ).penaltyMin,
  };
}

function walkAccessPlan(distM: number, walkTo: string, role: string): AccessPlan {
  const walkMin = distM <= 120 ? 0 : walkMinForStraight(distM);
  return {
    legs: walkMin > 0 ? [walkLeg(role, distM, walkTo)] : [],
    totalMin: walkMin,
    walkMin,
    waitMin: 0,
    rideMin: 0,
    vehicle: false,
    key: `walk:${walkTo}`,
    penaltyMin: 0,
  };
}

/** How to reach a metro station from the origin: walk if close,
 *  otherwise the best bus to the station, whichever is honestly
 *  quicker (walking preferred on a near-tie — no waiting). */
function accessToStation(
  from: ResolvedPlace,
  station: { name: string; lat: number; lon: number },
  departMin: number,
  walkCapM = 1400,
  busStationWalkCapM: number = STATION_WALK_TRANSFER_MAX_M,
): AccessPlan | null {
  const distM = haversineM(from.lat, from.lon, station.lat, station.lon);
  const walk = distM <= walkCapM ? walkAccessPlan(distM, `${station.name} station`, "access") : null;
  if (distM <= 500) return walk;
  const bus = busAccessPlan(
    from,
    { name: station.name, lat: station.lat, lon: station.lon, query: station.name },
    `${station.name} station`,
    "to",
    departMin,
    busStationWalkCapM,
  );
  if (!bus) return walk;
  if (!walk) return bus;
  return bus.totalMin + bus.penaltyMin + 4 < walk.totalMin ? bus : walk;
}

/** How to get from a metro station to the destination. */
function egressFromStation(
  station: { name: string; lat: number; lon: number },
  to: ResolvedPlace,
  departMin: number,
  walkCapM = 1400,
  busStationWalkCapM: number = STATION_WALK_TRANSFER_MAX_M,
): AccessPlan | null {
  const distM = haversineM(station.lat, station.lon, to.lat, to.lon);
  const walk = distM <= walkCapM
    ? walkAccessPlan(distM, to.name ?? "your destination", "egress")
    : null;
  if (distM <= 500) return walk;
  const bus = busAccessPlan(
    { name: station.name, lat: station.lat, lon: station.lon, query: station.name },
    to,
    null,
    "from",
    // The last-mile bus boards after the ride, whose length
    // depends on the entry station; ~40 min is the honest middle.
    // The whole-journey gate re-checks the exact boarding minute.
    departMin + 40,
    busStationWalkCapM,
  );
  if (!bus) return walk;
  if (!walk) return bus;
  return bus.totalMin + bus.penaltyMin + 4 < walk.totalMin ? bus : walk;
}

function metroOptions(from: ResolvedPlace, to: ResolvedPlace, departMin: number): JourneyOption[] {
  // Wide enough that the station a rider would actually use is in
  // the list even when several nearer stations sit on the wrong
  // line (from Vayupuri, Secunderabad West is only the 7th-nearest
  // station, behind six Blue/Green alternatives).
  const entryCandidates = metroStationsNear(from.lat, from.lon, 10000).slice(0, 10);
  const exitCandidates = metroStationsNear(to.lat, to.lon, 10000).slice(0, 10);
  if (entryCandidates.length === 0 || exitCandidates.length === 0) return [];
  const accessByStation = new Map<string, AccessPlan | null>();
  for (const { station } of entryCandidates) {
    accessByStation.set(station.name, accessToStation(from, station, departMin));
  }
  const egressByStation = new Map<string, AccessPlan | null>();
  for (const { station } of exitCandidates) {
    egressByStation.set(station.name, egressFromStation(station, to, departMin));
  }

  const candidates: { option: JourneyOption; score: number; shape: string; exitName: string }[] = [];
  for (const { station: entry } of entryCandidates) {
    const access = accessByStation.get(entry.name);
    if (!access) continue;
    for (const { station: exit } of exitCandidates) {
      if (exit.name === entry.name) continue;
      const egress = egressByStation.get(exit.name);
      if (!egress) continue;
      const path = metroPath(entry.name, exit.name);
      if (!path || path.stops < 2) continue;
      const legs: Leg[] = [...access.legs];
      path.legs.forEach((metroLeg, i) => {
        // Transfer before this leg: transfers align between legs,
        // plus a possible leading linked-station walk when the entry
        // station's line cannot start the ride (Parade Ground entry
        // for a Green ride boards at JBS Parade Ground).
        const transfer = path.transfers[i - 1 + (path.transfers.length - (path.legs.length - 1))];
        if (transfer) {
          const linked = transfer.from !== transfer.to;
          legs.push({
            ...walkLegRoad(
              "change",
              transfer.walkM ?? transfer.walkMin * 72,
              linked ? `${transfer.to} station` : `${metroLine(metroLeg.line).name} platform`,
            ),
            walkMin: transfer.walkMin,
            walkM: transfer.walkM,
          });
        }
        const boardStation = metroLeg.path[0];
        const alightStation = metroLeg.path[metroLeg.path.length - 1];
        legs.push({
          kind: "metro", bus: null, metroLine: metroLeg.line, walkTo: null,
          towards: metroLeg.towards,
          board: metroLeg.board, boardHint: null,
          boardLat: boardStation?.lat ?? null, boardLon: boardStation?.lon ?? null,
          alight: metroLeg.alight,
          alightLat: alightStation?.lat ?? null, alightLon: alightStation?.lon ?? null,
          stops: metroLeg.stops, everyMin: METRO_EVERY_MIN, rideMin: metroLeg.rideMin,
          alsoWorks: [],
          walkMin: null, walkM: null, walkRole: null,
          ...(() => {
            const w = metroServiceWindow(metroLeg.line, metroLeg.board, metroLeg.towards);
            return { serviceFirstMin: w?.firstMin ?? null, serviceLastMin: w?.lastMin ?? null };
          })(),
          path: metroLeg.path,
        });
      });
      legs.push(...egress.legs);
      const vehicleLegs = legs.filter((l) => l.kind !== "walk");
      const changes = Math.max(0, vehicleLegs.length - 1);
      const transferWalkMin = path.transfers.reduce((sum, t) => sum + t.walkMin, 0);
      const interchangeMin = transferWalkMin + path.transfers.length * METRO_WAIT_MIN;
      const waitTotal = access.waitMin + METRO_WAIT_MIN + path.transfers.length * METRO_WAIT_MIN + egress.waitMin;
      const walkTotal = access.walkMin + transferWalkMin + egress.walkMin;
      const rideTotal = access.rideMin + path.rideMin + egress.rideMin;
      const total = access.totalMin + METRO_WAIT_MIN + path.rideMin + interchangeMin + egress.totalMin;
      const parts = vehicleLegs.map((l) =>
        l.kind === "metro" ? "Metro" : "Bus",
      ).filter((part, i, all) => i === 0 || part !== all[i - 1]);
      const firstVehicleLeg = legs.find((l) => l.kind !== "walk");
      const option: JourneyOption = {
          label: parts.join(" + "),
          totalMin: total,
          walkMin: walkTotal,
          waitMin: waitTotal,
          rideMin: rideTotal,
          changes,
        everyMin: vehicleLegs[0]?.everyMin ?? METRO_EVERY_MIN,
        nextBusAt: null,
        serviceFirstMin: firstVehicleLeg?.serviceFirstMin ?? null,
        serviceLastMin: firstVehicleLeg?.serviceLastMin ?? null,
        directRoutes: [],
        legs,
      };
      candidates.push({
        // Gate before ranking: access bus, every metro leg and the
        // last-mile bus checked at their boarding minutes. Same
        // terms as journeyScore (walk dislike, detour penalty) so
        // candidate pruning never disagrees with final ranking.
        score: total + changePenaltyMin(legs) + walkTotal * 0.15 +
          detourPenaltyMin(option, from, to) +
          assessOption(option, departMin).penaltyMin,
        // Route signature: line sequence + interchange stations +
        // how the journey finishes (walk from the exit station, or
        // a last-mile bus). Boarding/alighting the same line one
        // station earlier or later (Mettuguda vs Secunderabad East,
        // both Blue -> Ameerpet -> Red; Nagole vs Uppal, both Blue
        // then a bus south) is the same choice to a rider, while a
        // different corridor (Green -> MG Bus Station -> Red, or
        // metro all the way then walk) is a genuinely different
        // journey and must never be crowded out by variants.
        shape: `${path.legs.map((l) => l.line).join(",")}@${
          path.legs.slice(0, -1).map((l) => l.alight).join(",")
        }|${egress.vehicle ? "bus" : "walk"}`,
        exitName: exit.name,
        option,
      });
    }
  }
  candidates.sort((a, b) => a.score - b.score);
  const seenShapes = new Set<string>();
  const perExitStation = new Map<string, number>();
  return candidates
    .filter((c) => {
      // One candidate per route signature: near-duplicates boarding
      // the same line at neighbouring stations must not crowd out a
      // structurally different corridor. (The old per-exit cap of 2
      // kept Mettuguda->Ameerpet and Secunderabad East->Ameerpet
      // and dropped the Secunderabad West Green-line journey to
      // New Market entirely.)
      if (seenShapes.has(c.shape)) return false;
      // Still cap candidates through one exit station (three ways
      // to reach Nagole and then a bus) so a simpler journey
      // through a different exit — metro all the way to LB Nagar —
      // is never crowded out of the candidate list.
      const exitStation = c.exitName;
      const throughExit = perExitStation.get(exitStation) ?? 0;
      if (throughExit >= 3) return false;
      seenShapes.add(c.shape);
      perExitStation.set(exitStation, throughExit + 1);
      return true;
    })
    .slice(0, 6)
    .map((c) => c.option);
}

/** Rank bus and metro options together: honest total time plus the
 *  heavy vehicle-change penalty (metro interchange counts less),
 *  so the simplest journey leads unless another is faster by more
 *  than the penalty difference. The best of each kind is kept for
 *  comparison when it is competitive. */
function mergeMetroOptions(
  busOptions: JourneyOption[],
  from: ResolvedPlace,
  to: ResolvedPlace,
  departMin: number,
): JourneyOption[] {
  const walkOption = busOptions.find((o) => o.legs.every((l) => l.kind === "walk"));
  const rest = busOptions.filter((o) => o !== walkOption);
  const metro = metroOptions(from, to, departMin);
  // journeyScore carries the service-window gate penalty, so the
  // pool order is running first, last-chance next, ended last —
  // an expired option can never lead, whatever its paper time.
  const pool = [...rest, ...metro].sort(
    (a, b) => journeyScore(a, departMin, from, to) - journeyScore(b, departMin, from, to),
  );
  const mainPool = pool.filter((o) => serviceTier(o, departMin) < 2);
  const endedPool = pool.filter((o) => serviceTier(o, departMin) >= 2);
  const bestTotal = mainPool.length > 0
    ? Math.min(...mainPool.map((o) => o.totalMin ?? 999))
    : Math.min(...pool.map((o) => o.totalMin ?? 999), 999);
  const kept: JourneyOption[] = [];
  let metroKept = 0;
  let lastChanceMetroKept = 0;
  const bestMetro = mainPool.find((o) => o.legs.some((l) => l.kind === "metro"));
  const bestDirectBus = mainPool.find(
    (o) => o.changes === 0 && o.legs.some((l) => l.kind === "bus"),
  );
  for (const option of mainPool) {
    if (kept.length >= 4) break;
    const isMetro = option.legs.some((l) => l.kind === "metro");
    const tier = serviceTier(option, departMin);
    // At most two running metro options when bus options exist, so
    // a bus alternative stays visible — but the best last-chance
    // metro corridor still surfaces below them, labelled, instead
    // of being crowded out by running variants of another corridor
    // (22:15 Vayupuri -> New Market: the Green-line journey, just
    // past the last modelled Green train, must be shown as the
    // last-chance option it is, not silently dropped).
    if (isMetro && rest.length > 0 && tier === 0 && metroKept >= 2) continue;
    if (isMetro && tier === 1 && lastChanceMetroKept >= 1) continue;
    const isBestOfKind = option === bestMetro || option === bestDirectBus;
    if (!isBestOfKind && (option.totalMin ?? 999) > bestTotal + 35) continue;
    if (isBestOfKind && kept.length > 0 && (option.totalMin ?? 999) > bestTotal + 45) continue;
    kept.push(option);
    if (isMetro && tier === 0) metroKept += 1;
    if (isMetro && tier === 1) lastChanceMetroKept += 1;
  }
  // Ended/not-started options ride along at the bottom for the
  // collapsed section; they never take a running option's slot.
  const ended = endedPool.slice(0, 2);
  return walkOption
    ? [walkOption, ...kept.slice(0, 3), ...ended]
    : [...kept, ...ended];
}

/* ---------------- MMTS backup mode (SEPARATE TRACK) ----------------
   Opt-in only ("Include MMTS", default OFF — with it off, planning
   is byte-for-byte the bus/metro planner and deployed behaviour is
   unchanged). MMTS shares tracks with express/freight, so it is
   treated as honest backup / budget rail, never a backbone:
   - +40 min-equivalent uncertainty penalty in journeyScore, on top
     of the normal vehicle-change penalty;
   - scheduled departure windows only (next trains at the boarding
     station, interpolated where needed) — never "every X min";
   - tight station walks: direct walk access/egress capped at
     900 m straight-line (metro allows 1400 m), bus-transfer walks
     capped at 500 m except the painless transfers (Secunderabad,
     Begumpet, Kacheguda) which keep the 850 m metro cap and carry
     an explicit hint; any station approach over 500 m on foot is
     flagged "awkward walk / limited feeder access";
   - one direct MMTS leg maximum, no MMTS-to-MMTS changes;
   - the service-window gate applies to the first/last scheduled
     train at the boarding station, so an ended MMTS option folds
     into "Ended for today" like everything else.
   Data limits are documented in mmts-data.ts and surfaced in UI. */

const MMTS_WALK_ACCESS_MAX_M = 900;
const MMTS_AWKWARD_WALK_M = 500;
const MMTS_STATION_SEARCH_M = 10000;

function mmtsAccess(
  from: ResolvedPlace,
  station: MmtsStation,
  departMin: number,
): AccessPlan | null {
  // Only the manual interchange links (goodAccess: Secunderabad,
  // Begumpet, Kacheguda) may be reached by bus. Every other MMTS
  // station is walk-in only within the tight cap — no invented
  // feeder links to stations with awkward approaches.
  if (!station.goodAccess) {
    const distM = haversineM(from.lat, from.lon, station.lat, station.lon);
    return distM <= MMTS_WALK_ACCESS_MAX_M
      ? walkAccessPlan(distM, `${station.name} station`, "access")
      : null;
  }
  return accessToStation(
    from,
    station,
    departMin,
    MMTS_WALK_ACCESS_MAX_M,
    STATION_WALK_TRANSFER_MAX_M,
  );
}

function mmtsEgress(
  station: MmtsStation,
  to: ResolvedPlace,
  departMin: number,
): AccessPlan | null {
  if (!station.goodAccess) {
    const distM = haversineM(station.lat, station.lon, to.lat, to.lon);
    return distM <= MMTS_WALK_ACCESS_MAX_M
      ? walkAccessPlan(distM, to.name ?? "your destination", "egress")
      : null;
  }
  return egressFromStation(
    station,
    to,
    departMin,
    MMTS_WALK_ACCESS_MAX_M,
    STATION_WALK_TRANSFER_MAX_M,
  );
}

function mmtsOptions(
  from: ResolvedPlace,
  to: ResolvedPlace,
  departMin: number,
): JourneyOption[] {
  // Nearest stations, plus every manual interchange link
  // (goodAccess) within reach even when nearer walk-only stations
  // would crowd it out — bus access exists only at those links.
  const pickCandidates = (lat: number, lon: number) => {
    const near = mmtsStationsNear(lat, lon, MMTS_STATION_SEARCH_M);
    const picked = near.slice(0, 5);
    for (const candidate of near) {
      if (candidate.station.goodAccess && !picked.includes(candidate)) {
        picked.push(candidate);
      }
    }
    return picked.slice(0, 8);
  };
  const entryCandidates = pickCandidates(from.lat, from.lon);
  const exitCandidates = pickCandidates(to.lat, to.lon);
  if (entryCandidates.length === 0 || exitCandidates.length === 0) return [];
  const accessByCode = new Map<string, AccessPlan | null>();
  for (const { station } of entryCandidates) {
    accessByCode.set(station.code, mmtsAccess(from, station, departMin));
  }
  const egressByCode = new Map<string, AccessPlan | null>();
  for (const { station } of exitCandidates) {
    egressByCode.set(station.code, mmtsEgress(station, to, departMin));
  }

  const candidates: { option: JourneyOption; score: number }[] = [];
  const seen = new Set<string>();
  for (const { station: entry } of entryCandidates) {
    const access = accessByCode.get(entry.code);
    if (!access) continue;
    for (const { station: exit } of exitCandidates) {
      if (exit.code === entry.code) continue;
      const egress = egressByCode.get(exit.code);
      if (!egress) continue;
      const ride = mmtsRide(entry.code, exit.code);
      if (!ride || ride.stops < 2) continue;
      const key = `${ride.corridor.id}:${entry.code}>${exit.code}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // The rider reaches the platform after the access leg; the
      // train they can actually catch is the first scheduled one
      // at/after that minute (2 min to get to the platform).
      const atStationMin = departMin + access.totalMin + 2;
      const nextTrains = ride.trains.filter((train) => train.boardMin >= atStationMin);
      const chosen = nextTrains[0] ?? ride.trains[ride.trains.length - 1];
      if (!chosen) continue;
      const ended = nextTrains.length === 0;
      const wait = ended ? 0 : Math.max(0, chosen.boardMin - (departMin + access.totalMin));
      // Scheduled windows: exact at a terminus, ±6 min where the
      // time is interpolated between termini. Never a headway.
      const atTerminus = entry.code === ride.corridor.codes[0] ||
        entry.code === ride.corridor.codes[ride.corridor.codes.length - 1];
      const windowHalf = atTerminus ? 0 : 6;
      // Next train and the one after it only — a third departure is
      // clutter on an anti-anxiety card; the long-gap warning inside
      // "Why so uncertain?" covers what missing the next one costs.
      const shownTrains = (ended ? [chosen] : nextTrains.slice(0, 2));
      const mmtsLeg: Leg = {
        kind: "mmts", bus: null, metroLine: null, walkTo: null,
        towards: ride.towards,
        board: entry.name, boardHint: null,
        boardLat: entry.lat, boardLon: entry.lon,
        alight: exit.name, alightLat: exit.lat, alightLon: exit.lon,
        stops: ride.stops, everyMin: null, rideMin: chosen.rideMin,
        alsoWorks: [],
        walkMin: null, walkM: null, walkRole: null,
        serviceFirstMin: ride.firstBoardMin,
        serviceLastMin: ride.lastBoardMin,
        waitMin: wait,
        trainNo: chosen.no,
        scheduledWindows: shownTrains.map((train) => ({
          trainNo: train.no,
          startMin: train.boardMin - windowHalf,
          endMin: train.boardMin + windowHalf,
        })),
        scheduledArrivalMin: chosen.alightMin,
        note: null,
        boardNote: MMTS_PAINLESS_TRANSFERS[entry.code] ?? null,
        alightNote: MMTS_PAINLESS_TRANSFERS[exit.code] ?? null,
        path: ride.path,
      };
      const legs: Leg[] = [...access.legs, mmtsLeg, ...egress.legs];
      // Flag awkward station approaches explicitly: a walk over
      // 500 m to/from an MMTS station (approach roads unverified,
      // feeder access limited). A bus<->MMTS transfer walk at a
      // painless station needs no walk-leg note: its short entrance
      // hint already sits on the MMTS wait card (boarding) or the
      // get-down step (alighting), and repeating it here is clutter.
      legs.forEach((leg, i) => {
        if (leg.kind !== "walk" || leg.walkM === null || leg.walkM <= MMTS_AWKWARD_WALK_M) return;
        const prevVehicle = [...legs.slice(0, i)].reverse().find((l) => l.kind !== "walk");
        const nextVehicle = legs.slice(i + 1).find((l) => l.kind !== "walk");
        const touchesMmts = prevVehicle?.kind === "mmts" || nextVehicle?.kind === "mmts";
        if (!touchesMmts) return;
        const isTransfer = prevVehicle !== undefined && nextVehicle !== undefined;
        const stationCode = nextVehicle?.kind === "mmts" ? entry.code : exit.code;
        if (isTransfer && MMTS_PAINLESS_TRANSFERS[stationCode]) return;
        leg.note =
          "Awkward walk / limited feeder access — over 500 m to the station and the approach roads are unverified. Check the station entrance before you set off.";
      });
      const vehicleLegs = legs.filter((l) => l.kind !== "walk");
      const changes = Math.max(0, vehicleLegs.length - 1);
      const walkTotal = legs.reduce((sum, l) => sum + (l.kind === "walk" ? (l.walkMin ?? 0) : 0), 0);
      const waitTotal = access.waitMin + wait + egress.waitMin;
      const rideTotal = access.rideMin + chosen.rideMin + egress.rideMin;
      const total = access.totalMin + wait + chosen.rideMin + egress.totalMin;
      const parts = vehicleLegs.map((l) =>
        l.kind === "mmts" ? "MMTS" : l.kind === "metro" ? "Metro" : "Bus",
      ).filter((part, i, all) => i === 0 || part !== all[i - 1]);
      const option: JourneyOption = {
        label: `Backup · ${parts.join(" + ")}`,
        totalMin: total,
        walkMin: walkTotal,
        waitMin: waitTotal,
        rideMin: rideTotal,
        changes,
        everyMin: null,
        nextBusAt: null,
        serviceFirstMin: ride.firstBoardMin,
        serviceLastMin: ride.lastBoardMin,
        directRoutes: [],
        backup: true,
        legs,
      };
      candidates.push({
        score: journeyScore(option, departMin, from, to),
        option,
      });
    }
  }
  candidates.sort((a, b) => a.score - b.score);
  // One backup choice per boarding station + train: riding the
  // same train one station less and bussing the rest is not a
  // second deliberate option, it is clutter.
  const seenTrain = new Set<string>();
  return candidates
    .filter((c) => {
      const leg = c.option.legs.find((l) => l.kind === "mmts");
      const key = `${leg?.board ?? ""}|${leg?.trainNo ?? ""}`;
      if (seenTrain.has(key)) return false;
      seenTrain.add(key);
      return true;
    })
    .slice(0, 3)
    .map((c) => c.option);
}

/** Fold MMTS backup options into a ranked bus/metro list. Only
 *  called when the rider turned MMTS on. The best running MMTS
 *  option always survives as a deliberate backup slot (the rider
 *  asked to see it), but the +40 uncertainty penalty decides
 *  whether it can lead; ended MMTS rides along in the collapsed
 *  section. With the toggle off this is never called. */
function mergeMmtsOptions(
  options: JourneyOption[],
  from: ResolvedPlace,
  to: ResolvedPlace,
  departMin: number,
): { options: JourneyOption[]; mmtsFound: boolean } {
  const mmts = mmtsOptions(from, to, departMin);
  if (mmts.length === 0) return { options, mmtsFound: false };
  const walkOption = options.find((o) => o.legs.every((l) => l.kind === "walk"));
  const rest = options.filter((o) => o !== walkOption);
  const pool = [...rest, ...mmts].sort(
    (a, b) => journeyScore(a, departMin, from, to) - journeyScore(b, departMin, from, to),
  );
  const mainPool = pool.filter((o) => serviceTier(o, departMin) < 2);
  const endedPool = pool.filter((o) => serviceTier(o, departMin) >= 2);
  const kept = mainPool.slice(0, walkOption ? 3 : 4);
  const bestRunningMmts = mainPool.find((o) => o.backup);
  if (bestRunningMmts && !kept.includes(bestRunningMmts)) kept.push(bestRunningMmts);
  const ended = endedPool.slice(0, 2);
  const bestEndedMmts = endedPool.find((o) => o.backup);
  if (!bestRunningMmts && bestEndedMmts && !ended.includes(bestEndedMmts)) {
    ended.push(bestEndedMmts);
  }
  return {
    options: walkOption ? [walkOption, ...kept, ...ended] : [...kept, ...ended],
    mmtsFound: true,
  };
}

/** Stops ridden through on a planner leg, from the route's own stop list:
 *  the direction (regular patterns first) where board comes before alight. */
async function legPath(
  route: string,
  board: string | null,
  alight: string | null,
): Promise<{ name: string; lat: number; lon: number }[]> {
  if (!board || !alight) return [];
  let dirs: { trips: number; stops: { name: string; lat: number; lon: number }[] }[];
  try {
    const data = await fetchRoute(route);
    dirs = arr(data.directions)
      .map((d) => ({
        trips: num(d.trips_a_day) ?? 0,
        stops: arr(d.stops).flatMap((s) => {
          const name = str(s.name);
          const lat = num(s.lat);
          const lon = num(s.lon);
          return name && lat !== null && lon !== null ? [{ name, lat, lon }] : [];
        }),
      }))
      .sort((a, b) => b.trips - a.trips);
  } catch {
    dirs = localRoute(route).map((d) => ({ trips: d.tripsPerDay, stops: d.stops }));
  }
  let best: { name: string; lat: number; lon: number }[] | null = null;
  for (const minTrips of [3, 1]) {
    for (const dir of dirs) {
      if (dir.trips < minTrips) continue;
      const bi = dir.stops.findIndex((s) => s.name.toLowerCase() === board.toLowerCase());
      const ai = dir.stops.findIndex(
        (s, i) => i > bi && s.name.toLowerCase() === alight.toLowerCase(),
      );
      if (bi < 0 || ai <= bi) continue;
      const slice = dir.stops.slice(bi, ai + 1);
      if (!best || slice.length < best.length) best = slice;
    }
    if (best) break;
  }
  return best ?? [];
}

/* ---------------- Road tracing ----------------
   The timetable feed gives stop coordinates only, so joining the dots
   drew straight lines across blocks. Instead each map segment is routed
   along real roads (OSRM on OpenStreetMap data, FOSSGIS public server):
   car profile between consecutive bus stops, foot profile for walks.
   Verified 25 Dec 2026 on 16AK Secunderabad -> Vayupuri: routed
   11.3 km vs 11.5 km for the GTFS shape in the feed's zip (shapes are
   not exposed by the API and exist for one direction only, so routing
   stop-to-stop is what traces every leg, variants included).
   Any failure returns an empty geometry and the client keeps the
   straight stop-to-stop line rather than showing nothing. */

interface TracePoint { lat: number; lon: number }

const traceCache = new Map<string, Promise<TracePoint[]>>();

function simplifyPath(points: TracePoint[], epsM: number): TracePoint[] {
  if (points.length <= 2) return points;
  const first = points[0] as TracePoint;
  const last = points[points.length - 1] as TracePoint;
  const kx = Math.cos((first.lat * Math.PI) / 180) * 111_320;
  const ky = 110_540;
  const ax = first.lon * kx;
  const ay = first.lat * ky;
  const bx = last.lon * kx;
  const by = last.lat * ky;
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy) || 1;
  let dMax = 0;
  let idx = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i] as TracePoint;
    const d = Math.abs(dy * (p.lon * kx) - dx * (p.lat * ky) + bx * ay - by * ax) / len;
    if (d > dMax) { dMax = d; idx = i; }
  }
  if (dMax > epsM) {
    return [
      ...simplifyPath(points.slice(0, idx + 1), epsM).slice(0, -1),
      ...simplifyPath(points.slice(idx), epsM),
    ];
  }
  return [first, last];
}

/** Route one chunk of waypoints (<=45) along roads; [] on any failure. */
async function traceChunk(waypoints: TracePoint[], profile: "car" | "foot"): Promise<TracePoint[]> {
  const coords = waypoints.map((p) => `${p.lon.toFixed(5)},${p.lat.toFixed(5)}`).join(";");
  const host = profile === "car" ? "routed-car" : "routed-foot";
  const url = `https://routing.openstreetmap.de/${host}/route/v1/driving/${coords}` +
    `?overview=full&geometries=geojson&steps=true`;
  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "hyderabad-bus-navigator (personal transit planner)" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as Record<string, unknown>;
  if (data.code !== "Ok") return [];
  const route = arr(data.routes)[0];
  if (!route) return [];
  const legs = arr(route.legs);
  if (legs.length !== waypoints.length - 1) return [];

  const out: TracePoint[] = [];
  const push = (p: TracePoint) => {
    const prev = out[out.length - 1];
    if (!prev || haversineM(prev.lat, prev.lon, p.lat, p.lon) > 2) out.push(p);
  };
  legs.forEach((leg, i) => {
    const a = waypoints[i] as TracePoint;
    const b = waypoints[i + 1] as TracePoint;
    // Anchor the line on the stop dot itself, then follow the road.
    push(a);
    const straightM = haversineM(a.lat, a.lon, b.lat, b.lon);
    const routedM = num(leg.distance) ?? 0;
    // A leg that loops absurdly (one-way spur to reach a stop across a
    // divided road) reads worse than the straight hop; keep it straight.
    if (routedM > straightM * 3 + 800) return;
    for (const step of arr(leg.steps)) {
      const geom = (step.geometry ?? {}) as Record<string, unknown>;
      const coordsArr = Array.isArray(geom.coordinates) ? geom.coordinates : [];
      for (const c of coordsArr) {
        if (Array.isArray(c) && typeof c[0] === "number" && typeof c[1] === "number") {
          push({ lat: c[1], lon: c[0] });
        }
      }
    }
  });
  const lastWp = waypoints[waypoints.length - 1];
  if (lastWp) push(lastWp);
  return out;
}

async function tracePath(points: TracePoint[], profile: "car" | "foot"): Promise<TracePoint[]> {
  // Drop near-duplicate waypoints (twin stops share coordinates).
  const waypoints = points.filter(
    (p, i) => i === 0 || haversineM(points[i - 1]?.lat ?? p.lat, points[i - 1]?.lon ?? p.lon, p.lat, p.lon) > 15,
  );
  if (waypoints.length < 2) return [];
  const key = `${profile}|${waypoints.map((p) => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`).join(";")}`;
  let cached = traceCache.get(key);
  if (!cached) {
    cached = (async () => {
      // Long routes are chunked so no single request carries 100+ stops.
      const chunks: TracePoint[][] = [];
      for (let i = 0; i < waypoints.length - 1; i += 44) {
        chunks.push(waypoints.slice(i, i + 45));
      }
      const parts = await Promise.all(chunks.map((c) => traceChunk(c, profile).catch(() => [])));
      if (parts.some((p) => p.length < 2)) return [];
      const joined: TracePoint[] = [];
      for (const part of parts) {
        for (const p of part) {
          const prev = joined[joined.length - 1];
          if (!prev || haversineM(prev.lat, prev.lon, p.lat, p.lon) > 2) joined.push(p);
        }
      }
      let simplified = simplifyPath(joined, 7);
      if (simplified.length > 700) simplified = simplifyPath(joined, 15);
      return simplified.map((p) => ({
        lat: Math.round(p.lat * 100_000) / 100_000,
        lon: Math.round(p.lon * 100_000) / 100_000,
      }));
    })().catch(() => [] as TracePoint[]);
    traceCache.set(key, cached);
    // Don't cache failures for the page session.
    void cached.then((g) => { if (g.length === 0) traceCache.delete(key); });
  }
  return cached;
}

export const Actions = {
  searchPlaces: defineAction({
    description: "Searches Hyderabad bus stops, landmarks and metro stations by name for the From/To autocomplete; MMTS stations are included only when includeMmts is true (backup mode, default off).",
    request: z.object({
      q: z.string().trim().min(1).max(80),
      includeMmts: z.boolean().optional(),
    }),
    response: z.object({ places: z.array(placeSchema) }),
    async handler(_ctx, args) {
      // Metro stations are bundled offline and always searchable;
      // an interchange is one entry carrying both line colours.
      const qLower = args.q.trim().toLowerCase();
      const metroPlaces = searchMetroStations(args.q).map((station) => ({
        name: station.name,
        kind: "metro",
        lat: station.lat as number | null,
        lon: station.lon as number | null,
        tripsPerDay: null as number | null,
        metroLines: station.lines as string[],
        strong: station.name.toLowerCase() === qLower ||
          station.name.toLowerCase().startsWith(qLower),
      }));
      // MMTS stations join autocomplete only with the toggle on —
      // with it off, search is exactly as before (separate track).
      const mmtsPlaces = args.includeMmts
        ? searchMmtsStations(args.q).map((station) => ({
            name: station.name,
            kind: "mmts",
            lat: station.lat as number | null,
            lon: station.lon as number | null,
            tripsPerDay: null as number | null,
            metroLines: [] as string[],
          }))
        : [];
      const mergeMetro = (
        busPlaces: { name: string; kind: string; lat: number | null; lon: number | null; tripsPerDay: number | null; metroLines: string[] }[],
      ) => {
        const metroNames = new Set(metroPlaces.map((m) => m.name.toLowerCase()));
        const bus = busPlaces.filter((b) => !metroNames.has(b.name.toLowerCase()));
        const strong = metroPlaces.filter((m) => m.strong).map(({ strong: _s, ...rest }) => rest);
        const weak = metroPlaces.filter((m) => !m.strong).map(({ strong: _s, ...rest }) => rest);
        // MMTS entries keep their own identity even where a metro or
        // bus stop shares the name (Begumpet, Malakpet): the rider
        // opted in and must be able to pick the railway station.
        return [...strong, ...mmtsPlaces, ...bus, ...weak].slice(0, 9);
      };
      let data: Record<string, unknown>;
      try {
        data = await apiGet("stops", { q: args.q, limit: "12" }, 4_500);
      } catch (e) {
        // Offline autocomplete from the bundled timetable. Only when
        // that also has nothing is this an honest "couldn't search".
        const local = localSearch(args.q);
        if (local.length === 0 && metroPlaces.length === 0 && mmtsPlaces.length === 0) throw e;
        return {
          places: mergeMetro(local.map((p) => ({
            name: p.name, kind: "stop", lat: p.lat, lon: p.lon, tripsPerDay: p.tripsPerDay,
            metroLines: [] as string[],
          }))),
        };
      }
      // The feed returns twin stops (both sides of the road) under one name;
      // collapse duplicates, keeping the busiest entry per name.
      const byName = new Map<string, { name: string; kind: string; lat: number | null; lon: number | null; tripsPerDay: number | null; metroLines: string[] }>();
      for (const p of arr(data.places)) {
        const name = str(p.name);
        if (!name) continue;
        const entry = {
          name,
          kind: str(p.kind) ?? "stop",
          lat: num(p.lat),
          lon: num(p.lon),
          tripsPerDay: num(p.trips_a_day),
          metroLines: [] as string[],
        };
        const prev = byName.get(name.toLowerCase());
        if (!prev || (entry.tripsPerDay ?? 0) > (prev.tripsPerDay ?? 0)) {
          byName.set(name.toLowerCase(), entry);
        }
      }
      const q = args.q.trim().toLowerCase();
      const places = [...byName.values()].sort((a, b) => {
        const rank = (p: typeof a) =>
          (p.name.toLowerCase() === q ? 2 : p.name.toLowerCase().startsWith(q) ? 1 : 0);
        return rank(b) - rank(a) || (b.tripsPerDay ?? 0) - (a.tripsPerDay ?? 0);
      });
      if (places.length === 0) {
        return {
          places: mergeMetro(localSearch(args.q).map((p) => ({
            name: p.name, kind: "stop", lat: p.lat, lon: p.lon, tripsPerDay: p.tripsPerDay,
            metroLines: [] as string[],
          }))),
        };
      }
      return { places: mergeMetro(places) };
    },
  }),

  planJourney: defineAction({
    description:
      "Plans journeys across Hyderabad between two places (names or 'lat,lon') across bus and metro: direct no-change buses and metro-first multimodal options ranked on honest total time, with which stop or station to wait at, frequency and estimated ride time. MMTS backup options are added only when includeMmts is true (default off).",
    request: z.object({
      from: z.string().trim().min(1).max(120),
      to: z.string().trim().min(1).max(120),
      time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      includeMmts: z.boolean().optional(),
    }),
    response: z.object({
      error: z.string().nullable(),
      /** "not_found": the place really is not in the network.
       *  "unavailable": bus data could not be reached and the offline
       *  timetable does not know the place either — retry, don't
       *  retype. Never report one as the other. */
      errorKind: z.enum(["not_found", "unavailable"]).nullable(),
      fromName: z.string().nullable(),
      fromLat: z.number().nullable(),
      fromLon: z.number().nullable(),
      toName: z.string().nullable(),
      toLat: z.number().nullable(),
      toLon: z.number().nullable(),
      options: z.array(optionSchema),
      source: z.string().nullable(),
      /** MMTS backup mode echo: whether it was asked for, and
       *  whether any MMTS option fitted the trip. */
      mmtsIncluded: z.boolean().optional(),
      mmtsFound: z.boolean().optional(),
    }),
    async handler(_ctx, args) {
      const includeMmts = args.includeMmts === true;
      const [fromRes, toRes] = await Promise.all([
        resolvePlace(args.from, includeMmts),
        resolvePlace(args.to, includeMmts),
      ]);
      if (fromRes.kind !== "place" || toRes.kind !== "place") {
        const unavailable = fromRes.kind === "unavailable" || toRes.kind === "unavailable";
        const missing = fromRes.kind !== "place" ? args.from : args.to;
        const fromPlace = fromRes.kind === "place" ? fromRes.place : null;
        const toPlace = toRes.kind === "place" ? toRes.place : null;
        return {
          error: unavailable
            ? `Bus data is unreachable right now, and "${missing}" isn't in the offline timetable either.`
            : `Couldn't find "${missing}" in the Hyderabad bus network.`,
          errorKind: unavailable ? ("unavailable" as const) : ("not_found" as const),
          fromName: fromPlace?.name ?? null, fromLat: fromPlace?.lat ?? null, fromLon: fromPlace?.lon ?? null,
          toName: toPlace?.name ?? null, toLat: toPlace?.lat ?? null, toLon: toPlace?.lon ?? null,
          options: [], source: null,
        };
      }
      const from = fromRes.place;
      const to = toRes.place;
      const departMin = departMinute(args.time);

      // Either end resolved offline means the live service is down (or
      // does not know the stop): plan from the bundled timetable rather
      // than waiting on more doomed live calls.
      if (fromRes.offline || toRes.offline) {
        const planned = localPlan(from, to, departMin);
        const merged = includeMmts
          ? mergeMmtsOptions(planned, from, to, departMin)
          : { options: planned, mmtsFound: false };
        const options = annotateService(merged.options, departMin);
        return {
          error: options.length === 0
            ? "No journey found between those places in the timetable."
            : null,
          errorKind: null,
          fromName: from.name, fromLat: from.lat, fromLon: from.lon,
          toName: to.name, toLat: to.lat, toLon: to.lon,
          options, source: "offline-timetable",
          mmtsIncluded: includeMmts, mmtsFound: merged.mmtsFound,
        };
      }

      // In parallel: upstream planner (transfer skeletons), departures at
      // both ends + nearby-stop routes (direct-bus candidates).
      const planParams: Record<string, string> = { from: args.from, to: args.to };
      if (args.time) planParams.time = args.time;
      const [planData, originDeps, destDeps, originNearby, destNearby] = await Promise.all([
        apiGet("plan", planParams).catch(() => ({} as Record<string, unknown>)),
        fetchDepartures(args.from, args.time),
        fetchDepartures(args.to, args.time),
        nearbyRouteNames(from.lat, from.lon),
        nearbyRouteNames(to.lat, to.lon),
      ]);

      // --- Direct buses: routes serving both ends, verified by stop list.
      const originRoutes = new Map<string, number>(); // route -> best everyMin
      for (const e of originDeps) {
        const prev = originRoutes.get(e.route);
        if (prev === undefined || (e.everyMin ?? 999) < prev) originRoutes.set(e.route, e.everyMin ?? 999);
      }
      for (const r of originNearby) if (!originRoutes.has(r)) originRoutes.set(r, 999);
      const destRoutes = new Set<string>([...destDeps.map((e) => e.route), ...destNearby]);
      const candidateSet = new Set(
        [...originRoutes.entries()]
          .filter(([route]) => destRoutes.has(route))
          .sort((a, b) => a[1] - b[1])
          .slice(0, 14)
          .map(([route]) => route),
      );
      for (const local of localDirectRoutes(from, to)
        .sort((a, b) => b.tripsPerDay - a.tripsPerDay)
        .slice(0, 8)) {
        candidateSet.add(local.route);
      }
      const candidates = [...candidateSet].slice(0, 22);
      const verified = (
        await Promise.all(candidates.map((r) => verifyDirectRoute(r, from, to, originDeps)))
      ).filter((d): d is DirectRoute => d !== null);

      const regular = verified.some((d) => d.tripsPerDay >= 10)
        ? verified.filter((d) => d.tripsPerDay >= 5)
        : verified;
      const directOptions = groupDirectOptions(verified, departMin);

      // --- Transfer options from the upstream planner, re-timed + re-ranked.
      const rawOptions = arr(planData.options);
      const stopNames = new Set<string>();
      for (const opt of rawOptions) {
        for (const leg of arr(opt.legs)) {
          const b = str(leg.board);
          const a = str(leg.alight);
          if (b) stopNames.add(b);
          if (a) stopNames.add(a);
        }
      }
      const coords = new Map<string, { lat: number; lon: number } | null>();
      await Promise.all([...stopNames].map(async (name) => coords.set(name, await stopCoords(name))));

      // Route-map paths for planner legs, fetched in parallel (route stop
      // lists are cached per process, so repeats are free).
      const pathByLeg = new Map<string, { name: string; lat: number; lon: number }[]>();
      const legKeys = new Set<string>();
      for (const opt of rawOptions) {
        for (const leg of arr(opt.legs)) {
          const bus = str(leg.bus);
          if (bus) legKeys.add(`${bus}|${str(leg.board) ?? ""}|${str(leg.alight) ?? ""}`);
        }
      }
      await Promise.all(
        [...legKeys].map(async (key) => {
          const [bus = "", board = "", alight = ""] = key.split("|");
          pathByLeg.set(key, await legPath(bus, board || null, alight || null));
        }),
      );

      const directRouteNames = new Set(regular.map((d) => d.route));
      const seen = new Set<string>();
      const transferOptions: { option: JourneyOption; score: number }[] = [];
      for (const opt of rawOptions) {
        const legs: Leg[] = [];
        let walkTotal = 0;
        let waitTotal = 0;
        let rideTotal = 0;
        let busCount = 0;
        let firstEvery: number | null = null;
        for (const leg of arr(opt.legs)) {
          const bus = str(leg.bus);
          if (!bus) {
            const feedWalkM = num(leg.walk_m);
            const walkM = feedWalkM !== null ? roadWalkM(feedWalkM) : null;
            const wm = walkM !== null ? walkMinFor(walkM) : (num(leg.walk_min) ?? 0);
            walkTotal += wm;
            if (wm > 0) {
              legs.push({
                kind: "walk", bus: null, metroLine: null, walkTo: null, towards: null, board: null, boardHint: null,
                boardLat: null, boardLon: null,
                alight: null, alightLat: null, alightLon: null, stops: null, everyMin: null,
                rideMin: null, alsoWorks: [], walkMin: wm, walkM,
                walkRole: str(leg.role),
                serviceFirstMin: null, serviceLastMin: null, path: [],
              });
            }
            continue;
          }
          busCount++;
          const board = str(leg.board);
          const alight = str(leg.alight);
          const bc = board ? coords.get(board) : null;
          const ac = alight ? coords.get(alight) : null;
          const stops = num(leg.stops);
          const straightM = bc && ac ? haversineM(bc.lat, bc.lon, ac.lat, ac.lon) : (stops ?? 5) * 450;
          const rideMin = estimateRideMin(straightM * 1.3, stops);
          const everyMin = num(leg.every_min);
          if (busCount === 1) firstEvery = everyMin;
          waitTotal += waitMinFor(everyMin);
          rideTotal += rideMin;
          legs.push({
            kind: "bus", bus, metroLine: null, walkTo: null, towards: str(leg.towards), board,
            boardHint: legBoardHint(board, bc?.lat ?? null, bc?.lon ?? null),
            boardLat: bc?.lat ?? null, boardLon: bc?.lon ?? null, alight,
            alightLat: ac?.lat ?? null, alightLon: ac?.lon ?? null,
            stops, everyMin, rideMin,
            alsoWorks: strArr(leg.other_routes_same_stretch).slice(0, 3),
            walkMin: null, walkM: null, walkRole: null,
            ...(() => {
              const w = localServiceWindow(bus, str(leg.towards), board);
              return {
                serviceFirstMin: w?.firstMin ?? null,
                serviceLastMin: w?.lastMin ?? null,
              };
            })(),
            path: (() => {
              const p = pathByLeg.get(`${bus}|${board ?? ""}|${alight ?? ""}`) ?? [];
              if (p.length >= 2) return p;
              // Fall back to a straight board->alight line on the map.
              const pts: { name: string; lat: number; lon: number }[] = [];
              if (board && bc) pts.push({ name: board, lat: bc.lat, lon: bc.lon });
              if (alight && ac) pts.push({ name: alight, lat: ac.lat, lon: ac.lon });
              return pts;
            })(),
          });
        }
        if (busCount === 0) continue;
        // Name where each walk leg leads (the next boarding stop, or
        // the destination) so the UI can surface it explicitly
        // instead of hiding it inside a change pill.
        legs.forEach((leg, i) => {
          if (leg.kind !== "walk" || leg.walkTo) return;
          const nextVehicle = legs.slice(i + 1).find((l) => l.kind !== "walk");
          leg.walkTo = leg.walkRole === "egress"
            ? to.name
            : nextVehicle?.board ?? to.name;
        });
        const changes = busCount - 1;
        // Our verified direct buses supersede planner "direct" options, and
        // a journey that starts on a direct bus but then changes is silly.
        if (directOptions.length > 0 && changes === 0) continue;
        const firstBus = legs.find((l) => l.kind === "bus")?.bus;
        if (changes > 0 && firstBus && directRouteNames.has(firstBus)) continue;
        const key = legs.filter((l) => l.kind === "bus").map((l) => `${l.bus}@${l.board}`).join(">");
        if (seen.has(key)) continue;
        seen.add(key);
        const total = walkTotal + waitTotal + rideTotal;
        const option: JourneyOption = {
            label: changes === 0 ? "Direct · no changes" : changes === 1 ? "1 change" : `${changes} changes`,
            totalMin: total,
            walkMin: walkTotal,
            waitMin: waitTotal,
            rideMin: rideTotal,
            changes,
            everyMin: firstEvery,
            nextBusAt: null,
            serviceFirstMin: legs.find((l) => l.kind === "bus")?.serviceFirstMin ?? null,
            serviceLastMin: legs.find((l) => l.kind === "bus")?.serviceLastMin ?? null,
          directRoutes: [],
          legs,
        };
        transferOptions.push({
          score: total + changes * VEHICLE_CHANGE_PENALTY_MIN + walkTotal * 0.3 +
            detourPenaltyMin(option, from, to) +
            assessOption(option, departMin).penaltyMin,
          option,
        });
      }
      transferOptions.sort((a, b) => a.score - b.score);
      const sensible = transferOptions.filter((t) => t.option.changes <= 2);
      const pool = sensible.length > 0 ? sensible : transferOptions;
      // Don't pad the list with journeys far worse than the best option:
      // a bad alternative undermines trust in the good one.
      const runningTotals = [
        ...directOptions,
        ...pool.map((t) => t.option),
      ]
        .filter((o) => serviceTier(o, departMin) < 2)
        .map((o) => o.totalMin ?? 999);
      const bestTotal = runningTotals.length > 0 ? Math.min(...runningTotals) : null;
      const transfers = pool
        .filter((t) =>
          serviceTier(t.option, departMin) >= 2 ||
          bestTotal === null ||
          (t.option.totalMin ?? 999) <= bestTotal + (directOptions.length > 0 ? 35 : 60))
        .slice(0, directOptions.length > 0 ? 3 : 4)
        .map((t) => t.option);

      let options: JourneyOption[] = [...directOptions, ...transfers];

      // Short hop? Walking may honestly be the simplest answer.
      const straightM = haversineM(from.lat, from.lon, to.lat, to.lon);
      if (straightM <= 1000) {
        const walkM = roadWalkM(straightM);
        options.unshift({
          label: "Just walk",
          totalMin: walkMinFor(walkM),
          walkMin: walkMinFor(walkM),
          waitMin: 0,
          rideMin: 0,
          changes: 0,
          everyMin: null,
          nextBusAt: null,
          serviceFirstMin: null,
          serviceLastMin: null,
          directRoutes: [],
          legs: [walkLegRoad("egress", walkM, to.name)],
        });
      }

      // Metro (bundled, offline) joins the same honest ranking:
      // it leads only when it genuinely beats the bus on total time.
      options = mergeMetroOptions(options, from, to, departMin);

      // Cross-check against the bundled timetable: if the live answer
      // has no bus journey at all, or no direct bus where the timetable
      // has one (partial live failure — departures/route calls dropped
      // while place lookup worked), the offline plan is the honest one.
      const hasBus = options.some(
        (o) => serviceTier(o, departMin) < 2 && o.legs.some((l) => l.kind === "bus"),
      );
      const hasDirect = options.some(
        (o) => serviceTier(o, departMin) < 2 && o.changes === 0 &&
          o.legs.some((l) => l.kind === "bus"),
      );
      if (!hasBus || !hasDirect) {
        const offline = localPlan(from, to, departMin);
        const offlineHasBus = offline.some(
          (o) => serviceTier(o, departMin) < 2 && o.legs.some((l) => l.kind === "bus"),
        );
        const offlineHasDirect = offline.some(
          (o) => serviceTier(o, departMin) < 2 && o.changes === 0 &&
            o.legs.some((l) => l.kind === "bus"),
        );
        if (offlineHasBus && (!hasBus || offlineHasDirect)) {
          const mergedOffline = includeMmts
            ? mergeMmtsOptions(offline, from, to, departMin)
            : { options: offline, mmtsFound: false };
          return {
            error: null,
            errorKind: null,
            fromName: from.name,
            fromLat: from.lat,
            fromLon: from.lon,
            toName: to.name,
            toLat: to.lat,
            toLon: to.lon,
            options: annotateService(mergedOffline.options, departMin),
            source: "offline-timetable",
            mmtsIncluded: includeMmts, mmtsFound: mergedOffline.mmtsFound,
          };
        }
      }

      const mergedLive = includeMmts
        ? mergeMmtsOptions(options, from, to, departMin)
        : { options, mmtsFound: false };
      return {
        error: mergedLive.options.length === 0
          ? (str(planData.error) ?? "No journey found between those places in the timetable.")
          : null,
        errorKind: null,
        fromName: from.name,
        fromLat: from.lat,
        fromLon: from.lon,
        toName: to.name,
        toLat: to.lat,
        toLon: to.lon,
        options: annotateService(capOptions(mergedLive.options, departMin), departMin),
        source: str(planData.source),
        mmtsIncluded: includeMmts, mmtsFound: mergedLive.mmtsFound,
      };
    },
  }),

  nearbyStops: defineAction({
    description: "Finds the bus stops and metro stations within a search radius of a latitude/longitude, with walking distance and the routes or metro lines serving each.",
    request: z.object({
      lat: z.number().min(-90).max(90),
      lon: z.number().min(-180).max(180),
      radiusM: z.number().int().min(200).max(3000).default(1000),
    }),
    response: z.object({
      landmark: z.string().nullable(),
      stops: z.array(z.object({
        name: z.string(),
        /** Sub-label telling same-name duplicates in this list apart
         *  ("opposite Indian Oil petrol pump", "Stop A"). Null when
         *  the name is unique in the list. */
        hint: z.string().nullable(),
        lat: z.number().nullable(),
        lon: z.number().nullable(),
        walkM: z.number().nullable(),
        walkMin: z.number().nullable(),
        routes: z.array(z.string()),
        routesCount: z.number().nullable(),
        kind: z.string(),
        metroLines: z.array(z.string()),
      })),
    }),
    async handler(_ctx, args) {
      // Metro stations in radius join the same list, nearest first.
      const withMetro = (
        stops: {
          name: string; hint: string | null; lat: number | null; lon: number | null;
          walkM: number | null; walkMin: number | null; routes: string[];
          routesCount: number | null; kind: string; metroLines: string[];
        }[],
      ) => {
        const metro = metroStationsNear(args.lat, args.lon, args.radiusM).map(({ station, distM }) => {
          const walkM = roadWalkM(distM);
          return {
            name: station.name,
            hint: null as string | null,
            lat: station.lat as number | null,
            lon: station.lon as number | null,
            walkM: walkM as number | null,
            walkMin: walkMinFor(walkM) as number | null,
            routes: [] as string[],
            routesCount: null as number | null,
            kind: "metro",
            metroLines: station.lines as string[],
          };
        });
        return [...stops, ...metro]
          .sort((a, b) => (a.walkM ?? 99999) - (b.walkM ?? 99999))
          .slice(0, 40);
      };
      const offline = () => {
        const stops = localNearby(args.lat, args.lon, args.radiusM).map((s) => {
          const walkM = roadWalkM(s.distM);
          return {
            name: s.name,
            lat: s.lat,
            lon: s.lon,
            walkM,
            walkMin: walkMinFor(walkM),
            routes: s.routes,
            routesCount: s.routesCount,
          };
        });
        const hints = duplicateHints(stops);
        return {
          landmark: null,
          stops: withMetro(stops.map((s, i) => ({
            ...s, hint: hints[i] ?? null, kind: "bus", metroLines: [] as string[],
          }))),
        };
      };
      // Centre lookup first, uncaught: if the live service is down this
      // fails once and the bundled timetable answers, instead of every
      // ring point timing out and the empty merge reading as "0 stops".
      let centre: Record<string, unknown>;
      try {
        centre = await apiGet("stops", {
          lat: String(args.lat), lon: String(args.lon), limit: "30",
        });
      } catch {
        return offline();
      }
      // The feed's nearby lookup only reaches ~1 km, so a wider search
      // radius samples extra points on a ring around the user and
      // merges the results, keeping stops whose straight-line distance
      // from the user is inside the radius.
      const points = [{ lat: args.lat, lon: args.lon }];
      const rings = args.radiusM > 2000
        ? [args.radiusM - 800, Math.max(900, args.radiusM - 1600)]
        : args.radiusM > 1100
          ? [args.radiusM - 800]
          : [];
      for (const ringM of rings) {
        for (let i = 0; i < 6; i++) {
          const bearing = (i / 6) * Math.PI * 2 + (ringM % 2) * 0.26;
          points.push({
            lat: args.lat + (ringM * Math.cos(bearing)) / 111_320,
            lon: args.lon +
              (ringM * Math.sin(bearing)) /
                (111_320 * Math.cos((args.lat * Math.PI) / 180)),
          });
        }
      }
      const ringResults = await Promise.all(
        points.slice(1).map((p) =>
          apiGet("stops", { lat: String(p.lat), lon: String(p.lon), limit: "30" })
            .catch(() => ({}) as Record<string, unknown>),
        ),
      );
      const results = [centre, ...ringResults];
      const near = (centre.near ?? {}) as Record<string, unknown>;
      const seen = new Set<string>();
      const stops: {
        name: string; lat: number | null; lon: number | null;
        walkM: number | null; walkMin: number | null;
        routes: string[]; routesCount: number | null; distM: number;
      }[] = [];
      results.forEach((data, pointIndex) => {
        for (const s of arr(data.stops)) {
          const name = str(s.name);
          const lat = num(s.lat);
          const lon = num(s.lon);
          if (!name || lat === null || lon === null) continue;
          const key = `${name}|${lat.toFixed(4)}|${lon.toFixed(4)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const distM = haversineM(args.lat, args.lon, lat, lon);
          if (distM > args.radiusM) continue;
          // One honest basis everywhere: straight-line distance
          // with the 1.25x road factor, centre and ring alike.
          void pointIndex;
          const walkM = roadWalkM(distM);
          stops.push({
            name,
            lat,
            lon,
            walkM,
            walkMin: walkMinFor(walkM),
            routes: strArr(s.routes),
            routesCount: num(s.routes_count),
            distM,
          });
        }
      });
      stops.sort((a, b) => a.distM - b.distM);
      // An empty live answer inside the city is a failure mode, not a
      // fact: only report 0 stops when the timetable agrees there are
      // none within the radius.
      if (stops.length === 0) {
        const local = offline();
        if (local.stops.length > 0) return local;
      }
      const shown = stops.slice(0, 40).map(({ distM: _distM, ...rest }) => rest);
      const hints = duplicateHints(shown);
      return {
        landmark: str(near.landmark),
        stops: withMetro(shown.map((s, i) => ({
          ...s, hint: hints[i] ?? null, kind: "bus", metroLines: [] as string[],
        }))),
      };
    },
  }),

  stopDepartures: defineAction({
    description: "Lists upcoming timetable departures from a named Hyderabad bus stop, grouped by route and direction with frequency.",
    request: z.object({
      stop: z.string().trim().min(1).max(120),
      windowMin: z.number().int().min(15).max(360).default(90),
    }),
    response: z.object({
      error: z.string().nullable(),
      stopName: z.string().nullable(),
      lat: z.number().nullable(),
      lon: z.number().nullable(),
      fromTime: z.string().nullable(),
      dayNote: z.string().nullable(),
      routes: z.array(z.object({
        route: z.string(),
        towards: z.string().nullable(),
        first: z.string().nullable(),
        everyMin: z.number().nullable(),
        departures: z.number().nullable(),
      })),
    }),
    async handler(_ctx, args) {
      // Offline: how often each bus runs from here, from pattern
      // headways. No invented next-bus clock time (first: null).
      const offline = () => {
        const local = localDepartures(args.stop);
        if (!local) return null;
        return {
          error: null,
          stopName: local.stopName,
          lat: local.lat,
          lon: local.lon,
          fromTime: null,
          dayNote: null,
          routes: local.routes.map((r) => ({
            route: r.route,
            towards: r.towards,
            first: null,
            everyMin: r.everyMin,
            departures: r.tripsPerDay,
          })),
        };
      };
      let data: Record<string, unknown>;
      try {
        data = await apiGet("departures", {
          stop: args.stop,
          window_min: String(args.windowMin),
          limit: "40",
        });
      } catch (e) {
        const local = offline();
        if (!local) throw e;
        return local;
      }
      if (str(data.error)) {
        const local = offline();
        if (local) return local;
      }
      const stop = (data.stop ?? {}) as Record<string, unknown>;
      const time = (data.time ?? {}) as Record<string, unknown>;
      const timetable = (data.timetable ?? {}) as Record<string, unknown>;
      return {
        error: str(data.error),
        stopName: str(stop.name),
        lat: num(stop.lat),
        lon: num(stop.lon),
        fromTime: str(time.from),
        dayNote: str(time.day_note),
        routes: arr(timetable.routes).flatMap((r) => {
          const route = str(r.route);
          if (!route) return [];
          return [{
            route,
            towards: str(r.towards),
            first: str(r.first),
            everyMin: num(r.every_min),
            departures: num(r.departures),
          }];
        }),
      };
    },
  }),

  routeStops: defineAction({
    description: "Shows every stop on a Hyderabad bus route number, per direction, with first/last bus and trips per day. A metro line (Red/Blue/Green) or metro station name returns that line's stations instead.",
    request: z.object({ route: z.string().trim().min(1).max(20) }),
    response: z.object({
      error: z.string().nullable(),
      route: z.string().nullable(),
      directions: z.array(z.object({
        towards: z.string().nullable(),
        tripsPerDay: z.number().nullable(),
        first: z.string().nullable(),
        /** Last bus from the origin stop, and first/last as minutes
         *  since midnight (last may exceed 1440) for the service-window
         *  notice. From the bundled timetable — the live feed's own
         *  "last" is unreliable (16AK towards Secunderabad: 05:30). */
        last: z.string().nullable(),
        firstMin: z.number().nullable(),
        lastMin: z.number().nullable(),
        stops: z.array(z.object({
          name: z.string(),
          lat: z.number().nullable(),
          lon: z.number().nullable(),
        })),
      })),
    }),
    async handler(_ctx, args) {
      const routeName = args.route.trim().toUpperCase();
      const metroQuery = args.route.trim().toLowerCase().replace(/\bmetro\b/g, "").trim();
      const metroLineMatch = METRO_LINES.find(
        (l) => metroQuery === l.id || metroQuery === `${l.id} line`,
      );
      const metroStationMatch = metroLineMatch ? null : findMetroStation(args.route);
      if (metroLineMatch || metroStationMatch) {
        const lines = metroLineMatch
          ? [metroLineMatch]
          : METRO_LINES.filter((l) => metroStationMatch?.lines.includes(l.id));
        return {
          error: null,
          route: metroLineMatch ? metroLineMatch.name : (metroStationMatch?.name ?? null),
          directions: lines.flatMap((line) => [
            {
              towards: line.stations[line.stations.length - 1]?.name ?? null,
              tripsPerDay: null,
              first: null,
              last: null,
              firstMin: null,
              lastMin: null,
              stops: line.stations.map((s) => ({ name: s.name, lat: s.lat, lon: s.lon })),
            },
            {
              towards: line.stations[0]?.name ?? null,
              tripsPerDay: null,
              first: null,
              last: null,
              firstMin: null,
              lastMin: null,
              stops: [...line.stations].reverse().map((s) => ({ name: s.name, lat: s.lat, lon: s.lon })),
            },
          ]),
        };
      }
      const offline = () => {
        const directions = localRoute(routeName);
        if (directions.length === 0) return null;
        return { error: null, route: routeName, directions };
      };
      let data: Record<string, unknown>;
      try {
        data = await fetchRoute(routeName);
      } catch (e) {
        const local = offline();
        if (!local) throw e;
        return local;
      }
      // Busiest direction first: the feed lists rare variants (1 trip/day)
      // ahead of the main pattern, which reads as the wrong route.
      const localDirs = localRoute(routeName);
      const directions = arr(data.directions)
        .map((d) => {
          const towards = str(d.towards);
          const stops = arr(d.stops).flatMap((s) => {
            const name = str(s.name);
            if (!name) return [];
            return [{ name, lat: num(s.lat), lon: num(s.lon) }];
          });
          // Match the live direction to its bundled pattern by
          // destination, then closest trips/stops/first-bus. Origin
          // name alone misleads: live 117 towards Uppal starts at
          // Ecil X Road in the feed but is the 135-trip Kushaiguda
          // pattern (first 06:05, last 20:18), not the small Ecil
          // variant that ends at 16:50.
          const origin = stops[0]?.name.toLowerCase();
          const liveFirst = str(d.first);
          const liveFirstMin = liveFirst
            ? Number(liveFirst.split(":")[0]) * 60 + Number(liveFirst.split(":")[1])
            : null;
          const local = localDirs
            .filter((l) => l.towards.toLowerCase() === (towards ?? "").toLowerCase())
            .sort((a, b) => {
              const score = (l: (typeof localDirs)[number]) =>
                Math.abs(l.tripsPerDay - (num(d.trips_a_day) ?? 0)) +
                Math.abs(l.stops.length - stops.length) * 5 +
                (liveFirstMin !== null && Number.isFinite(liveFirstMin)
                  ? Math.abs(l.firstMin - liveFirstMin) / 10
                  : 0) +
                (l.stops[0]?.name.toLowerCase() === origin ? 0 : 20);
              return score(a) - score(b);
            })[0] ?? null;
          return {
            towards,
            tripsPerDay: num(d.trips_a_day),
            first: str(d.first),
            last: local?.last ?? null,
            firstMin: local?.firstMin ?? null,
            lastMin: local?.lastMin ?? null,
            stops,
          };
        })
        .sort((a, b) => (b.tripsPerDay ?? 0) - (a.tripsPerDay ?? 0));
      if (directions.length === 0) {
        const local = offline();
        if (local) return local;
      }
      return {
        error: str(data.error),
        route: str(data.route),
        directions,
      };
    },
  }),

  metroLines: defineAction({
    description: "Lists the three Hyderabad Metro lines with every station in order, coordinates and interchange lines, from the bundled offline network.",
    request: z.object({}),
    response: z.object({
      lines: z.array(z.object({
        id: z.string(),
        name: z.string(),
        color: z.string(),
        stations: z.array(z.object({
          name: z.string(),
          lat: z.number(),
          lon: z.number(),
          interchangeLines: z.array(z.string()),
        })),
      })),
    }),
    async handler() {
      return {
        lines: METRO_LINES.map((line) => ({
          id: line.id,
          name: line.name,
          color: line.color,
          stations: line.stations.map((s) => ({
            name: s.name,
            lat: s.lat,
            lon: s.lon,
            interchangeLines: metroInterchangeLines(s.name, line.id),
          })),
        })),
      };
    },
  }),

  tracePaths: defineAction({
    description:
      "Traces map lines along real roads between consecutive stops (car profile) or along walking paths (foot profile), so route lines follow streets instead of cutting straight across blocks. Empty geometry means tracing failed and the straight line should be kept.",
    request: z.object({
      paths: z.array(z.object({
        id: z.string().min(1).max(20),
        profile: z.enum(["car", "foot"]),
        points: z.array(z.object({
          lat: z.number().min(-90).max(90),
          lon: z.number().min(-180).max(180),
        })).min(2).max(140),
      })).min(1).max(16),
    }),
    response: z.object({
      paths: z.array(z.object({
        id: z.string(),
        geometry: z.array(z.object({ lat: z.number(), lon: z.number() })),
      })),
    }),
    async handler(_ctx, args) {
      // Small concurrency pool: the public routing server is a shared
      // resource, and a nearby-stops map asks for ~10 walks at once.
      const results: { id: string; geometry: TracePoint[] }[] = [];
      const queue = [...args.paths];
      async function worker() {
        for (;;) {
          const next = queue.shift();
          if (!next) return;
          results.push({ id: next.id, geometry: await tracePath(next.points, next.profile) });
        }
      }
      await Promise.all([worker(), worker(), worker(), worker()]);
      const byId = new Map(results.map((r) => [r.id, r.geometry]));
      return { paths: args.paths.map((p) => ({ id: p.id, geometry: byId.get(p.id) ?? [] })) };
    },
  }),

  listSavedAndRecents: defineAction({
    description: "Lists the user's saved places and recent journeys in the bus navigator.",
    request: z.object({}),
    response: z.object({
      saved: z.array(z.object({
        id: z.number(), label: z.string(), query: z.string(),
        lat: z.number().nullable(), lon: z.number().nullable(),
      })),
      recents: z.array(z.object({
        id: z.number(), fromLabel: z.string(), fromQuery: z.string(),
        toLabel: z.string(), toQuery: z.string(),
      })),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const saved = await db.select().from(schema.savedPlaces).orderBy(desc(schema.savedPlaces.id)).limit(24);
      const recents = await db.select().from(schema.recentJourneys).orderBy(desc(schema.recentJourneys.id)).limit(8);
      return {
        saved: saved.map((s) => ({ id: s.id, label: s.label, query: s.query, lat: s.lat, lon: s.lon })),
        recents: recents.map((r) => ({
          id: r.id, fromLabel: r.fromLabel, fromQuery: r.fromQuery,
          toLabel: r.toLabel, toQuery: r.toQuery,
        })),
      };
    },
  }),

  savePlace: defineAction({
    description: "Saves a place (stop or landmark) to the user's saved places in the bus navigator.",
    request: z.object({
      label: z.string().trim().min(1).max(80),
      query: z.string().trim().min(1).max(120),
      lat: z.number().nullable().optional(),
      lon: z.number().nullable().optional(),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.savedPlaces)
        .where(eq(schema.savedPlaces.query, args.query)).limit(1);
      if (existing[0]) return { id: existing[0].id };
      const [row] = await db.insert(schema.savedPlaces).values({
        label: args.label, query: args.query,
        lat: args.lat ?? null, lon: args.lon ?? null,
      }).returning();
      if (!row) throw new Error("Could not save that place.");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  deleteSavedPlace: defineAction({
    description: "Removes a saved place from the bus navigator.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.savedPlaces).where(eq(schema.savedPlaces.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  recordJourney: defineAction({
    description: "Records a planned journey in the user's recent journeys.",
    request: z.object({
      fromLabel: z.string().trim().min(1).max(80),
      fromQuery: z.string().trim().min(1).max(120),
      toLabel: z.string().trim().min(1).max(80),
      toQuery: z.string().trim().min(1).max(120),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const latest = await db.select().from(schema.recentJourneys)
        .orderBy(desc(schema.recentJourneys.id)).limit(1);
      const prev = latest[0];
      if (prev && prev.fromQuery === args.fromQuery && prev.toQuery === args.toQuery) {
        return { ok: true };
      }
      await db.insert(schema.recentJourneys).values(args);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  clearRecents: defineAction({
    description: "Clears the user's recent journeys in the bus navigator.",
    request: z.object({}),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.recentJourneys);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
};

export type ActionMap = typeof Actions;
