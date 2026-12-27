#!/usr/bin/env node
// Precompute landmark hints for duplicate-name bus stops.
//
// Why: Nearby can list two stops with the same name (e.g. two
// "Shopping Complex" stops, one for each direction). Riders tell those
// apart the phone-call way — "petrol pump ke opposite / petrol pump ke
// side" — so each such stop gets the best nearby named landmark from
// OpenStreetMap, and the app renders "opposite <landmark>",
// "beside <landmark>" or "near <landmark>" only when that actually
// distinguishes the duplicates in the list. Silence is a feature: when
// no landmark passes the confidence gate, no hint is bundled and the
// app falls back to "towards <terminus>", then "Stop A / Stop B".
//
// Scoring (category + distance, never distance alone):
//   score = categoryWeight - 0.30 * distanceM
// so a petrol pump at 95 m (100 - 28.5 = 71.5) beats an obscure
// low-weight place at 18 m, while a famous place at the 120 m cap
// cannot beat a decent one at 30 m. Distance is to the landmark's
// mapped geometry (nearest edge), not its centre, so a mall or
// hospital whose building edge is by the stop is not penalised for a
// far-away centroid.
//
// Confidence gate — a hint is emitted only when ALL hold:
//   * the OSM feature has a real name (not a bare category word like
//     "Petrol Pump", not "Unit 4B" / "Plot 12" style labels);
//   * distance to its geometry <= 120 m;
//   * score >= 32 (low-weight categories must be genuinely close);
//   * the landmark name is not the stop name restated (no
//     "near Shopping Complex" for the Shopping Complex stop).
// Offices and other low-recognisability categories are not fetched at
// all, so they can never win.
//
// Manual overrides: landmark_overrides.json (next to this script's
// repo root, or --overrides <path>) holds hand-checked phone-call
// hints for stubborn hubs. Format:
//   { "overrides": [
//       { "stopName": "Neredmet X Road", "lat": 17.45, "lon": 78.53,
//         "hint": "opposite petrol pump" } ] }
// An override matches the bundled stop with that name within 75 m of
// the given coordinates and wins over any computed landmark. Overrides
// survive regeneration because this script re-reads the file each run.
//
// Usage:
//   node scripts/precompute-landmarks.mjs \
//     --gtfs server/src/gtfs-data.ts \
//     --overrides landmark_overrides.json \
//     --out server/src/landmark-data.ts
//   --pois <file>  reuse a saved Overpass JSON response instead of
//                  fetching (the fetch is one bbox query, ~10k POIs).
//
// Data: OpenStreetMap via Overpass API, ODbL. Attribution lives in the
// generated file header and DATA-PLAN.md / DATA-ATTRIBUTION.md.

import { readFileSync, writeFileSync } from "node:fs";

// Category weights: how recognisable the place is as a phone-call
// landmark ("bhai kidhar hai?" test), 0-100.
const CATEGORIES = {
  "amenity=fuel": { weight: 100, noun: "petrol pump", nounPattern: /petrol pump|petrol station|\bpetrol\b|fuel|pump|filling|service station|bunk/i },
  "railway=station": { weight: 95, noun: "station", nounPattern: /station/i },
  "shop=mall": { weight: 95, noun: "mall", nounPattern: /mall/i },
  "amenity=hospital": { weight: 90, noun: "hospital", nounPattern: /hospital|clinic|institute|diagnostic|medical/i },
  "amenity=bus_station": { weight: 90, noun: "bus station", nounPattern: /bus station|depot/i },
  "aeroway=aerodrome": { weight: 90, noun: "airport", nounPattern: /airport|aerodrome/i },
  "amenity=marketplace": { weight: 85, noun: "market", nounPattern: /market|bazaar|bazar/i },
  "leisure=stadium": { weight: 85, noun: "stadium", nounPattern: /stadium|ground/i },
  "tourism=zoo": { weight: 85, noun: "zoo", nounPattern: /zoo/i },
  "tourism=theme_park": { weight: 85, noun: null },
  "amenity=university": { weight: 82, noun: "university", nounPattern: /university|institute|college|school/i },
  "shop=supermarket": { weight: 80, noun: null },
  "shop=department_store": { weight: 80, noun: null },
  "amenity=school": { weight: 78, noun: "school", nounPattern: /school|vidyalaya|pathshala/i },
  "amenity=college": { weight: 78, noun: "college", nounPattern: /college|institute/i },
  "amenity=cinema": { weight: 75, noun: "cinema", nounPattern: /cinema|theatre|theater|multiplex|pvr|inox/i },
  "amenity=place_of_worship": { weight: 72, noun: null },
  "amenity=theatre": { weight: 70, noun: "theatre", nounPattern: /theatre|theater/i },
  "tourism=attraction": { weight: 70, noun: null },
  "leisure=sports_centre": { weight: 65, noun: null },
  "tourism=museum": { weight: 65, noun: "museum", nounPattern: /museum/i },
  "leisure=park": { weight: 62, noun: "park", nounPattern: /park|garden/i },
  "tourism=hotel": { weight: 62, noun: "hotel", nounPattern: /hotel|lodge|residency|inn|suites/i },
  "amenity=police": { weight: 60, noun: "police station", nounPattern: /police/i },
  "amenity=townhall": { weight: 60, noun: null },
  "amenity=post_office": { weight: 55, noun: "post office", nounPattern: /post office/i },
  "leisure=garden": { weight: 55, noun: "garden", nounPattern: /garden|park/i },
  "amenity=fire_station": { weight: 55, noun: "fire station", nounPattern: /fire/i },
  "amenity=bank": { weight: 52, noun: "bank", nounPattern: /bank/i },
  "amenity=library": { weight: 50, noun: "library", nounPattern: /library/i },
  "amenity=clinic": { weight: 45, noun: "clinic", nounPattern: /clinic|hospital/i },
  "amenity=pharmacy": { weight: 42, noun: "pharmacy", nounPattern: /pharmacy|medical|chemist/i },
  "amenity=fast_food": { weight: 42, noun: null },
  "amenity=restaurant": { weight: 40, noun: null },
  "amenity=cafe": { weight: 38, noun: null },
  "shop=convenience": { weight: 35, noun: null },
  "shop=bakery": { weight: 35, noun: "bakery", nounPattern: /bakery|bakers/i },
  "shop=electronics": { weight: 35, noun: null },
  "shop=clothes": { weight: 30, noun: null },
};

