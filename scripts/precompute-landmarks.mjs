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
// app falls back to "Stop A / Stop B" curb tags — never a guessed
// "opposite", never "towards <terminus>". Sparse edges past the
// 120 m gate therefore show more blank landmark hints, which is
// fine only because the duplicate-card fallback always
// distinguishes the two stops; diagnostics mode below exists to
// eyeball whether the gate/penalty is dropping landmarks a rider
// would actually use.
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
// Confidence gate — two passes, strict first so noise never beats a
// good landmark in dense areas:
//   Pass 1 (strict): real name (not a bare category word like
//     "Petrol Pump", not "Unit 4B" / "Plot 12" style labels),
//     distance to its geometry <= 120 m, score >= 32, and the
//     landmark name is not the stop name restated (no
//     "near Shopping Complex" for the Shopping Complex stop).
//   Pass 2 (rescue, only when pass 1 found nothing for the stop):
//     * sparse-edge fallback floor: bank / hospital / school within
//       120 m may pass at score >= 24 instead of 32, so a lone bank
//       at 85 m on the outskirts (score 26.4) is not starved by a
//       floor tuned for dense areas. (Hospital/school weights
//       already clear 32 anywhere inside 120 m, so today this
//       materially rescues banks; the categories are listed as
//       specified so the rule stays honest if weights change.)
//     * restates-the-stop-name landmarks whose spatial preposition
//       actually separates the twins: the same landmark must put
//       one twin "beside" it and the other "opposite" it under the
//       app's own side geometry (see sideRelation). "Beside
//       Charminar" / "opposite Charminar" does real work even
//       though the name repeats; "near Charminar" on both cards, or
//       "beside" on both, is a tautology and still drops. Major
//       hubs where geometry cannot separate the twins remain
//       landmark_overrides.json territory — hand-checked, never
//       guessed here.
// Offices and other low-recognisability categories are not fetched at
// all, so they can never win in either pass.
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
//   --diagnostics <file>
//                  log the top 3 landmark candidates (category,
//                  distance, score, gate pass/fail + reasons) for
//                  ~15 messy stops — junctions, markets, PG
//                  corridors, outer/sparse edges — searching out to
//                  350 m so beyond-gate false negatives are visible.
//                  Diagnostics alone does not rewrite the hints
//                  file; add --write-hints to do both in one run.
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
// Pass-2 sparse-edge fallback floor, bank/hospital/school only and
// only when no strict candidate passed: 24 lets a bank (weight 52)
// pass out to ~93 m instead of ~67 m, recovering e.g. the Bank of
// India at 85 m in Kompally (score 26.4) without opening the floor
// to low-weight noise categories.
const FALLBACK_MIN_SCORE = 24;
const FALLBACK_CATEGORIES = new Set([
  "amenity=bank", "amenity=hospital", "amenity=school",
]);
// Diagnostics searches wider than the gate so candidates the 120 m
// cap dropped (the sparse-edge false negatives) are visible with
// their would-be scores.
const DIAG_MAX_DIST_M = 350;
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
    // not a unit/plot label, not another bus stop. Name-rejected
    // POIs are kept (flagged) so diagnostics can show them as gate
    // failures instead of silently hiding a near candidate; the
    // production path never lets them pass.
    let nameReject = null;
    if (GENERIC_NAMES.has(joined)) nameReject = "generic name, not a real landmark name";
    else if (/^(unit|plot|flat|shop no|h no|door no)\b/.test(joined)) {
      nameReject = "unit/plot label, not a real landmark name";
    } else if (joined.includes("bus stop")) nameReject = "another bus stop";
    else if (!tokens.some((t) => /[a-z]{3}/.test(t))) nameReject = "no recognisable name word";
    const points = poiPoints(el);
    if (points.length === 0) continue;
    pois.push({ name, cat, tokens: new Set(tokens), points, nameReject });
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

