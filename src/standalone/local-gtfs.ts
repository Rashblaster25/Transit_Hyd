// Offline timetable engine over the bundled GTFS copy (gtfs-data.ts).
//
// The live bus-data service is an enhancement (landmarks, fuzzy search,
// next-bus clock times); everything core — resolving a place, stops near
// a point, a route's stop list, how often buses run, and the pattern
// graph the journey planner searches — is answered here from the same
// official TGSRTC timetable, so an upstream outage degrades the app
// instead of breaking it. Parsed lazily on first use, then indexed.

import { GTFS_PATTERNS, GTFS_STOPS } from "./gtfs-data";

export interface LocalStop {
  name: string;
  lat: number;
  lon: number;
  /** Trips a day serving this exact stop (all patterns through it). */
  tripsPerDay: number;
}

export interface LocalPattern {
  route: string;
  towards: string;
  tripsPerDay: number;
  /** Earliest trip start at the pattern origin, minutes since midnight. */
  firstMin: number;
  /** Latest trip start at the pattern origin; may exceed 1440 for
   *  after-midnight services. Null when the pattern could not be
   *  matched back to the feed (see gtfs-data.ts header). */
  lastMin: number | null;
  everyMin: number | null;
  stopIdx: number[];
}

interface LocalData {
  stops: LocalStop[];
  patterns: LocalPattern[];
  /** stop index -> pattern positions serving it */
  byStop: Map<number, { pattern: LocalPattern; pos: number }[]>;
  byRoute: Map<string, LocalPattern[]>;
  /** lower-cased stop name -> stop indices with that name */
  byName: Map<string, number[]>;
  /** lower-cased stop name -> trips a day across all stops of that name */
  nameTrips: Map<string, number>;
}

let cached: LocalData | null = null;

function parseBase36Seq(seq: string): number[] {
  const out: number[] = [];
  for (let i = 0; i + 3 <= seq.length; i += 3) {
    out.push(parseInt(seq.slice(i, i + 3), 36));
  }
  return out;
}

export function localData(): LocalData {
  if (cached) return cached;
  const stops: LocalStop[] = GTFS_STOPS.split("\n").map((line) => {
    const [name = "", lat = "0", lon = "0"] = line.split("\t");
    return { name, lat: Number(lat), lon: Number(lon), tripsPerDay: 0 };
  });
  const patterns: LocalPattern[] = [];
  const byStop = new Map<number, { pattern: LocalPattern; pos: number }[]>();
  const byRoute = new Map<string, LocalPattern[]>();
  for (const line of GTFS_PATTERNS.split("\n")) {
    const [route = "", trips = "0", first = "0", every = "", lastDep = "", seq = ""] =
      line.split("\t");
    const stopIdx = parseBase36Seq(seq);
    if (!route || stopIdx.length < 2) continue;
    const last = stops[stopIdx[stopIdx.length - 1] ?? -1];
    const pattern: LocalPattern = {
      route,
      towards: last?.name ?? "",
      tripsPerDay: Number(trips) || 0,
      firstMin: Number(first) || 0,
      lastMin: lastDep ? Number(lastDep) : null,
      everyMin: every ? Number(every) : null,
      stopIdx,
    };
    patterns.push(pattern);
    const routeList = byRoute.get(route.toUpperCase()) ?? [];
    routeList.push(pattern);
    byRoute.set(route.toUpperCase(), routeList);
    const seenInPattern = new Set<number>();
    stopIdx.forEach((idx, pos) => {
      const list = byStop.get(idx) ?? [];
      list.push({ pattern, pos });
      byStop.set(idx, list);
      if (!seenInPattern.has(idx)) {
        seenInPattern.add(idx);
        const stop = stops[idx];
        if (stop) stop.tripsPerDay += pattern.tripsPerDay;
      }
    });
  }
  const byName = new Map<string, number[]>();
  stops.forEach((stop, idx) => {
    const key = stop.name.toLowerCase();
    const list = byName.get(key) ?? [];
    list.push(idx);
    byName.set(key, list);
  });
  // Trips a day per stop name, counting each pattern once per name even
  // when it passes several same-named twin stops.
  const nameTrips = new Map<string, number>();
  for (const pattern of patterns) {
    const names = new Set<string>();
    for (const idx of pattern.stopIdx) {
      const stop = stops[idx];
      if (stop) names.add(stop.name.toLowerCase());
    }
    for (const name of names) {
      nameTrips.set(name, (nameTrips.get(name) ?? 0) + pattern.tripsPerDay);
    }
  }
  cached = { stops, patterns, byStop, byRoute, byName, nameTrips };
  return cached;
}

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6_371_000;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const x = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