const MAX_DIST_M = 120;
const DIST_PENALTY = 0.3;
const MIN_SCORE = 32;
// Only stops that can actually collide in a Nearby list need a hint:
// another stop with the same name within this range.
const TWIN_RANGE_M = 800;
// Core Hyderabad bbox for the POI fetch. Stops outside it (the feed
// reaches Bhongir, Pargi, ...) simply get no landmark and fall back.
const BBOX = "17.15,78.15,17.70,78.85";

const GENERIC_NAMES = new Set([
  "petrol pump", "fuel", "hospital", "clinic", "school", "college",
  "university", "bank", "atm", "temple", "mosque", "church", "park",
  "mall", "supermarket", "restaurant", "cafe", "hotel", "pharmacy",
  "post office", "police station", "bus stop", "bus station",
  "railway station", "market", "theatre", "cinema", "library",
  "bakery", "unnamed", "gas station", "petrol station",
]);

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function normTokens(s) {
  return s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
}

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const x = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// Distance from a stop to a POI's geometry (nearest point on any
// segment), in a local equirectangular projection. Returns the
// distance and the nearest point, which the app later uses for
// opposite/beside geometry.
function distToGeometry(lat, lon, points) {
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110540;
  const px = lon * kx;
  const py = lat * ky;
  let best = Infinity;
  let bestPt = points[0];
  const consider = (ax, ay, bx, by, a, b) => {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    const cx = ax + t * dx;
    const cy = ay + t * dy;
    const d = Math.hypot(px - cx, py - cy);
    if (d < best) {
      best = d;
      bestPt = { lat: a.lat + t * (b.lat - a.lat), lon: a.lon + t * (b.lon - a.lon) };
    }
  };
  if (points.length === 1) {
    const p = points[0];
    return { distM: haversineM(lat, lon, p.lat, p.lon), near: p };
  }
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i];
    const b = points[i + 1];
    consider(a.lon * kx, a.lat * ky, b.lon * kx, b.lat * ky, a, b);
  }
  return { distM: best, near: bestPt };
}

function parseStops(gtfsPath) {
  const text = readFileSync(gtfsPath, "utf8");
  const m = text.match(/export const GTFS_STOPS = "((?:[^"\\]|\\.)*)";/);
  if (!m) throw new Error(`GTFS_STOPS not found in ${gtfsPath}`);
  const raw = JSON.parse(`"${m[1]}"`);
  return raw.split("\n").map((line) => {
    const [name, lat, lon] = line.split("\t");
    return { name, lat: Number(lat), lon: Number(lon) };
  });
}

function overpassQuery() {
  const byKey = new Map();
  for (const key of Object.keys(CATEGORIES)) {
    const [k, v] = key.split("=");
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(v);
  }
  const parts = [...byKey.entries()].map(
    ([k, vs]) => `nwr["name"]["${k}"~"^(${vs.join("|")})$"](${BBOX});`,
  );
  return `[out:json][timeout:120];(${parts.join("")});out geom tags;`;
}