// POI ids in the grid cells around a stop. Production uses a 3x3
// block (cells are ~220 m, so every POI vertex within the 120 m
// gate is covered); diagnostics uses 5x5 to reach 350 m and flags
// candidates the production pool would not have seen.
function poolIds(grid, stop, cellRadius) {
  const CELL = 0.002;
  const ids = new Set();
  const ci = Math.floor(stop.lat / CELL);
  const cj = Math.floor(stop.lon / CELL);
  for (let di = -cellRadius; di <= cellRadius; di++) {
    for (let dj = -cellRadius; dj <= cellRadius; dj++) {
      for (const id of grid.get(`${ci + di},${cj + dj}`) ?? []) ids.add(id);
    }
  }
  return ids;
}

// Score every candidate within maxDistM. Pass/fail is decided by
// classifyCandidate (the two-pass gate needs twin context for the
// restates-the-stop-name rescue); this records the raw facts:
// distance, score, name rejection, and whether the landmark name
// merely restates the stop name.
function evaluateCandidates(stop, pois, candidateIds, maxDistM) {
  const stopTokens = new Set(normTokens(stop.name));
  const results = [];
  for (const id of candidateIds) {
    const poi = pois[id];
    const { distM, near } = distToGeometry(stop.lat, stop.lon, poi.points);
    if (distM > maxDistM) continue;
    const weight = CATEGORIES[poi.cat].weight;
    const score = weight - DIST_PENALTY * distM;
    // Tautology test: the landmark name restates the stop name.
    // Pass 1 always drops these; pass 2 keeps one only when its
    // beside/opposite preposition separates the twins.
    const poiSubset = [...poi.tokens].every((t) => stopTokens.has(t));
    const stopSubset = [...stopTokens].every((t) => poi.tokens.has(t));
    const shared = [...poi.tokens].filter((t) => stopTokens.has(t)).length;
    const tautology = poiSubset || stopSubset ||
      (shared >= 2 && shared / Math.min(poi.tokens.size, stopTokens.size) >= 0.6);
    results.push({ id, poi, distM, near, weight, score, tautology });
  }
  results.sort((a, b) => b.score - a.score || a.distM - b.distM);
  const seenPoi = new Set();
  return results.filter((c) => {
    const key = `${c.poi.cat}|${c.poi.name.toLowerCase()}`;
    if (seenPoi.has(key)) return false;
    seenPoi.add(key);
    return true;
  });
}

// "opposite" / "beside" for a landmark relative to one of a twin
// pair, or null when geometry cannot honestly say. This mirrors
// sideRelation in server/src/landmark.ts exactly — the precompute
// must judge separation by the same geometry the app will render:
// twins 15-120 m apart (one road, sides exist in the data) and the
// landmark across the road rather than along it (projection at
// least 12 m and at least half its distance from the midpoint).
function sideRelation(stop, twin, landmark) {
  const twinDist = haversineM(stop.lat, stop.lon, twin.lat, twin.lon);
  if (twinDist < 15 || twinDist > 120) return null;
  const kx = 111320 * Math.cos((stop.lat * Math.PI) / 180);
  const ky = 110540;
  const mx = ((stop.lon + twin.lon) / 2) * kx;
  const my = ((stop.lat + twin.lat) / 2) * ky;
  const axisX = (twin.lon - stop.lon) * kx;
  const axisY = (twin.lat - stop.lat) * ky;
  const axisLen = Math.hypot(axisX, axisY);
  if (axisLen === 0) return null;
  const ux = axisX / axisLen;
  const uy = axisY / axisLen;
  const lx = landmark.lon * kx - mx;
  const ly = landmark.lat * ky - my;
  const proj = lx * ux + ly * uy;
  const distFromMid = Math.hypot(lx, ly);
  if (Math.abs(proj) < 12 || Math.abs(proj) < 0.5 * distFromMid) return null;
  return proj < 0 ? "beside" : "opposite";
}

function nearestTwinIdx(idx, ctx) {
  const stop = ctx.stops[idx];
  let best = null;
  let bestDist = TWIN_RANGE_M;
  for (const j of ctx.byName.get(stop.name.toLowerCase()) ?? []) {
    if (j === idx) continue;
    const other = ctx.stops[j];
    const d = haversineM(stop.lat, stop.lon, other.lat, other.lon);
    if (d <= bestDist) { bestDist = d; best = j; }
  }
  return best;
}

