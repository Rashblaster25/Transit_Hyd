// Landmark hints for duplicate-name stops ("opposite petrol pump").
//
// Nearby can list two stops with the same name — opposite sides of
// the road, one per direction. The sub-label that tells them apart
// follows how riders actually describe a stop on a phone call, with
// a strict fallback chain and silence over guessing:
//
//   1. Manual override (landmark_overrides.json, baked into
//      landmark-data.ts by scripts/precompute-landmarks.mjs).
//   2. Computed OpenStreetMap landmark ("near X", or "opposite X" /
//      "beside X" when the twin-pair geometry confidently puts the
//      landmark across the road or on the same side).
//   3. "Stop A" / "Stop B" curb tags — appended to a landmark label
//      several duplicates share ("near Hyderabad Central mall ·
//      Stop A"), or standing alone when no landmark passed the
//      gate. Never a guessed "opposite", and no
//      "towards <terminus>" direction labels: riders may not know
//      either terminus, which is why the landmark framing won.
//
// Sparse edges are expected, not exceptional: the 120 m confidence
// gate drops every landmark past it, so outer-area duplicates often
// have no landmark at all (1,537 of 2,534 same-name pairs within
// 800 m have none on either side; every twin stop outside the POI
// fetch bbox is landmark-less). The precompute gate is two-pass —
// strict first, then a rescue pass only where strict found nothing
// (bank/hospital/school at a lower score floor, or a landmark that
// restates the stop name when beside-vs-opposite separates the
// twins) — so rescue hints never displace a good strict landmark
// in dense areas. Blank is fine on sparse edges ONLY because
// rung 3 always fires: every duplicate in a Nearby list, and every
// Plan boarding stop with a same-name twin nearby, gets a distinct
// non-blank label. A rider is never left wondering whether there is
// only one stop. Tags are assigned in a fixed physical order
// (bundled stop index, then coordinates), not list order, so the
// same curb keeps the same tag whether the rider approaches from
// the north or the south, and Plan's tag matches Nearby's.
//
// The two Shopping Complex stops in Sainikpuri land on rung 3: their
// timetable coordinates sit ~8 m apart and the nearest mapped
// landmark is beyond the confidence gate, so no landmark claim is
// honest there yet — a hand-checked hint in landmark_overrides.json
// is exactly how that pair graduates to rung 1.
// Hints appear only for stops that actually collide in the list
// being shown (Nearby) or have a twin nearby (Plan boarding).
// Unique names get no sub-label, however good their landmark is —
// no clutter.

import { LANDMARK_HINTS } from "./landmark-data";
import { haversineM, localData } from "./local-gtfs";

interface HintEntry {
  kind: "L" | "O";
  /** Landmark display name (L) or full override hint text (O). */
  name: string;
  /** Landmark's nearest mapped point to the stop (L only). */
  lat: number;
  lon: number;
}

let hintByStopIdx: Map<number, HintEntry> | null = null;
let normNameToIdx: Map<string, number[]> | null = null;
let componentRankByIdx: Map<number, { rank: number; size: number }> | null = null;

function normName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function loadHints(): Map<number, HintEntry> {
  if (hintByStopIdx) return hintByStopIdx;
  hintByStopIdx = new Map();
  for (const line of LANDMARK_HINTS.split("\n")) {
    if (!line) continue;
    const [idx = "", kind = "", name = "", lat = "0", lon = "0"] = line.split("\t");
    if ((kind === "L" || kind === "O") && name) {
      hintByStopIdx.set(Number(idx), {
        kind,
        name,
        lat: Number(lat),
        lon: Number(lon),
      });
    }
  }
  return hintByStopIdx;
}

function nameIndex(): Map<string, number[]> {
  if (normNameToIdx) return normNameToIdx;
  normNameToIdx = new Map();
  localData().stops.forEach((stop, i) => {
    const key = normName(stop.name);
    const list = normNameToIdx?.get(key) ?? [];
    list.push(i);
    normNameToIdx?.set(key, list);
  });
  return normNameToIdx;
}

