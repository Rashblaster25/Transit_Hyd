// Hyderabad Metro network, bundled for offline planning (no live API).
//
// Station order and coordinates: OpenStreetMap route relations
// Red 8297636, Blue 8297688, Green 10692235 (stop positions, fetched
// 28 Dec 2026 via the OSM API; ODbL). Cross-checked 29 Dec 2026
// against the published line lists: Red Miyapur-LB Nagar 27
// stations, Blue Nagole-Raidurg 23, Green JBS Parade Ground-
// MG Bus Station 9 — 57 unique stations (Ameerpet and MG Bus
// Station are shared; JBS Parade Ground and Parade Ground are two
// distinct linked stations). Interchanges: Ameerpet (Red/Blue) and
// MG Bus Station (Red/Green) are same-station changes; Green/Blue
// changes walk between JBS Parade Ground (Green terminus) and
// Parade Ground (Blue) — Green trains do not stop at Parade Ground.
// A few display names use the common spelling (Punjagutta,
// Dilsukhnagar, LB Nagar, MG Bus Station); OSM variants are kept as
// search aliases.

export type MetroLineId = "red" | "blue" | "green";

export interface MetroLineStation {
  name: string;
  lat: number;
  lon: number;
  aliases?: string[];
}

export interface MetroLine {
  id: MetroLineId;
  name: string;
  color: string;
  stations: MetroLineStation[];
}