/** Representative stop of a name: the twin with the most buses. */
function representativeIdx(indices: number[]): number {
  const { stops } = localData();
  let best = indices[0] ?? -1;
  for (const idx of indices) {
    if ((stops[idx]?.tripsPerDay ?? 0) > (stops[best]?.tripsPerDay ?? 0)) best = idx;
  }
  return best;
}

export function localStopCoords(name: string): { lat: number; lon: number } | null {
  const data = localData();
  const indices = data.byName.get(name.trim().toLowerCase());
  if (!indices || indices.length === 0) return null;
  const stop = data.stops[representativeIdx(indices)];
  return stop ? { lat: stop.lat, lon: stop.lon } : null;
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur.push(Math.min(
        (prev[j] ?? 0) + 1,
        (cur[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      ));
    }
    prev = cur;
  }
  return prev[b.length] ?? 3;
}

export interface LocalPlace {
  name: string;
  lat: number;
  lon: number;
  tripsPerDay: number;
}

/** Ranked stop-name search over the offline timetable. Tiers: exact,
 *  prefix, word-prefix, substring, all query words present, then a
 *  small edit distance for typos ("Secundrabad"). */
export function localSearch(query: string, limit = 8): LocalPlace[] {
  const data = localData();
  const q = normalize(query);
  if (!q) return [];
  const qWords = q.split(" ");
  const scored: { place: LocalPlace; tier: number }[] = [];
  for (const [key, indices] of data.byName) {
    const name = normalize(key);
    let tier: number | null = null;
    if (name === q) tier = 0;
    else if (name.startsWith(q)) tier = 1;
    else if (name.split(" ").some((w) => w.startsWith(q))) tier = 2;
    else if (name.includes(q)) tier = 3;
    else if (qWords.length > 1 && qWords.every((w) => name.includes(w))) tier = 4;
    else if (q.length >= 6 && editDistance(name, q) <= 2) tier = 5;
    if (tier === null) continue;
    const stop = data.stops[representativeIdx(indices)];
    if (!stop) continue;
    scored.push({
      tier,
      place: {
        name: stop.name,
        lat: stop.lat,
        lon: stop.lon,
        tripsPerDay: data.nameTrips.get(key) ?? stop.tripsPerDay,
      },
    });
  }
  scored.sort((a, b) => a.tier - b.tier || b.place.tripsPerDay - a.place.tripsPerDay);
  return scored.slice(0, limit).map((s) => s.place);
}

/** Resolve a typed place to a stop, or null when nothing in the
 *  timetable plausibly matches. A typo-tier (edit distance) match is
 *  only accepted when it is the single best candidate. */
export function localResolve(query: string): LocalPlace | null {
  const results = localSearch(query, 4);
  const best = results[0];
  if (!best) return null;
  return best;
}

export interface LocalNearbyStop {
  name: string;
  lat: number;
  lon: number;
  distM: number;
  routes: string[];
  routesCount: number;
}

/** Stops within a radius, grouped by name (twin stops across the road
 *  are one place to a rider), nearest first. */
export function localNearby(lat: number, lon: number, radiusM: number): LocalNearbyStop[] {
  const data = localData();
  const groups = new Map<string, {
    name: string; lat: number; lon: number; distM: number;
    routeTrips: Map<string, number>;
  }>();
  data.stops.forEach((stop, idx) => {
    const distM = haversineM(lat, lon, stop.lat, stop.lon);
    if (distM > radiusM) return;
    const key = stop.name.toLowerCase();
    let group = groups.get(key);
    if (!group) {
      group = { name: stop.name, lat: stop.lat, lon: stop.lon, distM, routeTrips: new Map() };
      groups.set(key, group);
    }
    if (distM < group.distM) {
      group.lat = stop.lat;
      group.lon = stop.lon;
      group.distM = distM;
    }
    for (const { pattern } of data.byStop.get(idx) ?? []) {
      const prev = group.routeTrips.get(pattern.route) ?? 0;
      if (pattern.tripsPerDay > prev) group.routeTrips.set(pattern.route, pattern.tripsPerDay);
    }
  });
  return [...groups.values()]
    .sort((a, b) => a.distM - b.distM)
    .slice(0, 40)
    .map((g) => ({
      name: g.name,
      lat: g.lat,
      lon: g.lon,
      distM: Math.round(g.distM),
      routes: [...g.routeTrips.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([route]) => route),
      routesCount: g.routeTrips.size,
    }));
}

