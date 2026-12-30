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
  METRO_CHANGE_WALK_MIN,
  findMetroStation,
  metroLine,
  metroPath,
  metroStationsNear,
  searchMetroStations,
  type MetroStation,
} from "./metro-data";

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
  return Math.max(1, Math.round(m / 72)); // ~4.3 km/h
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
async function resolvePlace(query: string): Promise<ResolveResult> {
  const m = LATLON_RE.exec(query.trim());
  if (m) {
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      return { kind: "place", place: { name: null, lat, lon, query }, offline: false };
    }
    return { kind: "not_found" };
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
  kind: z.enum(["bus", "walk", "metro"]),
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
  directRoutes: z.array(directRouteSchema),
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
 * difference, not by a minute or two. */
const VEHICLE_CHANGE_PENALTY_MIN = 24;
const METRO_INTERCHANGE_PENALTY_MIN = 5;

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

/** One ranking score for every journey kind, so bus-only, metro and
 *  mixed options compete on the same terms: honest total time, the
 *  change penalties above, a mild dislike of walking, and a small
 *  simplicity credit for a direct bus. */
function journeyScore(option: JourneyOption): number {
  const isDirectBus = option.changes === 0 && option.legs.some((l) => l.kind === "bus");
  return (option.totalMin ?? 999) +
    changePenaltyMin(option.legs) +
    (option.walkMin ?? 0) * 0.15 -
    (isDirectBus ? 4 : 0);
}

function walkLeg(role: string, m: number, walkTo: string | null = null): Leg {
  return {
    kind: "walk", bus: null, metroLine: null, walkTo, towards: null, board: null, boardHint: null,
    boardLat: null, boardLon: null,
    alight: null, alightLat: null, alightLon: null, stops: null, everyMin: null,
    rideMin: null, alsoWorks: [], walkMin: walkMinFor(m), walkM: m, walkRole: role,
    serviceFirstMin: null, serviceLastMin: null, path: [],
  };
}

function directOption(group: DirectRoute[]): JourneyOption {
  const frequent = group.filter((r) => r.everyMin !== null && r.everyMin <= 45);
  const usable = frequent.length >= 2 ? frequent : group;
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
    legs.push(walkLeg("access", primary.walkFromM));
    walkTotal += walkMinFor(primary.walkFromM);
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
    walkTotal += walkMinFor(primary.walkToM);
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
function groupDirectOptions(verified: DirectRoute[]): JourneyOption[] {
  const regular = verified.some((d) => d.tripsPerDay >= 10)
    ? verified.filter((d) => d.tripsPerDay >= 5)
    : verified;
  const groups = new Map<string, DirectRoute[]>();
  for (const d of regular) {
    const key = `${d.board.toLowerCase()}|${d.alight.toLowerCase()}`;
    const g = groups.get(key) ?? [];
    g.push(d);
    groups.set(key, g);
  }
  const rankedGroups = [...groups.values()]
    .map((g) => ({ option: directOption(g), score: Math.min(...g.map((r) => r.score)) }))
    .sort((a, b) => a.score - b.score);
  return rankedGroups
    .filter((g, i) => {
      if (i === 0) return true;
      const first = rankedGroups[0]?.option;
      if (!first) return false;
      const competitive = (g.option.totalMin ?? 999) <= (first.totalMin ?? 0) + 15;
      const longWalk = (g.option.walkMin ?? 0) >= 8 && (first.walkMin ?? 0) <= 2;
      const firstRoutes = new Set(first.directRoutes.map((r) => r.route));
      const subset = g.option.directRoutes.every((r) => firstRoutes.has(r.route));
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
          legs.push(walkLeg("access", Math.round(accessM)));
          walkTotal += walkMinFor(accessM);
        }
        legs.push(busLegFromRide(ride1));
        if (changeWalkM > 120) {
          legs.push(walkLeg("change", changeWalkM));
          walkTotal += walkMinFor(changeWalkM);
        }
        legs.push(busLegFromRide(ride2));
        if (egressM > 350) {
          legs.push(walkLeg("egress", Math.round(egressM)));
          walkTotal += walkMinFor(egressM);
        }
        const waitTotal = waitMinFor(pattern.everyMin) + waitMinFor(dest.pattern.everyMin);
        const rideTotal = ride1.rideMin + ride2.rideMin;
        const total = walkTotal + waitTotal + rideTotal;
        candidates.push({
          score: total + VEHICLE_CHANGE_PENALTY_MIN + walkTotal * 0.3,
          option: {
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
          },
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

function localPlan(from: ResolvedPlace, to: ResolvedPlace): JourneyOption[] {
  const verified = localDirectRoutes(from, to);
  const directOptions = groupDirectOptions(verified);
  const directRouteNames = new Set(verified.map((d) => d.route));
  const transfers = localTransferOptions(from, to, directRouteNames);
  const bestTotal = directOptions[0]?.totalMin ?? transfers[0]?.totalMin ?? null;
  const keptTransfers = transfers
    .filter((t) => bestTotal === null || (t.totalMin ?? 999) <= bestTotal + (directOptions.length > 0 ? 35 : 60))
    .slice(0, directOptions.length > 0 ? 2 : 3);
  const options: JourneyOption[] = [...directOptions, ...keptTransfers];
  const straightM = haversineM(from.lat, from.lon, to.lat, to.lon);
  if (straightM <= 1000) {
    const walkM = Math.round(straightM * 1.25);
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
      legs: [walkLeg("egress", walkM)],
    });
  }
  return mergeMetroOptions(options, from, to);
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
}

/** Longest walk allowed between a bus stop and the metro station it
 *  feeds (or the reverse). Riders happily walk this far for the
 *  right station — e.g. Secunderabad bus stop to Secunderabad West
 *  station is ~700 m — and the walk time is counted in the total,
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
): AccessPlan | null {
  const routes = localDirectRoutes(from, to).filter((r) =>
    (stationEnd === "to" ? r.walkToM : r.walkFromM) <= STATION_WALK_TRANSFER_MAX_M,
  );
  if (routes.length === 0) return null;
  const regular = routes.some((r) => r.tripsPerDay >= 10)
    ? routes.filter((r) => r.tripsPerDay >= 5)
    : routes;
  const totalOf = (r: DirectRoute) =>
    (r.walkFromM > 200 ? walkMinFor(r.walkFromM) : 0) +
    waitMinFor(r.everyMin) +
    r.rideMin +
    (r.walkToM > 200 ? walkMinFor(r.walkToM) : 0);
  const primary = [...regular].sort((a, b) => totalOf(a) - totalOf(b))[0];
  if (!primary) return null;
  const group = regular.filter(
    (r) => r.board.toLowerCase() === primary.board.toLowerCase() &&
      r.alight.toLowerCase() === primary.alight.toLowerCase(),
  );
  const freqPerHour = group.reduce(
    (sum, r) => sum + (r.everyMin && r.everyMin > 0 ? 60 / r.everyMin : 0),
    0,
  );
  const combinedEvery = freqPerHour > 0 ? Math.max(2, Math.round(60 / freqPerHour)) : primary.everyMin;
  const wait = waitMinFor(combinedEvery);
  const legs: Leg[] = [];
  let walkTotal = 0;
  if (primary.walkFromM > 200) {
    legs.push(walkLeg("access", primary.walkFromM, primary.board));
    walkTotal += walkMinFor(primary.walkFromM);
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
    serviceFirstMin: primary.serviceFirstMin, serviceLastMin: primary.serviceLastMin,
    path: primary.path,
  });
  if (primary.walkToM > 200) {
    legs.push(walkLeg(walkEndTo ? "change" : "egress", primary.walkToM, walkEndTo));
    walkTotal += walkMinFor(primary.walkToM);
  }
  return {
    legs,
    totalMin: walkTotal + wait + primary.rideMin,
    walkMin: walkTotal,
    waitMin: wait,
    rideMin: primary.rideMin,
    vehicle: true,
    key: `bus:${primary.route}@${primary.board}>${primary.alight}`,
  };
}

function walkAccessPlan(distM: number, walkTo: string, role: string): AccessPlan {
  const walkM = Math.round(distM * 1.25);
  const walkMin = distM <= 120 ? 0 : walkMinFor(walkM);
  return {
    legs: walkMin > 0 ? [walkLeg(role, walkM, walkTo)] : [],
    totalMin: walkMin,
    walkMin,
    waitMin: 0,
    rideMin: 0,
    vehicle: false,
    key: `walk:${walkTo}`,
  };
}

/** How to reach a metro station from the origin: walk if close,
 *  otherwise the best bus to the station, whichever is honestly
 *  quicker (walking preferred on a near-tie — no waiting). */
function accessToStation(from: ResolvedPlace, station: MetroStation): AccessPlan | null {
  const distM = haversineM(from.lat, from.lon, station.lat, station.lon);
  const walk = distM <= 1400 ? walkAccessPlan(distM, `${station.name} station`, "access") : null;
  if (distM <= 500) return walk;
  const bus = busAccessPlan(
    from,
    { name: station.name, lat: station.lat, lon: station.lon, query: station.name },
    `${station.name} station`,
    "to",
  );
  if (!bus) return walk;
  if (!walk) return bus;
  return bus.totalMin + 4 < walk.totalMin ? bus : walk;
}

/** How to get from a metro station to the destination. */
function egressFromStation(station: MetroStation, to: ResolvedPlace): AccessPlan | null {
  const distM = haversineM(station.lat, station.lon, to.lat, to.lon);
  const walk = distM <= 1400
    ? walkAccessPlan(distM, to.name ?? "your destination", "egress")
    : null;
  if (distM <= 500) return walk;
  const bus = busAccessPlan(
    { name: station.name, lat: station.lat, lon: station.lon, query: station.name },
    to,
    null,
    "from",
  );
  if (!bus) return walk;
  if (!walk) return bus;
  return bus.totalMin + 4 < walk.totalMin ? bus : walk;
}

function metroOptions(from: ResolvedPlace, to: ResolvedPlace): JourneyOption[] {
  // Wide enough that the station a rider would actually use is in
  // the list even when several nearer stations sit on the wrong
  // line (from Vayupuri, Secunderabad West is only the 7th-nearest
  // station, behind six Blue/Green alternatives).
  const entryCandidates = metroStationsNear(from.lat, from.lon, 10000).slice(0, 10);
  const exitCandidates = metroStationsNear(to.lat, to.lon, 10000).slice(0, 10);
  if (entryCandidates.length === 0 || exitCandidates.length === 0) return [];
  const accessByStation = new Map<string, AccessPlan | null>();
  for (const { station } of entryCandidates) {
    accessByStation.set(station.name, accessToStation(from, station));
  }
  const egressByStation = new Map<string, AccessPlan | null>();
  for (const { station } of exitCandidates) {
    egressByStation.set(station.name, egressFromStation(station, to));
  }

  const candidates: { option: JourneyOption; score: number; shape: string }[] = [];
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
        if (i > 0) {
          // Interchange: walk between platforms, then wait for the
          // next train on the new line.
          legs.push({
            ...walkLeg("change", METRO_CHANGE_WALK_MIN * 72, `${metroLine(metroLeg.line).name} platform`),
            walkMin: METRO_CHANGE_WALK_MIN,
            walkM: null,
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
          serviceFirstMin: null, serviceLastMin: null,
          path: metroLeg.path,
        });
      });
      legs.push(...egress.legs);
      const vehicleLegs = legs.filter((l) => l.kind !== "walk");
      const changes = Math.max(0, vehicleLegs.length - 1);
      const interchangeMin = path.changes * (METRO_CHANGE_WALK_MIN + METRO_WAIT_MIN);
      const waitTotal = access.waitMin + METRO_WAIT_MIN + path.changes * METRO_WAIT_MIN + egress.waitMin;
      const walkTotal = access.walkMin + path.changes * METRO_CHANGE_WALK_MIN + egress.walkMin;
      const rideTotal = access.rideMin + path.rideMin + egress.rideMin;
      const total = access.totalMin + METRO_WAIT_MIN + path.rideMin + interchangeMin + egress.totalMin;
      const parts = vehicleLegs.map((l) =>
        l.kind === "metro" ? "Metro" : "Bus",
      ).filter((part, i, all) => i === 0 || part !== all[i - 1]);
      const firstBusLeg = legs.find((l) => l.kind === "bus");
      candidates.push({
        score: total + changePenaltyMin(legs) + walkTotal * 0.2,
        shape: `${entry.name}>${exit.name}|${path.legs.map((l) => l.line).join(",")}|${access.key}|${egress.key}`,
        option: {
          label: parts.join(" + "),
          totalMin: total,
          walkMin: walkTotal,
          waitMin: waitTotal,
          rideMin: rideTotal,
          changes,
          everyMin: vehicleLegs[0]?.everyMin ?? METRO_EVERY_MIN,
          nextBusAt: null,
          serviceFirstMin: firstBusLeg?.serviceFirstMin ?? null,
          serviceLastMin: firstBusLeg?.serviceLastMin ?? null,
          directRoutes: [],
          legs,
        },
      });
    }
  }
  candidates.sort((a, b) => a.score - b.score);
  const seenShapes = new Set<string>();
  const perExitStation = new Map<string, number>();
  return candidates
    .filter((c) => {
      // Same entry/exit stations with a different access bus is one
      // choice to a rider, not two list entries.
      const shape = c.shape.split("|").slice(0, 2).join("|");
      if (seenShapes.has(shape)) return false;
      // Cap near-duplicates through the same exit station (three
      // ways to reach Nagole and then a bus) so a simpler journey
      // through a different exit — metro all the way to LB Nagar —
      // is never crowded out of the candidate list.
      const exitStation = c.shape.split(">")[1]?.split("|")[0] ?? "";
      const throughExit = perExitStation.get(exitStation) ?? 0;
      if (throughExit >= 2) return false;
      seenShapes.add(shape);
      perExitStation.set(exitStation, throughExit + 1);
      return true;
    })
    .slice(0, 5)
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
): JourneyOption[] {
  const walkOption = busOptions.find((o) => o.legs.every((l) => l.kind === "walk"));
  const rest = busOptions.filter((o) => o !== walkOption);
  const metro = metroOptions(from, to);
  if (metro.length === 0) return busOptions;
  const pool = [...rest, ...metro].sort((a, b) => journeyScore(a) - journeyScore(b));
  const bestTotal = Math.min(...pool.map((o) => o.totalMin ?? 999));
  const kept: JourneyOption[] = [];
  let metroKept = 0;
  const bestMetro = metro[0];
  const bestDirectBus = rest.find(
    (o) => o.changes === 0 && o.legs.some((l) => l.kind === "bus"),
  );
  for (const option of pool) {
    if (kept.length >= 4) break;
    const isMetro = option.legs.some((l) => l.kind === "metro");
    if (isMetro && rest.length > 0 && metroKept >= 2) continue;
    const isBestOfKind = option === bestMetro || option === bestDirectBus;
    if (!isBestOfKind && (option.totalMin ?? 999) > bestTotal + 35) continue;
    if (isBestOfKind && kept.length > 0 && (option.totalMin ?? 999) > bestTotal + 45) continue;
    kept.push(option);
    if (isMetro) metroKept += 1;
  }
  return walkOption ? [walkOption, ...kept.slice(0, 3)] : kept;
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
    description: "Searches Hyderabad bus stops, landmarks and metro stations by name for the From/To autocomplete.",
    request: z.object({ q: z.string().trim().min(1).max(80) }),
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
      const mergeMetro = (
        busPlaces: { name: string; kind: string; lat: number | null; lon: number | null; tripsPerDay: number | null; metroLines: string[] }[],
      ) => {
        const metroNames = new Set(metroPlaces.map((m) => m.name.toLowerCase()));
        const bus = busPlaces.filter((b) => !metroNames.has(b.name.toLowerCase()));
        const strong = metroPlaces.filter((m) => m.strong).map(({ strong: _s, ...rest }) => rest);
        const weak = metroPlaces.filter((m) => !m.strong).map(({ strong: _s, ...rest }) => rest);
        return [...strong, ...bus, ...weak].slice(0, 8);
      };
      let data: Record<string, unknown>;
      try {
        data = await apiGet("stops", { q: args.q, limit: "12" }, 4_500);
      } catch (e) {
        // Offline autocomplete from the bundled timetable. Only when
        // that also has nothing is this an honest "couldn't search".
        const local = localSearch(args.q);
        if (local.length === 0 && metroPlaces.length === 0) throw e;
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
      "Plans journeys across Hyderabad between two places (names or 'lat,lon') across bus and metro: direct no-change buses and metro-first multimodal options ranked on honest total time, with which stop or station to wait at, frequency and estimated ride time.",
    request: z.object({
      from: z.string().trim().min(1).max(120),
      to: z.string().trim().min(1).max(120),
      time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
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
    }),
    async handler(_ctx, args) {
      const [fromRes, toRes] = await Promise.all([resolvePlace(args.from), resolvePlace(args.to)]);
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

      // Either end resolved offline means the live service is down (or
      // does not know the stop): plan from the bundled timetable rather
      // than waiting on more doomed live calls.
      if (fromRes.offline || toRes.offline) {
        const options = localPlan(from, to);
        return {
          error: options.length === 0
            ? "No journey found between those places in the timetable."
            : null,
          errorKind: null,
          fromName: from.name, fromLat: from.lat, fromLon: from.lon,
          toName: to.name, toLat: to.lat, toLon: to.lon,
          options, source: "offline-timetable",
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
      const directOptions = groupDirectOptions(verified);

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
            const wm = num(leg.walk_min) ?? 0;
            walkTotal += wm;
            if (wm > 0) {
              legs.push({
                kind: "walk", bus: null, metroLine: null, walkTo: null, towards: null, board: null, boardHint: null,
                boardLat: null, boardLon: null,
                alight: null, alightLat: null, alightLon: null, stops: null, everyMin: null,
                rideMin: null, alsoWorks: [], walkMin: wm, walkM: num(leg.walk_m),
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
        transferOptions.push({
          score: total + changes * VEHICLE_CHANGE_PENALTY_MIN + walkTotal * 0.3,
          option: {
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
          },
        });
      }
      transferOptions.sort((a, b) => a.score - b.score);
      const sensible = transferOptions.filter((t) => t.option.changes <= 2);
      const pool = sensible.length > 0 ? sensible : transferOptions;
      // Don't pad the list with journeys far worse than the best option:
      // a bad alternative undermines trust in the good one.
      const bestTotal = directOptions[0]?.totalMin ?? pool[0]?.option.totalMin ?? null;
      const transfers = pool
        .filter((t) => bestTotal === null || (t.option.totalMin ?? 999) <= bestTotal + (directOptions.length > 0 ? 35 : 60))
        .slice(0, directOptions.length > 0 ? 2 : 3)
        .map((t) => t.option);

      let options: JourneyOption[] = [...directOptions, ...transfers];

      // Short hop? Walking may honestly be the simplest answer.
      const straightM = haversineM(from.lat, from.lon, to.lat, to.lon);
      if (straightM <= 1000) {
        const walkM = Math.round(straightM * 1.25);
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
          legs: [walkLeg("egress", walkM)],
        });
      }

      // Metro (bundled, offline) joins the same honest ranking:
      // it leads only when it genuinely beats the bus on total time.
      options = mergeMetroOptions(options, from, to);

      // Cross-check against the bundled timetable: if the live answer
      // has no bus journey at all, or no direct bus where the timetable
      // has one (partial live failure — departures/route calls dropped
      // while place lookup worked), the offline plan is the honest one.
      const hasBus = options.some((o) => o.legs.some((l) => l.kind === "bus"));
      const hasDirect = options.some(
        (o) => o.changes === 0 && o.legs.some((l) => l.kind === "bus"),
      );
      if (!hasBus || !hasDirect) {
        const offline = localPlan(from, to);
        const offlineHasBus = offline.some((o) => o.legs.some((l) => l.kind === "bus"));
        const offlineHasDirect = offline.some(
          (o) => o.changes === 0 && o.legs.some((l) => l.kind === "bus"),
        );
        if (offlineHasBus && (!hasBus || offlineHasDirect)) {
          return {
            error: null,
            errorKind: null,
            fromName: from.name,
            fromLat: from.lat,
            fromLon: from.lon,
            toName: to.name,
            toLat: to.lat,
            toLon: to.lon,
            options: offline,
            source: "offline-timetable",
          };
        }
      }

      return {
        error: options.length === 0
          ? (str(planData.error) ?? "No journey found between those places in the timetable.")
          : null,
        errorKind: null,
        fromName: from.name,
        fromLat: from.lat,
        fromLon: from.lon,
        toName: to.name,
        toLat: to.lat,
        toLon: to.lon,
        options: options.slice(0, 4),
        source: str(planData.source),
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
          const walkM = Math.round(distM * 1.25);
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
          const walkM = Math.round(s.distM * 1.25);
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
          // Centre-point stops keep the feed's own walk figures; ring
          // stops get the same straight-line x1.25 estimate used
          // elsewhere for walking distance.
          const feedWalkM = pointIndex === 0 ? num(s.walk_m) : null;
          const walkM = feedWalkM ?? Math.round(distM * 1.25);
          stops.push({
            name,
            lat,
            lon,
            walkM,
            walkMin: (pointIndex === 0 ? num(s.walk_min) : null) ?? walkMinFor(walkM),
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
            interchangeLines: METRO_LINES
              .filter((other) => other.id !== line.id && other.stations.some((o) => o.name === s.name))
              .map((other) => other.id),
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