export const METRO_LINES: MetroLine[] = [
  { id: "red", name: "Red line", color: "#e2231a", stations: [
    { name: "Miyapur", lat: 17.4965552, lon: 78.3730251 },
    { name: "JNTU College", lat: 17.4986724, lon: 78.3888678 },
    { name: "KPHB Colony", lat: 17.4938191, lon: 78.4017765 },
    { name: "Kukatpally", lat: 17.4849303, lon: 78.4117785 },
    { name: "Balanagar", lat: 17.4767602, lon: 78.4221009, aliases: ["Dr. B. R. Ambedkar Balanagar", "Ambedkar Balanagar"] },
    { name: "Moosapet", lat: 17.4718855, lon: 78.4261182 },
    { name: "Bharat Nagar", lat: 17.4640410, lon: 78.4300928 },
    { name: "Erragadda", lat: 17.4570724, lon: 78.4335941 },
    { name: "ESI Hospital", lat: 17.4470156, lon: 78.4385670 },
    { name: "SR Nagar", lat: 17.4417135, lon: 78.4416255, aliases: ["S.R. Nagar", "S R Nagar"] },
    { name: "Ameerpet", lat: 17.4355002, lon: 78.4447343 },
    { name: "Punjagutta", lat: 17.4284456, lon: 78.4513095, aliases: ["Panjagutta"] },
    { name: "Irrum Manzil", lat: 17.4202292, lon: 78.4563489 },
    { name: "Khairatabad", lat: 17.4111614, lon: 78.4609532 },
    { name: "Lakdi-ka-pul", lat: 17.4036398, lon: 78.4653197, aliases: ["Lakdikapul"] },
    { name: "Assembly", lat: 17.3979907, lon: 78.4708797 },
    { name: "Nampally", lat: 17.3922220, lon: 78.4701612 },
    { name: "Gandhi Bhavan", lat: 17.3858253, lon: 78.4733347 },
    { name: "Osmania Medical College", lat: 17.3821199, lon: 78.4816145 },
    { name: "MG Bus Station", lat: 17.3798092, lon: 78.4862120, aliases: ["MGBS", "Mahatma Gandhi Bus Station", "MG Bus Stn"] },
    { name: "Malakpet", lat: 17.3772052, lon: 78.4939044 },
    { name: "New Market", lat: 17.3734454, lon: 78.5031791 },
    { name: "Musarambagh", lat: 17.3710873, lon: 78.5119545, aliases: ["Mussarambagh"] },
    { name: "Dilsukhnagar", lat: 17.3685631, lon: 78.5257183, aliases: ["Dilsukh Nagar"] },
    { name: "Chaitanyapuri", lat: 17.3683100, lon: 78.5361908 },
    { name: "Victoria Memorial", lat: 17.3618565, lon: 78.5439622 },
    { name: "LB Nagar", lat: 17.3498460, lon: 78.5479412, aliases: ["L.B. Nagar", "L B Nagar"] },
  ] },
  { id: "blue", name: "Blue line", color: "#2563eb", stations: [
    { name: "Nagole", lat: 17.3910013, lon: 78.5588151 },
    { name: "Uppal", lat: 17.4000621, lon: 78.5602104 },
    { name: "Stadium", lat: 17.4073799, lon: 78.5542281 },
    { name: "NGRI", lat: 17.4148047, lon: 78.5463149 },
    { name: "Habsiguda", lat: 17.4201642, lon: 78.5405282 },
    { name: "Tarnaka", lat: 17.4282733, lon: 78.5284257 },
    { name: "Mettuguda", lat: 17.4355036, lon: 78.5195573 },
    { name: "Secunderabad East", lat: 17.4357106, lon: 78.5054333, aliases: ["Secunderabad East Metro Station"] },
    { name: "Parade Ground", lat: 17.4431713, lon: 78.4974685, aliases: ["Parade Grounds"] },
    { name: "Paradise", lat: 17.4434398, lon: 78.4862445 },
    { name: "Rasoolpura", lat: 17.4435921, lon: 78.4764056 },
    { name: "Prakash Nagar", lat: 17.4448686, lon: 78.4658736 },
    { name: "Begumpet", lat: 17.4375612, lon: 78.4569588 },
    { name: "Ameerpet", lat: 17.4353341, lon: 78.4446031 },
    { name: "Madhura Nagar", lat: 17.4369510, lon: 78.4391108, aliases: ["Taruni Madhura Nagar"] },
    { name: "Yusufguda", lat: 17.4351080, lon: 78.4273374 },
    { name: "Road No 5 Jubilee Hills", lat: 17.4300272, lon: 78.4231997, aliases: ["Road No. 5 Jubilee Hills"] },
    { name: "Jubilee Hills Check Post", lat: 17.4282098, lon: 78.4136829, aliases: ["Jubilee Hills Checkpost", "Jubilee Hills Check Post"] },
    { name: "Peddamma Gudi", lat: 17.4306371, lon: 78.4083638, aliases: ["Pedamma Temple", "Peddamma Temple"] },
    { name: "Madhapur", lat: 17.4372512, lon: 78.4004097 },
    { name: "Durgam Cheruvu", lat: 17.4429030, lon: 78.3875570 },
    { name: "HITEC City", lat: 17.4489916, lon: 78.3831192, aliases: ["Hitech City", "Hi Tech City", "Hitec City"] },
    { name: "Raidurg", lat: 17.4421814, lon: 78.3772038 },
  ] },
  { id: "green", name: "Green line", color: "#159947", stations: [
    { name: "JBS Parade Ground", lat: 17.4488147, lon: 78.4965237, aliases: ["JBS", "Jubilee Bus Station"] },
    { name: "Secunderabad West", lat: 17.4337798, lon: 78.4995347, aliases: ["Secunderabad West Metro Station"] },
    { name: "Gandhi Hospital", lat: 17.4255191, lon: 78.5019187 },
    { name: "Musheerabad", lat: 17.4178644, lon: 78.4995327 },
    { name: "RTC Cross Roads", lat: 17.4070193, lon: 78.4968324, aliases: ["RTC X Roads", "R.T.C. X Roads"] },
    { name: "Chikkadpally", lat: 17.4003567, lon: 78.4949221 },
    { name: "Narayanguda", lat: 17.3943607, lon: 78.4899760, aliases: ["Narayanaguda"] },
    { name: "Sultan Bazaar", lat: 17.3844258, lon: 78.4840519, aliases: ["Sultan Bazar"] },
    { name: "MG Bus Station", lat: 17.3796106, lon: 78.4858581, aliases: ["MGBS", "Mahatma Gandhi Bus Station", "MG Bus Stn"] },
  ] },
];