async function loadPois(poisPath) {
  if (poisPath) return JSON.parse(readFileSync(poisPath, "utf8"));
  const res = await fetch("https://overpass-api.de/api/interpreter", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "TransitHyd-landmark-precompute/1.0 (Hyderabad bus navigator)",
    },
    body: new URLSearchParams({ data: overpassQuery() }),
  });
  if (!res.ok) throw new Error(`Overpass returned ${res.status}`);
  return res.json();
}

function poiPoints(el) {
  if (typeof el.lat === "number" && typeof el.lon === "number") {
    return [{ lat: el.lat, lon: el.lon }];
  }
  const pts = [];
  if (Array.isArray(el.geometry)) pts.push(...el.geometry);
  if (Array.isArray(el.members)) {
    for (const member of el.members) {
      if (Array.isArray(member.geometry)) pts.push(...member.geometry);
    }
  }
  return pts.filter((p) => typeof p.lat === "number" && typeof p.lon === "number");
}

function cleanPois(data) {
  const pois = [];
  for (const el of data.elements ?? []) {
    const tags = el.tags ?? {};
    const name = (tags.name ?? "").trim().replace(/\s+/g, " ");
    if (name.length < 3) continue;
    let cat = null;
    for (const key of Object.keys(CATEGORIES)) {
      const [k, v] = key.split("=");
      if (tags[k] === v) { cat = key; break; }
    }
    if (!cat) continue;
    const tokens = normTokens(name);
    const joined = tokens.join(" ");
    // Confidence gate, name side: a real name, not a category word,
    // not a unit/plot label, not another bus stop.
    if (GENERIC_NAMES.has(joined)) continue;
    if (/^(unit|plot|flat|shop no|h no|door no)\b/.test(joined)) continue;
    if (joined.includes("bus stop")) continue;
    if (!tokens.some((t) => /[a-z]{3}/.test(t))) continue;
    const points = poiPoints(el);
    if (points.length === 0) continue;
    pois.push({ name, cat, tokens: new Set(tokens), points });
  }
  return pois;
}

function displayName(poi) {
  let name = poi.name.replace(/\s*\([^)]*\)\s*/g, " ").trim();
  // OSM names are sometimes SHOUTED or whispered; normalise those.
  const letters = name.replace(/[^A-Za-z]/g, "");
  if (letters.length > 3 && (letters === letters.toUpperCase() || letters === letters.toLowerCase())) {
    name = name
      .toLowerCase()
      .replace(/\b[a-z]/g, (c) => c.toUpperCase())
      .replace(/\b(Of|The|And|For|In|At)\b/g, (w) => w.toLowerCase());
  }
  // Keep the sub-label to one line: drop a long trailing qualifier.
  if (name.length > 44 && name.includes(",")) {
    const head = name.split(",")[0].trim();
    if (head.length >= 12) name = head;
  }
  if (name.length > 48) name = name.slice(0, 48).replace(/\s+\S*$/, "").trim();
  const { noun, nounPattern } = CATEGORIES[poi.cat];
  if (noun && nounPattern && !nounPattern.test(name)) name = `${name} ${noun}`;
  return name;
}