/** Tag rank per bundled stop within its same-name connected
 *  component (stops linked by <= 800 m hops; the largest component
 *  in the timetable has 7 stops). Component rank is a property of
 *  the physical curb, so Nearby and Plan assign the same tag to
 *  the same stop, and two twins in a larger cluster can never
 *  collide the way ranks over each stop's own 800 m neighbourhood
 *  did (15 colliding Plan pairs before this). */
function componentRanks(): Map<number, { rank: number; size: number }> {
  if (componentRankByIdx) return componentRankByIdx;
  componentRankByIdx = new Map();
  const { stops } = localData();
  for (const idxs of nameIndex().values()) {
    const seen = new Set<number>();
    for (const start of idxs) {
      if (seen.has(start)) continue;
      const component: number[] = [];
      const stack = [start];
      seen.add(start);
      while (stack.length > 0) {
        const cur = stack.pop() as number;
        component.push(cur);
        const curStop = stops[cur];
        if (!curStop) continue;
        for (const other of idxs) {
          if (seen.has(other)) continue;
          const otherStop = stops[other];
          if (!otherStop) continue;
          if (haversineM(curStop.lat, curStop.lon, otherStop.lat, otherStop.lon) <= 800) {
            seen.add(other);
            stack.push(other);
          }
        }
      }
      component.sort((a, b) => a - b);
      component.forEach((idx, rank) => {
        componentRankByIdx?.set(idx, { rank, size: component.length });
      });
    }
  }
  return componentRankByIdx;
}

/** Match a stop from the live feed (or offline list) to its bundled
 *  timetable stop: same name, nearest coordinates. Live and bundled
 *  coordinates come from the same feed, so this is normally exact;
 *  the 150 m allowance absorbs feed refreshes. */