export interface MetroStation {
  name: string;
  lat: number;
  lon: number;
  lines: MetroLineId[];
}

export function metroLine(id: MetroLineId): MetroLine {
  return METRO_LINES.find((l) => l.id === id) ?? METRO_LINES[0]!;
}

/** Unique stations: interchange stations appear once, with every line
 *  that serves them and coordinates averaged across their platforms. */
export const METRO_STATIONS: MetroStation[] = (() => {
  const byName = new Map<string, { name: string; latSum: number; lonSum: number; n: number; lines: MetroLineId[] }>();
  for (const line of METRO_LINES) {
    for (const s of line.stations) {
      const prev = byName.get(s.name);
      if (prev) {
        prev.latSum += s.lat;
        prev.lonSum += s.lon;
        prev.n += 1;
        if (!prev.lines.includes(line.id)) prev.lines.push(line.id);
      } else {
        byName.set(s.name, { name: s.name, latSum: s.lat, lonSum: s.lon, n: 1, lines: [line.id] });
      }
    }
  }
  return [...byName.values()].map((s) => ({
    name: s.name,
    lat: s.latSum / s.n,
    lon: s.lonSum / s.n,
    lines: s.lines,
  }));
})();

export function normalizeMetroName(q: string): string {
  return q
    .toLowerCase()
    .replace(/\bmetro station\b/g, " ")
    .replace(/\bstation\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

const stationByNorm = new Map<string, MetroStation>();
for (const station of METRO_STATIONS) {
  stationByNorm.set(normalizeMetroName(station.name), station);
}
for (const line of METRO_LINES) {
  for (const s of line.stations) {
    const station = METRO_STATIONS.find((m) => m.name === s.name);
    if (!station) continue;
    for (const alias of s.aliases ?? []) {
      stationByNorm.set(normalizeMetroName(alias), station);
    }
  }
}

/** Exact station match (name or alias), or null. */
export function findMetroStation(query: string): MetroStation | null {
  return stationByNorm.get(normalizeMetroName(query)) ?? null;
}

/** Stations matching a search fragment, best first. */
export function searchMetroStations(query: string): MetroStation[] {
  const q = normalizeMetroName(query);
  if (q.length < 2) return [];
  const scored: { station: MetroStation; score: number }[] = [];
  for (const station of METRO_STATIONS) {
    const names = [station.name];
    for (const line of METRO_LINES) {
      const entry = line.stations.find((s) => s.name === station.name);
      if (entry?.aliases) names.push(...entry.aliases);
    }
    let best = -1;
    for (const name of names) {
      const n = normalizeMetroName(name);
      const score = n === q ? 100 : n.startsWith(q) ? 80 : n.includes(q) ? 50 : -1;
      if (score > best) best = score;
    }
    if (best >= 0) scored.push({ station, score: best + station.lines.length });
  }
  return scored.sort((a, b) => b.score - a.score).map((s) => s.station);
}

export function metroHaversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6_371_000;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const x = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

export function metroStationsNear(
  lat: number,
  lon: number,
  radiusM: number,
): { station: MetroStation; distM: number }[] {
  return METRO_STATIONS
    .map((station) => ({ station, distM: metroHaversineM(lat, lon, station.lat, station.lon) }))
    .filter((s) => s.distM <= radiusM)
    .sort((a, b) => a.distM - b.distM);
}

/** Typical metro pace: ~32 km/h commercial speed plus dwell. A full
 *  Red line ride (29 km, 26 stops) comes out ~64 min, matching the
 *  real Miyapur-LB Nagar run. */
export function metroRideMin(distM: number, stops: number): number {
  return Math.max(2, Math.round((distM / 1000) * (60 / 32) + stops * 0.35));
}

/** Assumed headway for wait estimates; no live metro feed is used. */
export const METRO_EVERY_MIN = 7;
export const METRO_WAIT_MIN = 4;
/** Walking between platforms at an interchange. */
export const METRO_CHANGE_WALK_MIN = 4;

/** Linked interchange stations: changing lines here means walking
 *  between two distinct stations (Green terminus JBS Parade Ground
 *  <-> Blue Parade Ground), not a same-station platform change. */
export const METRO_LINKED_INTERCHANGES: { a: string; b: string }[] = [
  { a: "JBS Parade Ground", b: "Parade Ground" },
];

/** Precomputed walking distance for linked interchanges. The
    straight line JBS Parade Ground <-> Parade Ground is 635 m;
    on foot it is ~794 m (1.25x road factor, the same honesty
    factor every displayed walk distance carries). Shown "~". */
export const METRO_LINKED_WALK_M: Record<string, number> = {
  "JBS Parade Ground|Parade Ground": 794,
  "Parade Ground|JBS Parade Ground": 794,
};

export function metroLinkedWalkM(fromName: string, toName: string): number | null {
  return METRO_LINKED_WALK_M[`${fromName}|${toName}`] ?? null;
}

/** Walk minutes for a road-factored distance (~4.3 km/h). */
export function metroWalkMinFor(walkM: number): number {
  return Math.max(METRO_CHANGE_WALK_MIN, Math.round(walkM / 72));
}

export function metroLinkedStation(name: string): string | null {
  for (const pair of METRO_LINKED_INTERCHANGES) {
    if (pair.a === name) return pair.b;
    if (pair.b === name) return pair.a;
  }
  return null;
}

/** Lines a rider can change to at this station, including via its
 *  linked station (JBS Parade Ground -> Blue, Parade Ground ->
 *  Green, MG Bus Station -> the other of Red/Green, Ameerpet ->
 *  the other of Red/Blue). */
export function metroInterchangeLines(name: string, ownLine: MetroLineId): MetroLineId[] {
  const names = [name, metroLinkedStation(name)].filter(
    (n): n is string => n !== null,
  );
  const lines = new Set<MetroLineId>();
  for (const line of METRO_LINES) {
    if (line.id === ownLine) continue;
    if (line.stations.some((s) => names.includes(s.name))) lines.add(line.id);
  }
  return [...lines];
}

export interface MetroLegPath {
  line: MetroLineId;
  board: string;
  alight: string;
  towards: string;
  stops: number;
  rideMin: number;
  path: { name: string; lat: number; lon: number }[];
}

export interface MetroTransfer {
  /** Station the rider gets down at. */
  from: string;
  /** Station the rider boards the next line at (same as `from` for
   *  a same-station interchange; the linked station otherwise). */
  to: string;
  walkMin: number;
  /** Null for a same-station platform change (no honest distance). */
  walkM: number | null;
}

export interface MetroPath {
  legs: MetroLegPath[];
  /** One entry between consecutive legs, in order. */
  transfers: MetroTransfer[];
  rideMin: number;
  stops: number;
  changes: number;
}

interface PathState {
  station: string;
  line: MetroLineId;
  cost: number;
  prev: string | null;
}

/** Shortest metro ride between two stations over the three lines,
 *  with an interchange penalty so a needless change never wins.
 *  Returns legs split at interchanges, each with its terminus. */
export function metroPath(fromName: string, toName: string): MetroPath | null {
  if (fromName === toName) return null;
  const stationPos = new Map<string, { line: MetroLine; index: number }[]>();
  for (const line of METRO_LINES) {
    line.stations.forEach((s, index) => {
      const list = stationPos.get(s.name) ?? [];
      list.push({ line, index });
      stationPos.set(s.name, list);
    });
  }
  if (!stationPos.has(fromName) || !stationPos.has(toName)) return null;

  const key = (station: string, line: MetroLineId) => `${station}|${line}`;
  const dist = new Map<string, PathState>();
  const queue: PathState[] = [];
  for (const { line } of stationPos.get(fromName) ?? []) {
    const state: PathState = { station: fromName, line: line.id, cost: 0, prev: null };
    dist.set(key(fromName, line.id), state);
    queue.push(state);
  }
  const edgeMin = (line: MetroLine, i: number, j: number) => {
    const a = line.stations[i]!;
    const b = line.stations[j]!;
    return metroRideMin(metroHaversineM(a.lat, a.lon, b.lat, b.lon), 1);
  };
  while (queue.length > 0) {
    queue.sort((a, b) => a.cost - b.cost);
    const current = queue.shift()!;
    if (dist.get(key(current.station, current.line))?.cost !== current.cost) continue;
    const line = metroLine(current.line);
    const index = line.stations.findIndex((s) => s.name === current.station);
    const neighbours: { station: string; line: MetroLineId; cost: number }[] = [];
    for (const j of [index - 1, index + 1]) {
      const next = line.stations[j];
      if (next) neighbours.push({ station: next.name, line: line.id, cost: current.cost + edgeMin(line, index, j) });
    }
    // Change lines at an interchange: platform walk + next-train wait.
    for (const other of stationPos.get(current.station) ?? []) {
      if (other.line.id !== current.line) {
        neighbours.push({
          station: current.station,
          line: other.line.id,
          cost: current.cost + METRO_CHANGE_WALK_MIN + METRO_WAIT_MIN,
        });
      }
    }
    // Linked interchange (JBS Parade Ground <-> Parade Ground):
    // walk between the two stations, then wait for the next train.
    const linked = metroLinkedStation(current.station);
    if (linked) {
      const here = METRO_STATIONS.find((s) => s.name === current.station);
      const there = METRO_STATIONS.find((s) => s.name === linked);
      const linkedWalkM = metroLinkedWalkM(current.station, linked) ??
        (here && there
          ? Math.round(metroHaversineM(here.lat, here.lon, there.lat, there.lon) * 1.25)
          : null);
      const walkMin = linkedWalkM !== null
        ? metroWalkMinFor(linkedWalkM)
        : METRO_CHANGE_WALK_MIN;
      for (const other of stationPos.get(linked) ?? []) {
        if (other.line.id !== current.line) {
          neighbours.push({
            station: linked,
            line: other.line.id,
            cost: current.cost + walkMin + METRO_WAIT_MIN,
          });
        }
      }
    }
    for (const n of neighbours) {
      const k = key(n.station, n.line);
      const prev = dist.get(k);
      if (!prev || n.cost < prev.cost) {
        const state: PathState = {
          station: n.station,
          line: n.line,
          cost: n.cost,
          prev: key(current.station, current.line),
        };
        dist.set(k, state);
        queue.push(state);
      }
    }
  }

  let endKey: string | null = null;
  let endCost = Number.POSITIVE_INFINITY;
  for (const { line } of stationPos.get(toName) ?? []) {
    const state = dist.get(key(toName, line.id));
    if (state && state.cost < endCost) {
      endCost = state.cost;
      endKey = key(toName, line.id);
    }
  }
  if (!endKey) return null;

  const chain: PathState[] = [];
  let cursor: string | null = endKey;
  while (cursor) {
    const state = dist.get(cursor);
    if (!state) break;
    chain.unshift(state);
    cursor = state.prev;
  }
  // Collapse the state chain into per-line legs. A line change shows
  // as two consecutive states on different lines — at the same
  // station for Ameerpet / MG Bus Station, or across the linked
  // JBS Parade Ground <-> Parade Ground walk.
  const legs: MetroLegPath[] = [];
  const transfers: MetroTransfer[] = [];
  let legStart = chain[0]!;
  let legStations: string[] = [chain[0]!.station];
  const flush = (endStation: string) => {
    const line = metroLine(legStart.line);
    const boardIndex = line.stations.findIndex((s) => s.name === legStart.station);
    const alightIndex = line.stations.findIndex((s) => s.name === endStation);
    if (boardIndex < 0 || alightIndex < 0 || boardIndex === alightIndex) return;
    const step = alightIndex > boardIndex ? 1 : -1;
    const path: { name: string; lat: number; lon: number }[] = [];
    for (let i = boardIndex; ; i += step) {
      const s = line.stations[i]!;
      path.push({ name: s.name, lat: s.lat, lon: s.lon });
      if (i === alightIndex) break;
    }
    const stops = Math.abs(alightIndex - boardIndex);
    let distM = 0;
    for (let i = 1; i < path.length; i++) {
      distM += metroHaversineM(path[i - 1]!.lat, path[i - 1]!.lon, path[i]!.lat, path[i]!.lon);
    }
    legs.push({
      line: line.id,
      board: legStart.station,
      alight: endStation,
      towards: step > 0 ? line.stations[line.stations.length - 1]!.name : line.stations[0]!.name,
      stops,
      rideMin: metroRideMin(distM, stops),
      path,
    });
  };
  for (let i = 1; i < chain.length; i++) {
    const state = chain[i]!;
    if (state.line !== legStart.line) {
      const alightStation = chain[i - 1]!.station;
      flush(alightStation);
      const linkedWalk = alightStation !== state.station;
      const from = METRO_STATIONS.find((s) => s.name === alightStation);
      const to = METRO_STATIONS.find((s) => s.name === state.station);
      const walkM = linkedWalk && from && to
        ? metroLinkedWalkM(alightStation, state.station) ??
          Math.round(metroHaversineM(from.lat, from.lon, to.lat, to.lon) * 1.25)
        : null;
      transfers.push({
        from: alightStation,
        to: state.station,
        walkMin: walkM !== null ? metroWalkMinFor(walkM) : METRO_CHANGE_WALK_MIN,
        walkM,
      });
      legStart = state;
      legStations = [state.station];
    } else if (state.station !== legStations[legStations.length - 1]) {
      legStations.push(state.station);
    }
  }
  flush(toName);
  if (legs.length === 0) return null;
  return {
    legs,
    transfers,
    rideMin: legs.reduce((sum, l) => sum + l.rideMin, 0),
    stops: legs.reduce((sum, l) => sum + l.stops, 0),
    changes: legs.length - 1,
  };
}

/* ---------------- First / last train model ----------------
   No live metro feed is used, so service hours are modelled the
   same way headways are: first trains leave the termini at
   ~06:00 and last trains at ~23:00 (Hyderabad Metro's published
   service span), shifted to the boarding station by the ride time
   from the origin terminus. Labelled "~" wherever shown; the
   planner's service-window gate uses it so an expired metro leg
   can never lead a late-evening journey either. */
export const METRO_FIRST_TRAIN_MIN = 360;
export const METRO_LAST_TRAIN_MIN = 1380;

export function metroServiceWindow(
  lineId: MetroLineId,
  boardName: string,
  towardsName: string,
): { firstMin: number; lastMin: number } | null {
  const line = metroLine(lineId);
  const boardIndex = line.stations.findIndex((s) => s.name === boardName);
  if (boardIndex < 0) return null;
  const towardsLast = towardsName === line.stations[line.stations.length - 1]?.name;
  const originIndex = towardsLast ? 0 : line.stations.length - 1;
  const step = towardsLast ? 1 : -1;
  let distM = 0;
  for (let i = originIndex; i !== boardIndex; i += step) {
    const a = line.stations[i];
    const b = line.stations[i + step];
    if (a && b) distM += metroHaversineM(a.lat, a.lon, b.lat, b.lon);
  }
  const offsetMin = boardIndex === originIndex
    ? 0
    : metroRideMin(distM, Math.abs(boardIndex - originIndex));
  return {
    firstMin: METRO_FIRST_TRAIN_MIN + offsetMin,
    lastMin: METRO_LAST_TRAIN_MIN + offsetMin,
  };
}