// Does this restates-the-stop-name landmark actually separate the
// twins? The same landmark must be within the gate for the nearest
// twin too, at a passing score, and must put one twin "beside" it
// and the other "opposite" it — each judged from that stop's own
// nearest mapped point, exactly as the app renders it. Both-beside
// (a bus-station polygon spanning both stops, e.g. Charminar) and
// indeterminate (landmark along the road, e.g. Ibrahimpatnam) do
// not separate, however famous the landmark is.
function tautologySeparates(idx, candidate, ctx) {
  const twinIdx = nearestTwinIdx(idx, ctx);
  if (twinIdx === null) return false;
  const stop = ctx.stops[idx];
  const twin = ctx.stops[twinIdx];
  const { distM: twinDistM, near: twinNear } =
    distToGeometry(twin.lat, twin.lon, candidate.poi.points);
  if (twinDistM > MAX_DIST_M) return false;
  const floor = FALLBACK_CATEGORIES.has(candidate.poi.cat)
    ? FALLBACK_MIN_SCORE : MIN_SCORE;
  if (candidate.weight - DIST_PENALTY * twinDistM < floor) return false;
  const relStop = sideRelation(stop, twin, candidate.near);
  const relTwin = sideRelation(twin, stop, twinNear);
  return relStop !== null && relTwin !== null && relStop !== relTwin;
}

// Two-pass confidence gate for one candidate. Returns
// { status: "strict" | "rescue" | "fail", kind, reasons }.
// Rescue is only ever *selected* when no strict candidate exists
// for the stop (see selectHint), so a rescue-eligible candidate
// can never displace a good strict landmark in a dense area.
function classifyCandidate(idx, candidate, ctx) {
  const reasons = [];
  if (candidate.poi.nameReject) reasons.push(candidate.poi.nameReject);
  if (candidate.distM > MAX_DIST_M) {
    reasons.push(`distance ${Math.round(candidate.distM)} m > ${MAX_DIST_M} m gate`);
  }
  if (reasons.length > 0) {
    if (candidate.tautology) reasons.push("restates the stop name");
    if (candidate.score < MIN_SCORE) {
      reasons.push(`score ${candidate.score.toFixed(1)} < ${MIN_SCORE}`);
    }
    return { status: "fail", kind: null, reasons };
  }
  if (!candidate.tautology && candidate.score >= MIN_SCORE) {
    return { status: "strict", kind: "strict", reasons: [] };
  }
  const fallbackCat = FALLBACK_CATEGORIES.has(candidate.poi.cat);
  const floor = fallbackCat ? FALLBACK_MIN_SCORE : MIN_SCORE;
  const separates = candidate.tautology
    ? tautologySeparates(idx, candidate, ctx) : false;
  if (candidate.score >= floor && (!candidate.tautology || separates)) {
    const kind = candidate.tautology && candidate.score < MIN_SCORE
      ? "tautology-separates + fallback floor"
      : candidate.tautology ? "tautology-separates" : "fallback floor";
    return { status: "rescue", kind, reasons: [] };
  }
  if (candidate.tautology && !separates) {
    reasons.push(
      "restates the stop name and its preposition does not separate the twins");
  }
  if (candidate.score < floor) {
    reasons.push(
      `score ${candidate.score.toFixed(1)} < ${floor}` +
      (fallbackCat ? " fallback floor" : ""));
  }
  return { status: "fail", kind: null, reasons };
}

// The hint for one stop under the two-pass gate: best strict
// candidate if any, else best rescue candidate, else none (the
// app falls back to Stop A / Stop B). Candidates arrive sorted by
// score, so the first of each class is its winner.
function selectHint(idx, ctx, cache) {
  if (!cache.has(idx)) {
    const stop = ctx.stops[idx];
    const candidates = evaluateCandidates(
      stop, ctx.pois, poolIds(ctx.grid, stop, 1), MAX_DIST_M);
    for (const c of candidates) c.classification = classifyCandidate(idx, c, ctx);
    cache.set(idx, candidates);
  }
  const candidates = cache.get(idx);
  const strict = candidates.find((c) => c.classification.status === "strict");
  if (strict) return { candidate: strict, pass: 1, kind: "strict" };
  const rescue = candidates.find((c) => c.classification.status === "rescue");
  if (rescue) return { candidate: rescue, pass: 2, kind: rescue.classification.kind };
  return null;
}

