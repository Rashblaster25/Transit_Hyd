#!/usr/bin/env node
// Precompute Hyderabad Metro track geometry for the route map.
//
// Why: the map used to join metro station dots with straight chords,
// which cut diagonally across blocks wherever the elevated alignment
// bends (e.g. Blue line around Uppal, Green line past Parade Ground).
// Bus legs already follow the roads via OSRM tracing; metro legs now
// follow the actual track. The geometry is bundled (not fetched at
// runtime) so the line is correct instantly and offline, the same way
// station order/coordinates are bundled in metro-data.ts.
//
// Source: OpenStreetMap route relations, fetched in full via the OSM
// API (ODbL) — the same relations metro-data.ts station order came
// from:
//   Red   https://api.openstreetmap.org/api/0.6/relation/8297636/full.json
//   Blue  https://api.openstreetmap.org/api/0.6/relation/8297688/full.json
//   Green https://api.openstreetmap.org/api/0.6/relation/10692235/full.json
// Each relation's way members are the track itself (railway=subway),
// in running order; this script stitches them end to end (flipping a
// way when it was digitised against the direction of travel),
// simplifies with Douglas-Peucker at 6 m, and rounds to 5 dp (~1 m).
// Station stop nodes sit exactly on this geometry (verified: every
// station projects onto its line at ~0 m), so the client can slice
// the polyline between the boarding and alighting stations.
//
// Usage: node scripts/precompute-metro-track.mjs <output.ts>
//   Space package:      client/src/metro-track-data.ts
//   Standalone package: src/metro-track-data.ts

import { writeFileSync } from "node:fs";

const LINES = [
  { id: "red", relation: 8297636 },
  { id: "blue", relation: 8297688 },
  { id: "green", relation: 10692235 },
];

const outPath = process.argv[2];
if (!outPath) {
  console.error("usage: node scripts/precompute-metro-track.mjs <output.ts>");
  process.exit(1);
}

function haversineM(a, b) {
  const R = 6_371_000;
  const p1 = (a.lat * Math.PI) / 180;
  const p2 = (b.lat * Math.PI) / 180;
  const dp = ((b.lat - a.lat) * Math.PI) / 180;
  const dl = ((b.lon - a.lon) * Math.PI) / 180;
  const x = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

function simplify(points, epsM) {
  if (points.length <= 2) return points;
  const first = points[0];
  const last = points[points.length - 1];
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
    const p = points[i];
    const d = Math.abs(dy * (p.lon * kx) - dx * (p.lat * ky) + bx * ay - by * ax) / len;
    if (d > dMax) {
      dMax = d;
      idx = i;
    }
  }
  if (dMax > epsM) {
    return [
      ...simplify(points.slice(0, idx + 1), epsM).slice(0, -1),
      ...simplify(points.slice(idx), epsM),
    ];
  }
  return [first, last];
}

async function fetchTrack(line) {
  const url = `https://api.openstreetmap.org/api/0.6/relation/${line.relation}/full.json`;
  let res = null;
  for (let attempt = 0; attempt < 3 && !res; attempt++) {
    try {
      res = await fetch(url, {
        headers: { accept: "application/json", "user-agent": "hyderabad-bus-navigator (personal transit planner)" },
      });
    } catch (err) {
      if (attempt === 2) throw err;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  if (!res.ok) throw new Error(`${line.id}: OSM API ${res.status} for ${url}`);
  const data = await res.json();
  const relation = data.elements.find((e) => e.type === "relation");
  const ways = new Map(data.elements.filter((e) => e.type === "way").map((e) => [e.id, e]));
  const nodes = new Map(data.elements.filter((e) => e.type === "node").map((e) => [e.id, e]));

  const points = [];
  let maxGapM = 0;
  for (const member of relation.members) {
    if (member.type !== "way") continue;
    const way = ways.get(member.ref);
    if (!way) throw new Error(`${line.id}: missing way ${member.ref}`);
    let wp = way.nodes.map((n) => {
      const node = nodes.get(n);
      if (!node) throw new Error(`${line.id}: missing node ${n}`);
      return { lat: node.lat, lon: node.lon };
    });
    if (points.length > 0) {
      const tail = points[points.length - 1];
      const gapFwd = haversineM(tail, wp[0]);
      const gapRev = haversineM(tail, wp[wp.length - 1]);
      if (gapRev < gapFwd) wp = [...wp].reverse();
      maxGapM = Math.max(maxGapM, Math.min(gapFwd, gapRev));
    }
    for (const p of wp) {
      const prev = points[points.length - 1];
      if (!prev || haversineM(prev, p) > 1) points.push(p);
    }
  }
  let lengthM = 0;
  for (let i = 1; i < points.length; i++) lengthM += haversineM(points[i - 1], points[i]);
  const simplified = simplify(points, 6).map((p) => [
    Math.round(p.lat * 100_000) / 100_000,
    Math.round(p.lon * 100_000) / 100_000,
  ]);
  console.log(
    `${line.id}: ${points.length} track points, ${(lengthM / 1000).toFixed(2)} km, ` +
      `max stitch gap ${maxGapM.toFixed(0)} m -> ${simplified.length} points at 6 m simplification`,
  );
  return simplified;
}

const tracks = {};
for (const line of LINES) {
  tracks[line.id] = await fetchTrack(line);
}

const today = new Date().toISOString().slice(0, 10);
const body = `// Hyderabad Metro track geometry, bundled for the route map so the
// metro line follows the actual elevated alignment between stations
// instead of a straight chord cutting across blocks.
//
// GENERATED by scripts/precompute-metro-track.mjs — do not hand-edit.
// Source: OpenStreetMap route relations fetched in full via the OSM
// API on ${today} (ODbL): Red 8297636, Blue 8297688, Green 10692235.
// Way members stitched in running order, Douglas-Peucker simplified
// at 6 m, coordinates rounded to 5 dp. Each entry is [lat, lon] in
// running order from the first terminus to the second (Red
// Miyapur -> LB Nagar, Blue Nagole -> Raidurg, Green
// JBS Parade Ground -> MG Bus Station); the geometry may extend a
// little past the termini, and slicing between stations (see
// metro-track.ts) trims it to the ride.

export const METRO_TRACK: Record<string, [number, number][]> = {
${LINES.map((line) => `  ${line.id}: ${JSON.stringify(tracks[line.id])},`).join("\n")}
};
`;

writeFileSync(outPath, body);
console.log(`wrote ${outPath}`);