function formatMin(min: number): string {
  const m = ((min % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

export interface LocalDirection {
  towards: string;
  tripsPerDay: number;
  first: string;
  last: string | null;
  firstMin: number;
  lastMin: number | null;
  stops: { name: string; lat: number; lon: number }[];
}

/** Every pattern of a route number, busiest first; [] when unknown. */
export function localRoute(route: string): LocalDirection[] {
  const data = localData();
  const patterns = data.byRoute.get(route.trim().toUpperCase()) ?? [];
  return [...patterns]
    .sort((a, b) => b.tripsPerDay - a.tripsPerDay)
    .slice(0, 16)
    .map((p) => ({
      towards: p.towards,
      tripsPerDay: p.tripsPerDay,
      first: formatMin(p.firstMin),
      last: p.lastMin !== null ? formatMin(p.lastMin) : null,
      firstMin: p.firstMin,
      lastMin: p.lastMin,
      stops: p.stopIdx.flatMap((idx) => {
        const s = data.stops[idx];
        return s ? [{ name: s.name, lat: s.lat, lon: s.lon }] : [];
      }),
    }));
}

export interface LocalDeparture {
  route: string;
  towards: string;
  everyMin: number | null;
  tripsPerDay: number;
}

/** How often each bus runs from a stop, from pattern headways.
 *  No next-bus clock time offline: the feed's stop-to-stop times are
 *  inflated, so a computed "next at HH:MM" would be invented precision;
 *  frequency is the honest figure. */
export function localDepartures(stopName: string): {
  stopName: string; lat: number; lon: number; routes: LocalDeparture[];
} | null {
  const data = localData();
  const resolved = localResolve(stopName);
  if (!resolved) return null;
  const indices = data.byName.get(resolved.name.toLowerCase()) ?? [];
  const groups = new Map<string, {
    route: string; towards: string; trips: number; perHour: number;
    seen: Set<LocalPattern>;
  }>();
  for (const idx of indices) {
    for (const { pattern } of data.byStop.get(idx) ?? []) {
      const key = `${pattern.route}|${pattern.towards.toLowerCase()}`;
      let g = groups.get(key);
      if (!g) {
        g = { route: pattern.route, towards: pattern.towards, trips: 0, perHour: 0, seen: new Set() };
        groups.set(key, g);
      }
      // Twin stops share a name and a pattern can pass both; count each
      // pattern once so trips/headway are not doubled.
      if (g.seen.has(pattern)) continue;
      g.seen.add(pattern);
      g.trips += pattern.tripsPerDay;
      if (pattern.everyMin && pattern.everyMin > 0) g.perHour += 60 / pattern.everyMin;
    }
  }
  const routes = [...groups.values()]
    .map((g) => ({
      route: g.route,
      towards: g.towards,
      tripsPerDay: g.trips,
      everyMin: g.perHour > 0 ? Math.max(2, Math.round(60 / g.perHour)) : null,
    }))
    .sort((a, b) => (a.everyMin ?? 999) - (b.everyMin ?? 999) || b.tripsPerDay - a.tripsPerDay)
    .slice(0, 40);
  return { stopName: resolved.name, lat: resolved.lat, lon: resolved.lon, routes };
}

/** Stop indices within a radius of a point, with distances. */
export function localStopsNear(
  lat: number, lon: number, radiusM: number,
): { idx: number; distM: number }[] {
  const data = localData();
  const out: { idx: number; distM: number }[] = [];
  data.stops.forEach((stop, idx) => {
    const distM = haversineM(lat, lon, stop.lat, stop.lon);
    if (distM <= radiusM) out.push({ idx, distM });
  });
  return out.sort((a, b) => a.distM - b.distM);
}

/* ---------------- Service window (first / last bus) ----------------
   Shown only near the edges of the service day ("service starts in
   25 mins", "service ends in 40 mins", "service has ended"), never as
   a full timetable. First/last are the pattern's origin departures
   shifted to the boarding stop by the same distance-based pace the
   planner uses for ride times (~15 km/h + dwell) — the feed's own
   stop-to-stop times are inflated and would put a mid-route last bus
   hours late. The client labels these "~" accordingly. */

export interface ServiceWindow {
  /** First bus at the boarding stop, minutes since midnight. */
  firstMin: number;
  /** Last bus at the boarding stop; may exceed 1440. Null if unknown. */
  lastMin: number | null;
}

export function patternServiceWindow(pattern: LocalPattern, boardPos: number): ServiceWindow {
  const { stops } = localData();
  let distM = 0;
  for (let i = 1; i <= boardPos && i < pattern.stopIdx.length; i++) {
    const a = stops[pattern.stopIdx[i - 1] ?? -1];
    const b = stops[pattern.stopIdx[i] ?? -1];
    if (a && b) distM += haversineM(a.lat, a.lon, b.lat, b.lon);
  }
  const offsetMin = boardPos <= 0
    ? 0
    : Math.round((distM / 1000) * 4.0 + boardPos * 0.3);
  return {
    firstMin: pattern.firstMin + offsetMin,
    lastMin: pattern.lastMin !== null ? pattern.lastMin + offsetMin : null,
  };
}

/** Service window for a route+direction at a named boarding stop, for
 *  legs that came from the live planner (which does not identify the
 *  exact pattern). Picks the busiest pattern of the route that serves
 *  the boarding stop, preferring one whose destination matches. */
export function localServiceWindow(
  route: string,
  towards: string | null,
  boardName: string | null,
): ServiceWindow | null {
  const data = localData();
  const patterns = data.byRoute.get(route.trim().toUpperCase()) ?? [];
  if (patterns.length === 0) return null;
  const boardKey = boardName?.trim().toLowerCase() ?? null;
  const towardsKey = towards?.trim().toLowerCase() ?? null;
  let best: { pattern: LocalPattern; pos: number; score: number } | null = null;
  for (const pattern of patterns) {
    let pos = 0;
    if (boardKey) {
      pos = pattern.stopIdx.findIndex(
        (idx) => data.stops[idx]?.name.toLowerCase() === boardKey,
      );
      // Not served, or only as the terminus where the bus ends —
      // nobody boards there (117 towards Kushaiguda must not supply
      // the window for boarding at Kushaiguda towards Uppal).
      if (pos < 0 || pos >= pattern.stopIdx.length - 1) continue;
    }
    // Destination match breaks ties between the two busy directions
    // through a stop, but must not let a rare variant (117 towards
    // Uppal Depot, 3 trips, first 21:21) beat the main pattern through
    // the same boarding stop (117 towards Uppal, 135 trips).
    const score = pattern.tripsPerDay
      + (towardsKey && pattern.towards.toLowerCase() === towardsKey ? 50 : 0);
    if (!best || score > best.score) best = { pattern, pos, score };
  }
  if (!best) return null;
  // Union across patterns of this route serving the boarding stop
  // in the same direction: the rider can board any of them, so a
  // later-running variant must not be hidden by the busiest
  // pattern's narrower window (and vice versa for the first bus).
  // Without a direction, opposite-direction patterns also serve
  // the stop, so only the best pattern's window is honest.
  if (!towardsKey) return patternServiceWindow(best.pattern, best.pos);
  let firstMin: number | null = null;
  let lastMin: number | null = null;
  for (const pattern of patterns) {
    if (pattern.towards.toLowerCase() !== towardsKey) continue;
    let pos = 0;
    if (boardKey) {
      pos = pattern.stopIdx.findIndex(
        (idx) => data.stops[idx]?.name.toLowerCase() === boardKey,
      );
      if (pos < 0 || pos >= pattern.stopIdx.length - 1) continue;
    }
    const w = patternServiceWindow(pattern, pos);
    if (firstMin === null || w.firstMin < firstMin) firstMin = w.firstMin;
    if (w.lastMin !== null && (lastMin === null || w.lastMin > lastMin)) {
      lastMin = w.lastMin;
    }
  }
  if (firstMin === null) return patternServiceWindow(best.pattern, best.pos);
  return { firstMin, lastMin };
}