// ~15 messy stops for diagnostics: junctions, markets, PG
// corridors and outer/sparse edges, including the Shopping Complex
// pair that started this. Indices are pinned to the stops the
// original diagnostics run logged, so before/after gate changes
// audit the same 15 stops (a pinned index is used only while its
// name still matches; otherwise selection falls back to the
// nearest twin pair / a landmark-less twin).
const MESSY_STOPS = [
  { name: "Shopping Complex", note: "sparse pair, nearest landmark beyond gate", idxs: [4267, 4271] },
  { name: "Neredmet X Road", note: "junction pair, both twins share one petrol pump", idxs: [1329, 3242] },
  { name: "Punjagutta", note: "junction pair, dense competing landmarks", idxs: [18, 590] },
  { name: "Ameerpet", note: "PG/hostel corridor + junction", idx: 20 },
  { name: "Koti", note: "market / old-city hub", idx: 366 },
  { name: "Charminar", note: "market, bus station restates the stop name", idx: 0 },
  { name: "Lb Nagar", note: "junction, police station restates the stop name", idx: 253 },
  { name: "Chandrayangutta", note: "dense old city, sparse candidates", idx: 676 },
  { name: "Manikonda", note: "PG corridor, sparse candidates", idx: 2973 },
  { name: "Kompally", note: "outer PG corridor, lone bank below strict floor", idx: 2754 },
  { name: "Shamshabad", note: "outer edge", idx: 488 },
  { name: "Ibrahimpatnam", note: "outer/sparse edge, bus station restates the stop name", idx: 785 },
];

function selectMessyStops(stops, byName, pois, grid) {
  const selected = [];
  for (const spec of MESSY_STOPS) {
    const idxs = byName.get(spec.name.toLowerCase()) ?? [];
    const twins = idxs.filter((i) =>
      idxs.some((j) => j !== i && haversineM(stops[i].lat, stops[i].lon, stops[j].lat, stops[j].lon) <= TWIN_RANGE_M));
    if (twins.length === 0) {
      selected.push({ spec, idx: null });
      continue;
    }
    const nearestTwinM = (i) => Math.min(
      ...idxs.filter((j) => j !== i).map((j) =>
        haversineM(stops[i].lat, stops[i].lon, stops[j].lat, stops[j].lon)));
    let chosen;
    const pinned = spec.idxs ?? (spec.idx !== undefined ? [spec.idx] : null);
    if (pinned && pinned.every((i) => twins.includes(i))) {
      chosen = pinned;
    } else if (pinned && pinned.length > 1) {
      let bestPair = null;
      for (const a of twins) {
        for (const b of twins) {
          if (b <= a) continue;
          const d = haversineM(stops[a].lat, stops[a].lon, stops[b].lat, stops[b].lon);
          if (d <= TWIN_RANGE_M && (!bestPair || d < bestPair.d)) bestPair = { a, b, d };
        }
      }
      chosen = bestPair ? [bestPair.a, bestPair.b] : [twins[0]];
    } else {
      const ctx = { stops, byName, pois, grid };
      const cache = new Map();
      const noHint = twins.filter((i) => !selectHint(i, ctx, cache));
      const pool = noHint.length > 0 ? noHint : twins;
      chosen = [[...pool].sort((a, b) => nearestTwinM(a) - nearestTwinM(b) || a - b)[0]];
    }
    for (const idx of chosen) selected.push({ spec, idx, twinM: nearestTwinM(idx) });
  }
  return selected;
}