function matchBundled(name: string, lat: number, lon: number): number | null {
  const { stops } = localData();
  let best: number | null = null;
  let bestDist = 150;
  for (const i of nameIndex().get(normName(name)) ?? []) {
    const stop = stops[i];
    if (!stop) continue;
    const d = haversineM(lat, lon, stop.lat, stop.lon);
    if (d <= bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

interface Candidate {
  name: string;
  lat: number | null;
  lon: number | null;
  /** Bundled timetable index when matched; drives the fixed tag order. */
  idx: number | null;
  entry: HintEntry | null;
}

function candidateFor(name: string, lat: number | null, lon: number | null): Candidate {
  const idx = lat === null || lon === null ? null : matchBundled(name, lat, lon);
  return {
    name,
    lat,
    lon,
    idx,
    entry: idx === null ? null : (loadHints().get(idx) ?? null),
  };
}

function candidateForBundled(idx: number): Candidate | null {
  const stop = localData().stops[idx];
  if (!stop) return null;
  return {
    name: stop.name,
    lat: stop.lat,
    lon: stop.lon,
    idx,
    entry: loadHints().get(idx) ?? null,
  };
}

/** Curb tag for a rank: Stop A … Stop Z, Stop AA … (a Nearby list
 *  can hold more than 26 same-name stops at a big hub). */
export function stopTag(rank: number): string {
  let n = rank;
  let letters = "";
  do {
    letters = String.fromCharCode(65 + (n % 26)) + letters;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `Stop ${letters}`;
}

/** Tag rank per group member: the stop's component rank when the
 *  bundle knows it (same tag in Nearby and Plan, from any approach
 *  direction), so a shown subset may read Stop B / Stop D — the
 *  missing letters are the other curbs, not an error. Stops the
 *  bundle does not know, and rank collisions when one list holds
 *  two separate same-name components, take the next free rank in
 *  fixed physical order. Ranks within a group are always distinct. */
function tagRanks(group: Candidate[]): number[] {
  const ranks = group.map((c) =>
    c.idx === null ? null : (componentRanks().get(c.idx)?.rank ?? null));
  const used = new Set<number>();
  const physicalOrder = group
    .map((c, i) => ({ c, i }))
    .sort((a, b) => {
      const ai = a.c.idx ?? Number.MAX_SAFE_INTEGER;
      const bi = b.c.idx ?? Number.MAX_SAFE_INTEGER;
      if (ai !== bi) return ai - bi;
      const aLat = a.c.lat ?? 0;
      const bLat = b.c.lat ?? 0;
      if (aLat !== bLat) return aLat - bLat;
      const aLon = a.c.lon ?? 0;
      const bLon = b.c.lon ?? 0;
      if (aLon !== bLon) return aLon - bLon;
      return a.i - b.i;
    });
  // Keep component ranks first (physical order breaks collisions),
  // then fill the rest with the next free ranks.
  for (const { i } of physicalOrder) {
    const rank = ranks[i];
    if (rank !== null && rank !== undefined && !used.has(rank)) used.add(rank);
    else ranks[i] = null;
  }
  let next = 0;
  for (const { i } of physicalOrder) {
    if (ranks[i] !== null) continue;
    while (used.has(next)) next++;
    ranks[i] = next;
    used.add(next);
  }
  return ranks.map((r) => r ?? 0);
}

/** "opposite" / "beside" for a landmark relative to one of a twin
 *  pair, or null when the geometry cannot honestly say.
 *
 *  Twin stops sit on opposite sides of their road, so the road
 *  centreline passes between them, roughly perpendicular to the line
 *  joining them. Projecting the landmark onto that joining axis says
 *  which side of the road it is on — but only when the twins are far
 *  enough apart for sides to exist in the data (>= 15 m; some pairs
 *  share near-identical coordinates), close enough to be one road
 *  (<= 120 m), and the landmark lies across the road rather than
 *  along it (projection at least 12 m and at least half its distance
 *  from the pair's midpoint). Anything else returns null and the
 *  caller falls back to "near" or the next rung. */
function sideRelation(
  stop: Candidate,
  twin: Candidate,
  landmark: { lat: number; lon: number },
): "opposite" | "beside" | null {
  if (stop.lat === null || stop.lon === null || twin.lat === null || twin.lon === null) {
    return null;
  }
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
  // The stop sits at proj = -axisLen/2 along the axis; the landmark
  // is on the stop's side when its projection has the same sign.
  return proj < 0 ? "beside" : "opposite";
}

/** Labels for one same-name group, following the fallback chain.
 *  Every member gets a distinct, non-blank label — that is the
 *  sparse-edge guarantee, not a best effort. `sideTwinFor` lets
 *  Plan boarding compute opposite/beside against the nearest twin
 *  even when the wider same-name cluster has more than two stops;
 *  in a two-stop group each member's twin is the other. */
function labelGroup(
  group: Candidate[],
  sideTwinFor?: (index: number) => Candidate | undefined,
): string[] {
  const base: (string | null)[] = group.map((c, i) => {
    if (c.entry?.kind === "O") return c.entry.name;
    if (c.entry?.kind !== "L") return null;
    const twin =
      sideTwinFor?.(i) ?? (group.length === 2 ? group[1 - i] : undefined);
    const rel = twin ? sideRelation(c, twin, c.entry) : null;
    return `${rel ?? "near"} ${c.entry.name}`;
  });

  // Stop A / Stop B curb tags in fixed physical order: standing
  // alone when no landmark passed the gate, appended when several
  // duplicates share one landmark label ("near Hyderabad Central
  // mall · Stop A") so the landmark is kept and labels still differ.
  const seen = new Map<string, number>();
  base.forEach((label) => {
    if (label) seen.set(label, (seen.get(label) ?? 0) + 1);
  });
  const ranks = tagRanks(group);
  const labels = base.map((label, i) => {
    const tag = stopTag(ranks[i] ?? i);
    if (!label) return tag;
    return (seen.get(label) ?? 0) > 1 ? `${label} · ${tag}` : label;
  });

  // Final distinctness pass: an override literally reading "Stop B"
  // (or any label colliding with another member's fallback tag)
  // must not leave two identical cards.
  const used = new Set<string>();
  return labels.map((label, i) => {
    let out = label;
    if (used.has(out)) out = `${label} · ${stopTag(ranks[i] ?? i)}`;
    while (used.has(out)) out = `${out} · ${stopTag(ranks[i] ?? i)}`;
    used.add(out);
    return out;
  });
}

/** Sub-labels for a stop list (Nearby), aligned with the input.
 *  Only same-name duplicates in the list get a label; every other
 *  stop gets null and shows nothing extra. Duplicates always get a
 *  distinct non-blank label, coordinates or not, landmark or not. */
export function duplicateHints(
  stops: { name: string; lat: number | null; lon: number | null }[],
): (string | null)[] {
  const labels: (string | null)[] = stops.map(() => null);
  const groups = new Map<string, number[]>();
  stops.forEach((stop, i) => {
    const key = normName(stop.name) || stop.name.trim().toLowerCase();
    const list = groups.get(key) ?? [];
    list.push(i);
    groups.set(key, list);
  });
  for (const positions of groups.values()) {
    if (positions.length < 2) continue;
    const group = positions.map((i) => {
      const stop = stops[i] as { name: string; lat: number | null; lon: number | null };
      return candidateFor(stop.name, stop.lat, stop.lon);
    });
    const groupLabels = labelGroup(group);
    positions.forEach((pos, i) => {
      labels[pos] = groupLabels[i] ?? stopTag(i);
    });
  }
  return labels;
}

/** Sub-label for a Plan boarding stop when a same-name twin sits
 *  within 800 m: the landmark when one honestly tells the curbs
 *  apart, otherwise the Stop A / Stop B tag — never blank, so a
 *  sparse-edge boarding stop still reads as one of two. Null only
 *  when there is no twin to be confused with. Tags use component
 *  rank, matching the tag Nearby shows for the same curb. */
export function boardHint(name: string, lat: number, lon: number): string | null {
  const { stops } = localData();
  const ownIdx = matchBundled(name, lat, lon);
  const clusterIdx: number[] = [];
  let nearestTwin: Candidate | undefined;
  let nearestTwinDist = 800;
  for (const i of nameIndex().get(normName(name)) ?? []) {
    const stop = stops[i];
    if (!stop) continue;
    const d = haversineM(lat, lon, stop.lat, stop.lon);
    if (d > 800) continue;
    clusterIdx.push(i);
    if (i !== ownIdx && d <= nearestTwinDist) {
      nearestTwinDist = d;
      nearestTwin = candidateForBundled(i) ?? undefined;
    }
  }
  // Own stop may be newer than the bundle: it still joins the
  // cluster as an unlandmarked candidate so the fallback fires.
  const own: Candidate =
    ownIdx === null
      ? { name, lat, lon, idx: null, entry: null }
      : (candidateForBundled(ownIdx) ?? { name, lat, lon, idx: ownIdx, entry: null });
  const cluster: Candidate[] = clusterIdx
    .filter((i) => i !== ownIdx)
    .map((i) => candidateForBundled(i))
    .filter((c): c is Candidate => c !== null);
  if (cluster.length === 0) return null;
  const group = [own, ...cluster];
  const labels = labelGroup(group, (i) => (i === 0 ? nearestTwin : undefined));
  const label = labels[0] ?? stopTag(0);
  // In a cluster of three or more, two curbs can both honestly be
  // "beside <landmark>" against their own nearest twins; the tag
  // (component rank, unique per curb) is what tells them apart.
  const componentSize =
    ownIdx === null ? group.length : (componentRanks().get(ownIdx)?.size ?? group.length);
  if (componentSize > 2 && !label.endsWith(stopTag(tagRanks(group)[0] ?? 0))) {
    return `${label} · ${stopTag(tagRanks(group)[0] ?? 0)}`;
  }
  return label;
}
