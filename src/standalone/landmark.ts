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
//   3. "Stop A" / "Stop B" curb tags, in list order — appended to a
//      landmark label several duplicates share ("near Hyderabad
//      Central mall · Stop A"), or standing alone when no landmark
//      passed the gate. Never a guessed "opposite", and no
//      "towards <terminus>" direction labels: riders may not know
//      either terminus, which is why the landmark framing won.
//
// The two Shopping Complex stops in Sainikpuri land on rung 3: their
// timetable coordinates sit ~8 m apart and the nearest mapped
// landmark is beyond the confidence gate, so no landmark claim is
// honest there yet — a hand-checked hint in landmark_overrides.json
// is exactly how that pair graduates to rung 1.
// Hints appear only for stops that actually collide in the list
// being shown. Unique names get no sub-label, however good their
// landmark is — no clutter.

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
  lat: number;
  lon: number;
  entry: HintEntry | null;
}

function candidateFor(name: string, lat: number, lon: number): Candidate {
  const idx = matchBundled(name, lat, lon);
  return {
    name,
    lat,
    lon,
    entry: idx === null ? null : (loadHints().get(idx) ?? null),
  };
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
 *  `landmarkOnly` returns just the override/landmark base label
 *  (Plan boarding, where the step already names the direction and
 *  Stop A/B alone would mean nothing standing on the street). */
function labelGroup(group: Candidate[], landmarkOnly: boolean): (string | null)[] {
  // Base label per stop: manual override first, else the computed
  // landmark with its side relation when the pair geometry is
  // confident, else "near".
  const base: (string | null)[] = group.map((c, i) => {
    if (c.entry?.kind === "O") return c.entry.name;
    if (c.entry?.kind !== "L") return null;
    const twin = group.length === 2 ? group[1 - i] : undefined;
    const rel = twin ? sideRelation(c, twin, c.entry) : null;
    return `${rel ?? "near"} ${c.entry.name}`;
  });
  if (landmarkOnly) return base;

  // Stop A / Stop B curb tags in list order: standing alone when no
  // landmark passed the gate, appended when several duplicates
  // share one landmark label ("near Hyderabad Central mall ·
  // Stop A") so the landmark is kept and the labels still differ.
  const seen = new Map<string, number>();
  base.forEach((label) => {
    if (label) seen.set(label, (seen.get(label) ?? 0) + 1);
  });
  return base.map((label, i) => {
    const tag = `Stop ${String.fromCharCode(65 + i)}`;
    if (!label) return tag;
    return (seen.get(label) ?? 0) > 1 ? `${label} · ${tag}` : label;
  });
}

/** Sub-labels for a stop list (Nearby), aligned with the input.
 *  Only same-name duplicates in the list get a label; every other
 *  stop gets null and shows nothing extra. */
export function duplicateHints(
  stops: { name: string; lat: number | null; lon: number | null }[],
): (string | null)[] {
  const labels: (string | null)[] = stops.map(() => null);
  const groups = new Map<string, number[]>();
  stops.forEach((stop, i) => {
    if (stop.lat === null || stop.lon === null) return;
    const key = normName(stop.name);
    const list = groups.get(key) ?? [];
    list.push(i);
    groups.set(key, list);
  });
  for (const positions of groups.values()) {
    if (positions.length < 2) continue;
    const group = positions.map((i) => {
      const stop = stops[i] as { name: string; lat: number; lon: number };
      return candidateFor(stop.name, stop.lat, stop.lon);
    });
    const groupLabels = labelGroup(group, false);
    positions.forEach((pos, i) => {
      labels[pos] = groupLabels[i] ?? null;
    });
  }
  return labels;
}

/** Landmark sub-label for a Plan boarding stop, when a same-name
 *  twin sits nearby and a landmark honestly tells the two apart.
 *  Null otherwise — the step already says "towards <terminus>". */
export function boardHint(name: string, lat: number, lon: number): string | null {
  const idx = matchBundled(name, lat, lon);
  if (idx === null) return null;
  const { stops } = localData();
  const own = stops[idx];
  if (!own) return null;
  let twinIdx: number | null = null;
  let twinDist = 800;
  for (const i of nameIndex().get(normName(name)) ?? []) {
    if (i === idx) continue;
    const stop = stops[i];
    if (!stop) continue;
    const d = haversineM(lat, lon, stop.lat, stop.lon);
    if (d <= twinDist) {
      twinDist = d;
      twinIdx = i;
    }
  }
  if (twinIdx === null) return null;
  const twin = stops[twinIdx];
  if (!twin) return null;
  const labels = labelGroup(
    [candidateFor(name, lat, lon), candidateFor(twin.name, twin.lat, twin.lon)],
    true,
  );
  return labels[0] ?? null;
}