async function main() {
  const gtfsPath = arg("gtfs", "server/src/gtfs-data.ts");
  const overridesPath = arg("overrides", "landmark_overrides.json");
  const outPath = arg("out", "server/src/landmark-data.ts");
  const poisPath = arg("pois", null);

  const stops = parseStops(gtfsPath);
  const data = await loadPois(poisPath);
  const osmTimestamp = data.osm3s?.timestamp_osm_base ?? "unknown";
  const pois = cleanPois(data);

  // Grid-index POIs by their geometry vertices for candidate lookup.
  const CELL = 0.002; // ~220 m
  const grid = new Map();
  pois.forEach((poi, id) => {
    const cells = new Set(poi.points.map((p) => `${Math.floor(p.lat / CELL)},${Math.floor(p.lon / CELL)}`));
    for (const cell of cells) {
      if (!grid.has(cell)) grid.set(cell, []);
      grid.get(cell).push(id);
    }
  });

  // Which stops can collide with a same-name twin in a Nearby list?
  const byName = new Map();
  stops.forEach((stop, i) => {
    const key = stop.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(i);
  });
  const twinStops = new Set();
  for (const idxs of byName.values()) {
    if (idxs.length < 2) continue;
    for (const i of idxs) {
      const a = stops[i];
      if (idxs.some((j) => j !== i && haversineM(a.lat, a.lon, stops[j].lat, stops[j].lon) <= TWIN_RANGE_M)) {
        twinStops.add(i);
      }
    }
  }

  // Manual overrides win over computed landmarks.
  let overrides = [];
  try {
    overrides = JSON.parse(readFileSync(overridesPath, "utf8")).overrides ?? [];
  } catch {
    console.warn(`No overrides file at ${overridesPath}; continuing without.`);
  }
  const overrideByStop = new Map();
  for (const o of overrides) {
    const candidates = byName.get(String(o.stopName ?? "").toLowerCase()) ?? [];
    let bestIdx = null;
    let bestDist = Infinity;
    for (const i of candidates) {
      const d = haversineM(o.lat, o.lon, stops[i].lat, stops[i].lon);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    if (bestIdx === null || bestDist > 75 || !o.hint) {
      console.warn(`Override not matched (check stopName/lat/lon): ${JSON.stringify(o)}`);
      continue;
    }
    overrideByStop.set(bestIdx, String(o.hint).trim());
  }

  const lines = [];
  const catCounts = new Map();
  let computed = 0;
  const targets = new Set([...twinStops, ...overrideByStop.keys()]);
  for (const i of [...targets].sort((a, b) => a - b)) {
    const stop = stops[i];
    if (overrideByStop.has(i)) {
      lines.push(`${i}\tO\t${overrideByStop.get(i)}\t${stop.lat.toFixed(5)}\t${stop.lon.toFixed(5)}\t0`);
      continue;
    }
    const stopTokens = new Set(normTokens(stop.name));
    const candidateIds = new Set();
    const ci = Math.floor(stop.lat / CELL);
    const cj = Math.floor(stop.lon / CELL);
    for (let di = -1; di <= 1; di++) {
      for (let dj = -1; dj <= 1; dj++) {
        for (const id of grid.get(`${ci + di},${cj + dj}`) ?? []) candidateIds.add(id);
      }
    }
    let best = null;
    for (const id of candidateIds) {
      const poi = pois[id];
      // No tautologies: the landmark must not just restate the stop.
      const poiSubset = [...poi.tokens].every((t) => stopTokens.has(t));
      const stopSubset = [...stopTokens].every((t) => poi.tokens.has(t));
      if (poiSubset || stopSubset) continue;
      const shared = [...poi.tokens].filter((t) => stopTokens.has(t)).length;
      if (shared >= 2 && shared / Math.min(poi.tokens.size, stopTokens.size) >= 0.6) continue;
      const { distM, near } = distToGeometry(stop.lat, stop.lon, poi.points);
      if (distM > MAX_DIST_M) continue;
      const score = CATEGORIES[poi.cat].weight - DIST_PENALTY * distM;
      if (score < MIN_SCORE) continue;
      if (!best || score > best.score) best = { poi, distM, near, score };
    }
    if (!best) continue;
    computed++;
    catCounts.set(best.poi.cat, (catCounts.get(best.poi.cat) ?? 0) + 1);
    lines.push(
      `${i}\tL\t${displayName(best.poi)}\t${best.near.lat.toFixed(5)}\t${best.near.lon.toFixed(5)}\t${Math.round(best.distM)}`,
    );
  }

  const header = `// Landmark hints for duplicate-name stops, precomputed from
// OpenStreetMap (Overpass API, ODbL; OSM data as of ${osmTimestamp}).
// Generated by scripts/precompute-landmarks.mjs — do not hand-edit;
// hand-checked hints belong in landmark_overrides.json, which the
// script re-reads on every regeneration so they survive.
//
// One line per stop that has a same-name twin within ${TWIN_RANGE_M} m and a
// landmark passing the confidence gate (real name, <= ${MAX_DIST_M} m to the
// landmark's mapped edge, category+distance score >= ${MIN_SCORE}):
//   stopIndex<TAB>kind<TAB>name<TAB>lat<TAB>lon<TAB>distM
// stopIndex indexes GTFS_STOPS in gtfs-data.ts. kind L = computed
// landmark (name/lat/lon are the landmark's display name and its
// nearest mapped point to the stop); kind O = manual override, name
// is the full hint text to show verbatim. Stops with no line have no
// trustworthy landmark — the app stays silent or falls back, it never
// guesses. Scoring and gate details live in the precompute script.
`;
  const body = lines.join("\n");
  writeFileSync(
    outPath,
    `${header}export const LANDMARK_HINTS = ${JSON.stringify(body)};\n`,
  );
  console.log(
    `Stops: ${stops.length}, same-name-twin stops: ${twinStops.size}, ` +
      `POIs usable: ${pois.length}, hints: ${lines.length} ` +
      `(computed ${computed}, overrides ${overrideByStop.size}) -> ${outPath}`,
  );
  console.log(
    "By category:",
    [...catCounts.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(" "),
  );
  for (const line of lines) {
    const idx = Number(line.split("\t")[0]);
    if (stops[idx]?.name === "Shopping Complex") console.log("Shopping Complex:", line);
  }
}

await main();