function diagnosticsReport(stops, byName, pois, grid, overrideByStop, osmTimestamp) {
  const lines = [];
  lines.push("Landmark hint diagnostics — top 3 candidates per messy stop");
  lines.push(`OSM data as of ${osmTimestamp} (Overpass, ODbL). Generated by scripts/precompute-landmarks.mjs --diagnostics.`);
  lines.push(
    `Scoring: score = category weight - ${DIST_PENALTY} x distance m (to mapped geometry edge). ` +
    `Two-pass gate: PASS = strict (real name, distance <= ${MAX_DIST_M} m, score >= ${MIN_SCORE}, ` +
    `not the stop name restated); PASS-2 = rescue, selected only when no strict candidate exists ` +
    `(bank/hospital/school fallback floor score >= ${FALLBACK_MIN_SCORE} within ${MAX_DIST_M} m, or a ` +
    "restates-the-stop-name landmark whose beside/opposite preposition separates the twins).");
  lines.push(
    `Candidates searched to ${DIAG_MAX_DIST_M} m so beyond-gate false negatives show their would-be scores. ` +
    "A stop with no PASS/PASS-2 falls back to Stop A / Stop B in the app — blank landmark, never blank label.");
  lines.push("");

  const selected = selectMessyStops(stops, byName, pois, grid);
  const ctx = { stops, byName, pois, grid };
  const hintCache = new Map();
  const stats = {
    stops: 0, withPass: 0, withStrict: 0, rescueWinners: [],
    noCandidate350: 0, topFailsOnlyDistance: [],
    highWeightBeyondGate: [], closeFailsOnlyScore: [], gridMisses: [],
    narrowMargins: [], failReasons: new Map(),
    topFailsOnlyScore: [], topFailsOnlyTautology: [],
  };
  for (const { spec, idx, twinM } of selected) {
    if (idx === null) {
      lines.push(`## ${spec.name} — ${spec.note}`);
      lines.push("   NOT FOUND as a same-name twin in the bundled timetable; check the name.");
      lines.push("");
      continue;
    }
    const stop = stops[idx];
    const productionPool = poolIds(grid, stop, 1);
    const candidates = evaluateCandidates(stop, pois, poolIds(grid, stop, 2), DIAG_MAX_DIST_M);
    for (const c of candidates) {
      c.inProductionPool = productionPool.has(c.id);
      c.classification = classifyCandidate(idx, c, ctx);
    }
    const selection = selectHint(idx, ctx, hintCache);
    const winner = selection?.candidate ?? null;
    stats.stops++;
    if (winner) stats.withPass++;
    if (selection?.pass === 1) stats.withStrict++;
    if (selection?.pass === 2) {
      stats.rescueWinners.push(
        `${stop.name} (#${idx}): "${displayName(winner.poi)}" [${winner.poi.cat}] ` +
        `at ${Math.round(winner.distM)} m, score ${winner.score.toFixed(1)} (${selection.kind})`);
    }
    if (candidates.length === 0) stats.noCandidate350++;
    const top = candidates[0];
    const topFail = top?.classification.status === "fail" ? top.classification : null;
    if (topFail && topFail.reasons.length === 1 && topFail.reasons[0].includes("distance")) {
      stats.topFailsOnlyDistance.push(
        `${stop.name} (#${idx}): ${displayName(top.poi)} at ${Math.round(top.distM)} m, score ${top.score.toFixed(1)}`);
    }
    if (topFail && topFail.reasons.length === 1 && topFail.reasons[0].includes("score")) {
      stats.topFailsOnlyScore.push(
        `${stop.name} (#${idx}): ${displayName(top.poi)} [${top.poi.cat}] at ${Math.round(top.distM)} m, score ${top.score.toFixed(1)}`);
    }
    if (topFail && topFail.reasons.length === 1 && topFail.reasons[0].includes("restates")) {
      stats.topFailsOnlyTautology.push(
        `${stop.name} (#${idx}): ${displayName(top.poi)} [${top.poi.cat}] at ${Math.round(top.distM)} m, score ${top.score.toFixed(1)}`);
    }
    for (const c of candidates) {
      const cls = c.classification;
      if (c.weight >= 72 && c.distM > MAX_DIST_M && c.distM <= 200 &&
          cls.reasons.length === 1 && cls.reasons[0].includes("distance")) {
        stats.highWeightBeyondGate.push(
          `${stop.name} (#${idx}): ${displayName(c.poi)} [${c.poi.cat}] ${Math.round(c.distM)} m, score ${c.score.toFixed(1)}`);
      }
      if (c.distM <= 60 && cls.reasons.length === 1 && cls.reasons[0].includes("score")) {
        stats.closeFailsOnlyScore.push(
          `${stop.name} (#${idx}): ${displayName(c.poi)} [${c.poi.cat}] ${Math.round(c.distM)} m, score ${c.score.toFixed(1)}`);
      }
      if (cls.status !== "fail" && !c.inProductionPool) {
        stats.gridMisses.push(
          `${stop.name} (#${idx}): ${displayName(c.poi)} passes at ${Math.round(c.distM)} m but its geometry vertices sit outside the production 3x3 grid pool`);
      }
    }
    const passing = candidates.filter((c) => c.classification.status === "strict");
    if (passing.length >= 2 && passing[0].score - passing[1].score < 5) {
      stats.narrowMargins.push(
        `${stop.name} (#${idx}): ${displayName(passing[0].poi)} ${passing[0].score.toFixed(1)} vs ${displayName(passing[1].poi)} ${passing[1].score.toFixed(1)}`);
    }

    lines.push(`## ${stop.name} (#${idx}) — ${spec.note}`);
    lines.push(
      `   ${stop.lat.toFixed(5)}, ${stop.lon.toFixed(5)} · nearest same-name twin ${Math.round(twinM)} m` +
      (overrideByStop.has(idx) ? ` · OVERRIDE: "${overrideByStop.get(idx)}"` : ""));
    lines.push(
      winner
        ? `   Bundled hint: "${displayName(winner.poi)}" (${Math.round(winner.distM)} m, ` +
          `score ${winner.score.toFixed(1)}, pass ${selection.pass} ${selection.kind})`
        : "   Bundled hint: none — app falls back to Stop A / Stop B");
    if (candidates.length === 0) {
      lines.push(`   No named candidate within ${DIAG_MAX_DIST_M} m at all.`);
    }
    candidates.slice(0, 3).forEach((c, rank) => {
      const cls = c.classification;
      if (cls.status === "fail") {
        for (const r of cls.reasons) {
          const key = r.replace(/-?\d+(\.\d+)?/g, "N");
          stats.failReasons.set(key, (stats.failReasons.get(key) ?? 0) + 1);
        }
      }
      const label = cls.status === "strict" ? "PASS"
        : cls.status === "rescue" ? `PASS-2 (${cls.kind})` : "FAIL";
      const precedence = cls.status === "rescue" && selection?.pass === 1
        ? " [strict winner takes precedence]" : "";
      lines.push(
        `   ${rank + 1}. ${label} score=${c.score.toFixed(1)} ` +
        `cat=${c.poi.cat} (weight ${c.weight}) dist=${Math.round(c.distM)} m ` +
        `name="${c.poi.name}" display="${displayName(c.poi)}"` +
        (cls.status === "fail" ? ` — ${cls.reasons.join("; ")}` : "") +
        precedence +
        (c.inProductionPool ? "" : " [outside production grid pool]"));
    });
    lines.push("");
  }

  lines.push("## Summary — where the penalty/gate may be too aggressive");
  lines.push(
    `Stops logged: ${stats.stops}; with a passing landmark: ${stats.withPass} ` +
    `(strict pass 1: ${stats.withStrict}, rescue pass 2: ${stats.rescueWinners.length}); ` +
    `fallback Stop A/B: ${stats.stops - stats.withPass}; no candidate within ${DIAG_MAX_DIST_M} m: ${stats.noCandidate350}.`);
  lines.push(
    "Top-3 gate failures by reason: " +
    ([...stats.failReasons.entries()].sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k} x${v}`).join("; ") || "none"));
  const section = (title, items, empty) => {
    lines.push(`${title}: ${items.length}`);
    for (const item of items) lines.push(`  - ${item}`);
    if (items.length === 0) lines.push(`  - ${empty}`);
  };
  section(
    "Rescue pass-2 winners among the messy stops (snapped into a phone-call hint)",
    stats.rescueWinners,
    "none — the loosened rules rescued no messy stop");
  section(
    "Top candidate fails ONLY the 120 m distance gate (false-negative candidates)",
    stats.topFailsOnlyDistance,
    "none — no stop's best landmark is being dropped by distance alone");
  section(
    "Top candidate fails ONLY the score floor (penalty/weight too harsh?)",
    stats.topFailsOnlyScore,
    "none — no stop's best landmark is dropped by score alone");
  section(
    "Top candidate fails ONLY the restates-stop-name rule (tautology rule too broad?)",
    stats.topFailsOnlyTautology,
    "none — no stop's best landmark is dropped as a tautology alone");
  section(
    "High-weight landmarks (weight >= 72) at 121-200 m failing only distance",
    stats.highWeightBeyondGate,
    "none in the logged stops");
  section(
    "Close candidates (<= 60 m) failing only the score floor (penalty/weight too harsh?)",
    stats.closeFailsOnlyScore,
    "none — close low-weight places still clear the floor or fail for other reasons");
  section(
    "Passing candidates the production grid pool would miss",
    stats.gridMisses,
    "none — 3x3 pool covers every passing candidate logged");
  section(
    "Winners decided by < 5 score points (penalty could flip these)",
    stats.narrowMargins,
    "none — every winner leads clearly");
  lines.push("");
  return { text: lines.join("\n"), stats };
}

async function main() {
  const gtfsPath = arg("gtfs", "server/src/gtfs-data.ts");
  const overridesPath = arg("overrides", "landmark_overrides.json");
  const outPath = arg("out", "server/src/landmark-data.ts");
  const poisPath = arg("pois", null);
  const diagnosticsPath = arg("diagnostics", null);
  const writeHints = !diagnosticsPath || process.argv.includes("--write-hints");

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

  if (diagnosticsPath) {
    const { text, stats } = diagnosticsReport(
      stops, byName, pois, grid, overrideByStop, osmTimestamp);
    writeFileSync(diagnosticsPath, text);
    console.log(
      `Diagnostics: ${stats.stops} messy stops logged ` +
        `(${stats.withPass} with passing landmark, ` +
        `${stats.stops - stats.withPass} on Stop A/B fallback, ` +
        `${stats.topFailsOnlyDistance.length} top candidate(s) dropped by distance alone) ` +
        `-> ${diagnosticsPath}`);
    if (!writeHints) return;
  }

  const lines = [];
  const catCounts = new Map();
  const passCounts = new Map();
  let computed = 0;
  const ctx = { stops, byName, pois, grid };
  const hintCache = new Map();
  const targets = new Set([...twinStops, ...overrideByStop.keys()]);
  for (const i of [...targets].sort((a, b) => a - b)) {
    const stop = stops[i];
    if (overrideByStop.has(i)) {
      lines.push(`${i}\tO\t${overrideByStop.get(i)}\t${stop.lat.toFixed(5)}\t${stop.lon.toFixed(5)}\t0`);
      continue;
    }
    const selection = selectHint(i, ctx, hintCache);
    if (!selection) continue;
    const best = selection.candidate;
    computed++;
    catCounts.set(best.poi.cat, (catCounts.get(best.poi.cat) ?? 0) + 1);
    const passKey = selection.pass === 1 ? "pass1-strict" : `pass2-${selection.kind}`;
    passCounts.set(passKey, (passCounts.get(passKey) ?? 0) + 1);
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
// landmark passing the two-pass confidence gate (strict: real name,
// <= ${MAX_DIST_M} m to the landmark's mapped edge, score >= ${MIN_SCORE}, not the
// stop name restated; rescue, only when strict found nothing:
// bank/hospital/school at score >= ${FALLBACK_MIN_SCORE}, or a restated name whose
// beside/opposite preposition separates the twins):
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
      `POIs usable: ${pois.filter((p) => !p.nameReject).length} ` +
      `(+${pois.filter((p) => p.nameReject).length} name-rejected, diagnostics only), hints: ${lines.length} ` +
      `(computed ${computed}, overrides ${overrideByStop.size}) -> ${outPath}`,
  );
  console.log(
    "By pass:",
    [...passCounts.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(" "),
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
