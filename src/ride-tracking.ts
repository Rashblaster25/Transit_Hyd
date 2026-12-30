/* Live ride tracking state machine (pure, no DOM — the simulation
   script in scripts/ drives this exact code with synthetic GPS).

   Progress-based, not point-triggered: the rider's position is
   projected onto the leg's ordered stop polyline (closest point on
   the route + along-route distance), and currentStopIndex only ever
   moves forward. A GPS dropout across a stop therefore fast-forwards
   the card when fixes return — ready / get-down / passed fire as
   inferred instead of freezing at "4 stops to deboard" — and an
   elapsed-time fallback nudges short hops through a tunnel blackout.

   Legs advance on inferred movement, not only on a Deboarded tap:
   leaving the interchange corridor, or moving along the next leg's
   corridor, auto-advances (with a cue) and keeps later alerts armed.
   The manual tap stays as an override/accelerator.

   Walk legs are gated strictly by kind: a walk can never enter a
   riding telemetry state, however fast a passing bus makes the GPS
   speed look. ETA speed is an EMA blended with the typical pace,
   and the displayed ETA only recomputes on a cadence with
   hysteresis, so it cannot swing 11 -> 19 min in five seconds. */

export type TrackKind = "bus" | "metro" | "walk";

export interface TrackStop { name: string; lat: number; lon: number }

export interface TrackLeg {
  kind: TrackKind;
  boardName: string | null;
  alightName: string;
  boardLat: number | null;
  boardLon: number | null;
  alightLat: number;
  alightLon: number;
  path: TrackStop[];
  /** Road-factored walking distance for walk legs; null for a
      same-station platform change (no honest distance, manual
      advance only — GPS cannot tell platforms apart). */
  walkM?: number | null;
  walkMin?: number | null;
}

export interface GpsFix {
  lat: number;
  lon: number;
  accuracy: number | null;
  speed: number | null;
  t: number;
}

export interface FiredAlerts { ready: boolean; getdown: boolean; passed: boolean }

export type TrackPhase = "locating" | "toBoard" | "waiting" | "walking" | "riding";

export interface TrackerEvent {
  type: "ready" | "getdown" | "passed" | "auto-advanced" | "walk-arrived" | "boarded";
  legIndex: number;
  fromLegIndex?: number;
  /** Fired from projection/elapsed inference after a dropout, not
      from a fix inside the stop's radius. */
  inferred?: boolean;
  /** For auto-advanced: the interchange/stop left behind. */
  pastName?: string;
}

export interface TrackerState {
  legIndex: number;
  /** Furthest stop reached on the current leg. Monotonic: noisy GPS
      can never move it backward. */
  currentStopIndex: number;
  phase: TrackPhase;
  riding: boolean;
  wasNearBoard: boolean;
  fired: FiredAlerts;
  alongM: number | null;
  crossM: number | null;
  distBoard: number | null;
  distAlight: number | null;
  routeDistAlight: number | null;
  stopsRemaining: number | null;
  nextStop: string | null;
  speedEma: number | null;
  etaMin: number | null;
  note: string | null;
  /** Subtle "Auto-advanced past Ameerpet" cue for the card. */
  autoNote: string | null;
  finished: boolean;
  // internals
  initialized: boolean;
  minDistAlight: number;
  lastFixAt: number | null;
  lastAlongM: number | null;
  legStartedAt: number;
  boardedAt: number | null;
  etaUpdatedAt: number;
  etaAtAlongM: number;
  speedAnchor: { lat: number; lon: number; t: number } | null;
  expectedArrivalAt: number | null;
}

/** Straight-line walking distance understates the road distance;
    every displayed walk distance carries this factor unless a
    precomputed interchange distance is known. */
export const WALK_ROAD_FACTOR = 1.25;
export function roadWalkM(straightM: number): number {
  return Math.round(straightM * WALK_ROAD_FACTOR);
}
/** Precomputed interchange walks (road-factored, shown with "~"):
    Secunderabad bus stop -> Secunderabad West station is 703 m
    straight-line, ~878 m on foot; JBS Parade Ground <-> Parade
    Ground is 635 m straight-line, ~794 m on foot. */
export const KNOWN_WALK_M: Record<string, number> = {
  "secunderabad|secunderabad west": 878,
  "secunderabad west|secunderabad": 878,
  "jbs parade ground|parade ground": 794,
  "parade ground|jbs parade ground": 794,
};
export function knownWalkM(fromName: string, toName: string): number | null {
  const norm = (s: string) =>
    s.toLowerCase().replace(/\s+station$/i, "").trim();
  return KNOWN_WALK_M[`${norm(fromName)}|${norm(toName)}`] ?? null;
}

/** Web Vibration is unavailable on iOS Safari; Ring (sound + voice)
    plus the in-app banner are the pocket channel there. */
export function supportsVibration(nav: { vibrate?: unknown }): boolean {
  return typeof nav.vibrate === "function";
}

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

export interface Projection {
  /** Along-route distance of the closest point, metres from path[0].
      Extends past the ends (negative / beyond total) so "clearly
      past the alighting stop" is measurable. */
  alongM: number;
  crossM: number;
  segmentIndex: number;
  totalM: number;
  /** Cumulative along-route distance at each stop. */
  cumM: number[];
}

/** Project a fix onto the stop polyline in a local metre plane. */
export function projectOnPath(path: TrackStop[], lat: number, lon: number): Projection {
  const origin = path[0] ?? { name: "", lat, lon };
  const kx = 111_320 * Math.cos((origin.lat * Math.PI) / 180);
  const ky = 110_540;
  const px = (lon - origin.lon) * kx;
  const py = (lat - origin.lat) * ky;
  const pts = path.map((s) => ({
    x: (s.lon - origin.lon) * kx,
    y: (s.lat - origin.lat) * ky,
  }));
  const cumM: number[] = [0];
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    cumM.push((cumM[i - 1] ?? 0) + Math.hypot(b.x - a.x, b.y - a.y));
  }
  const totalM = cumM[cumM.length - 1] ?? 0;
  let best: Projection = {
    alongM: 0, crossM: Number.POSITIVE_INFINITY, segmentIndex: 0, totalM, cumM,
  };
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const rawT = len2 > 0 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0;
    // Clamp inside the route, but let the first/last segment extend
    // so overshoot past the alighting stop still measures.
    const t = i === 0 && pts.length === 2
      ? rawT
      : i === 0
        ? Math.min(1, rawT)
        : i === pts.length - 2
          ? Math.max(0, rawT)
          : Math.min(1, Math.max(0, rawT));
    const cx = a.x + dx * t;
    const cy = a.y + dy * t;
    const crossM = Math.hypot(px - cx, py - cy);
    if (crossM < best.crossM) {
      best = {
        alongM: (cumM[i] ?? 0) + Math.sqrt(len2) * t,
        crossM,
        segmentIndex: i,
        totalM,
        cumM,
      };
    }
  }
  if (pts.length === 1) {
    best = {
      alongM: 0,
      crossM: Math.hypot(px - (pts[0]?.x ?? 0), py - (pts[0]?.y ?? 0)),
      segmentIndex: 0, totalM: 0, cumM,
    };
  }
  return best;
}

function typicalPaceMs(kind: TrackKind): number {
  return kind === "metro" ? 8.9 : kind === "walk" ? 1.2 : 4.17;
}
function speedCapMs(kind: TrackKind): number {
  return kind === "metro" ? 25 : kind === "walk" ? 3.5 : 16;
}

export function createTracker(
  legs: TrackLeg[],
  opts: {
    mode?: "journey" | "onBus";
    legIndex?: number;
    currentStopIndex?: number;
    riding?: boolean;
    fired?: FiredAlerts;
    now?: number;
  } = {},
): TrackerState {
  const legIndex = Math.min(opts.legIndex ?? 0, Math.max(0, legs.length - 1));
  const leg = legs[legIndex];
  const riding = leg?.kind !== "walk" && (opts.riding ?? opts.mode === "onBus");
  return {
    legIndex,
    currentStopIndex: opts.currentStopIndex ?? 0,
    phase: leg?.kind === "walk" ? "walking" : riding ? "riding" : "locating",
    riding,
    wasNearBoard: false,
    fired: opts.fired ?? { ready: false, getdown: false, passed: false },
    alongM: null, crossM: null, distBoard: null, distAlight: null,
    routeDistAlight: null,
    stopsRemaining: leg && leg.kind !== "walk"
      ? Math.max(0, leg.path.length - 1 - (opts.currentStopIndex ?? 0))
      : null,
    nextStop: null,
    speedEma: null,
    etaMin: null,
    note: null,
    autoNote: null,
    finished: false,
    initialized: false,
    minDistAlight: Number.POSITIVE_INFINITY,
    lastFixAt: null,
    lastAlongM: null,
    legStartedAt: opts.now ?? Date.now(),
    boardedAt: riding ? (opts.now ?? Date.now()) : null,
    etaUpdatedAt: 0,
    etaAtAlongM: 0,
    speedAnchor: null,
    expectedArrivalAt: null,
  };
}

function advanceToLeg(
  state: TrackerState,
  legs: TrackLeg[],
  index: number,
  now: number,
  riding: boolean,
): void {
  state.legIndex = index;
  state.currentStopIndex = 0;
  state.fired = { ready: false, getdown: false, passed: false };
  state.minDistAlight = Number.POSITIVE_INFINITY;
  state.alongM = null;
  state.crossM = null;
  state.lastAlongM = null;
  state.etaMin = null;
  state.etaUpdatedAt = 0;
  state.etaAtAlongM = 0;
  state.expectedArrivalAt = null;
  state.legStartedAt = now;
  const leg = legs[index];
  state.riding = leg?.kind !== "walk" && riding;
  state.boardedAt = state.riding ? now : null;
  state.wasNearBoard = !state.riding;
  state.phase = leg?.kind === "walk" ? "walking" : state.riding ? "riding" : "waiting";
  state.stopsRemaining = leg && leg.kind !== "walk" ? Math.max(0, leg.path.length - 1) : null;
  state.nextStop = null;
  state.routeDistAlight = null;
  state.distAlight = null;
  state.distBoard = null;
}

/** ETA with EMA speed, schedule blend, cadence and hysteresis: the
    displayed minute only changes every ~15 s or ~100 m of progress
    (urgent near the stop), and by at most 2 min at a time. */
function updateEta(
  state: TrackerState,
  leg: TrackLeg,
  remainingM: number,
  stopsRemaining: number,
  now: number,
  urgent: boolean,
): void {
  if (remainingM <= 0) {
    state.etaMin = 0;
    return;
  }
  const typical = typicalPaceMs(leg.kind);
  const ema = state.speedEma;
  const pace = leg.kind === "walk"
    ? typical
    : ema !== null && ema >= 2.5
      ? Math.min(ema, speedCapMs(leg.kind)) * 0.5 + typical * 0.5
      : typical;
  const dwell = leg.kind === "walk" ? 0 : stopsRemaining * (leg.kind === "metro" ? 0.35 : 0.2);
  const candidate = Math.max(1, Math.round(remainingM / pace / 60 + dwell));
  const along = state.alongM ?? 0;
  const due = state.etaMin === null || urgent ||
    now - state.etaUpdatedAt >= 15_000 ||
    Math.abs(along - state.etaAtAlongM) >= 100;
  if (!due) return;
  if (state.etaMin !== null && !urgent && candidate === state.etaMin) {
    state.etaUpdatedAt = now;
    state.etaAtAlongM = along;
    return;
  }
  state.etaMin = state.etaMin === null || urgent
    ? candidate
    : Math.min(state.etaMin + 2, Math.max(state.etaMin - 2, candidate));
  state.etaUpdatedAt = now;
  state.etaAtAlongM = along;
}

function updateSpeed(state: TrackerState, leg: TrackLeg, fix: GpsFix): void {
  let raw = fix.speed !== null && fix.speed >= 0 ? fix.speed : null;
  const anchor = state.speedAnchor;
  if (!anchor) {
    state.speedAnchor = { lat: fix.lat, lon: fix.lon, t: fix.t };
  } else if (fix.t - anchor.t >= 4000) {
    if (raw === null) {
      const moved = haversineM(anchor.lat, anchor.lon, fix.lat, fix.lon);
      raw = moved < 8 ? 0 : moved / ((fix.t - anchor.t) / 1000);
    }
    state.speedAnchor = { lat: fix.lat, lon: fix.lon, t: fix.t };
  }
  if (raw === null) return;
  const clamped = Math.min(raw, speedCapMs(leg.kind));
  const gap = state.lastFixAt !== null && fix.t - state.lastFixAt > 30_000;
  const prev = state.speedEma;
  // EMA alpha 0.2: a single spike or a standstill blip moves the
  // pace a little, never the whole ETA. After a dropout the fresh
  // speed counts for more, but still not all at once.
  const next = prev === null ? clamped : prev + (clamped - prev) * (gap ? 0.5 : 0.2);
  state.speedEma = next < 0.3 ? 0 : next;
}

/** Is the rider clearly travelling along a later vehicle leg?
    (Boarded the next bus/metro without tapping Deboarded.) */
function onLaterLegCorridor(
  legs: TrackLeg[],
  fromIndex: number,
  fix: GpsFix,
  speedEma: number | null,
): number | null {
  for (let i = fromIndex + 1; i < legs.length; i += 1) {
    const leg = legs[i];
    if (!leg || leg.kind === "walk" || leg.path.length < 2) continue;
    const proj = projectOnPath(leg.path, fix.lat, fix.lon);
    const distBoard = leg.boardLat !== null && leg.boardLon !== null
      ? haversineM(fix.lat, fix.lon, leg.boardLat, leg.boardLon)
      : Number.POSITIVE_INFINITY;
    if (
      proj.alongM > 350 && proj.crossM < 300 && distBoard > 300 &&
      (speedEma === null || speedEma > 2.8)
    ) {
      return i;
    }
    // Only the next vehicle leg counts; further legs are not
    // reachable without passing through it.
    return null;
  }
  return null;
}

function processWalkLeg(
  state: TrackerState,
  legs: TrackLeg[],
  fix: GpsFix,
  events: TrackerEvent[],
): boolean {
  const leg = legs[state.legIndex];
  if (!leg) return false;
  // Strictly gated by kind: walking, whatever the GPS speed says.
  state.phase = "walking";
  state.riding = false;
  state.distAlight = haversineM(fix.lat, fix.lon, leg.alightLat, leg.alightLon);
  state.distBoard = leg.boardLat !== null && leg.boardLon !== null
    ? haversineM(fix.lat, fix.lon, leg.boardLat, leg.boardLon)
    : null;
  const remainingRoadM = Math.min(
    roadWalkM(state.distAlight),
    leg.walkM ?? Number.POSITIVE_INFINITY,
  );
  state.routeDistAlight = remainingRoadM;
  state.stopsRemaining = null;
  state.nextStop = null;
  state.alongM = leg.walkM !== null && leg.walkM !== undefined
    ? Math.max(0, leg.walkM - remainingRoadM)
    : null;
  updateEta(state, leg, remainingRoadM, 0, fix.t, state.distAlight <= 200);

  // Boarded the next vehicle without tapping "I'm there".
  const later = onLaterLegCorridor(legs, state.legIndex, fix, state.speedEma);
  if (later !== null) {
    const from = state.legIndex;
    state.autoNote = `Auto-advanced past ${leg.alightName}`;
    events.push({
      type: "auto-advanced", legIndex: later, fromLegIndex: from,
      inferred: true, pastName: leg.alightName,
    });
    advanceToLeg(state, legs, later, fix.t, true);
    return true; // reprocess this fix on the new leg
  }

  // Arrived at the walk destination (platform changes with no honest
  // distance are manual-only: GPS cannot tell platforms apart).
  const effectiveDist = Math.max(0, state.distAlight - (fix.accuracy ?? 0) * 0.4);
  if (leg.walkM !== null && leg.walkM !== undefined && effectiveDist <= 120) {
    const from = state.legIndex;
    if (from >= legs.length - 1) {
      state.finished = true;
      events.push({ type: "walk-arrived", legIndex: from });
      return false;
    }
    events.push({ type: "walk-arrived", legIndex: from + 1, fromLegIndex: from });
    advanceToLeg(state, legs, from + 1, fix.t, false);
    return true;
  }
  return false;
}

function processVehicleLeg(
  state: TrackerState,
  legs: TrackLeg[],
  fix: GpsFix,
  events: TrackerEvent[],
): boolean {
  const leg = legs[state.legIndex];
  if (!leg || leg.path.length === 0) return false;
  const last = leg.path.length - 1;
  const proj = projectOnPath(leg.path, fix.lat, fix.lon);
  const distAlight = haversineM(fix.lat, fix.lon, leg.alightLat, leg.alightLon);
  const distBoard = leg.boardLat !== null && leg.boardLon !== null
    ? haversineM(fix.lat, fix.lon, leg.boardLat, leg.boardLon)
    : null;
  const gapMs = state.lastFixAt === null ? 0 : fix.t - state.lastFixAt;
  const afterDropout = gapMs > 30_000;
  const prevStopsRemaining = state.stopsRemaining;

  state.distAlight = distAlight;
  state.distBoard = distBoard;
  state.crossM = proj.crossM;

  if (!state.initialized) {
    state.initialized = true;
    if (state.riding || distBoard === null) {
      state.riding = true;
      state.boardedAt = state.boardedAt ?? fix.t;
    } else if (distBoard < 400) {
      state.wasNearBoard = true;
    } else if (proj.alongM > 400 && proj.crossM < 350 && distBoard > 600) {
      // Alerts started mid-ride: already past the boarding stop.
      state.riding = true;
      state.boardedAt = fix.t;
    }
  }
  if (distBoard !== null && distBoard < 400) state.wasNearBoard = true;

  // Auto-board inference, speed-gated so walking beside the route
  // (a bus passing you) never reads as riding. Manual Boarded is
  // always available and wins immediately.
  if (!state.riding) {
    const speedOk = state.speedEma !== null && state.speedEma > 3;
    if (
      speedOk && proj.crossM < 400 &&
      ((state.wasNearBoard && distBoard !== null && distBoard > 500) ||
        (proj.alongM > 450 && proj.crossM < 280))
    ) {
      state.riding = true;
      state.boardedAt = fix.t;
      events.push({ type: "boarded", legIndex: state.legIndex, inferred: true });
    }
  }

  if (!state.riding) {
    state.phase = distBoard !== null && distBoard < 400 ? "waiting" : "toBoard";
    state.alongM = 0;
    state.stopsRemaining = Math.max(0, last - state.currentStopIndex);
    state.nextStop = leg.path[state.currentStopIndex + 1]?.name ?? null;
    state.routeDistAlight = proj.totalM;
    updateEta(state, leg, proj.totalM, state.stopsRemaining, fix.t, true);
    return false;
  }

  state.phase = "riding";
  state.alongM = proj.alongM;
  state.lastAlongM = proj.alongM;

  // Monotonic progress: the furthest stop the projection has
  // reached (within 40 m counts as reached). Off-corridor fixes
  // (cross-track beyond GPS accuracy + 650 m) don't advance it.
  const onCorridor = proj.crossM - (fix.accuracy ?? 0) <= 650;
  if (onCorridor) {
    let candidate = state.currentStopIndex;
    for (let i = candidate + 1; i <= last; i += 1) {
      if ((proj.cumM[i] ?? Number.POSITIVE_INFINITY) <= proj.alongM + 40) candidate = i;
      else break;
    }
    if (candidate > state.currentStopIndex) state.currentStopIndex = candidate;
  }

  state.minDistAlight = Math.min(state.minDistAlight, distAlight);
  const remainingAlongM = proj.totalM - proj.alongM;
  const routeDistAlight = proj.crossM > 400
    ? distAlight
    : Math.max(0, remainingAlongM);
  state.routeDistAlight = routeDistAlight;
  state.stopsRemaining = Math.max(0, last - state.currentStopIndex);
  state.nextStop = state.currentStopIndex < last
    ? (leg.path[state.currentStopIndex + 1]?.name ?? null)
    : null;
  state.expectedArrivalAt = fix.t +
    (Math.max(0, remainingAlongM) / typicalPaceMs(leg.kind)) * 1000;
  updateEta(
    state, leg, routeDistAlight, state.stopsRemaining, fix.t,
    remainingAlongM <= 700 || state.fired.ready,
  );

  const beyondM = proj.alongM - proj.totalM;
  const effectiveRemaining = remainingAlongM - (fix.accuracy ?? 0) * 0.4;
  const movedFromBoard = proj.alongM > 150 || distBoard === null || distBoard > 150;
  const jumped = afterDropout &&
    prevStopsRemaining !== null &&
    prevStopsRemaining - state.stopsRemaining >= 2;

  // Missed interchange tap: movement evidence advances the leg.
  // Strongest first — already travelling along the next vehicle leg.
  if (state.legIndex < legs.length - 1) {
    const later = onLaterLegCorridor(legs, state.legIndex, fix, state.speedEma);
    if (later !== null) {
      const from = state.legIndex;
      state.autoNote = `Auto-advanced past ${leg.alightName}`;
      events.push({
        type: "auto-advanced", legIndex: later, fromLegIndex: from,
        inferred: true, pastName: leg.alightName,
      });
      advanceToLeg(state, legs, later, fix.t, true);
      return true;
    }
    // Left the interchange corridor on foot (transferring), rather
    // than staying on the vehicle past the stop: distance from the
    // alighting stop growing while off the route's line.
    const leftCorridor = distAlight > 380 && proj.crossM > 260 &&
      distAlight > state.minDistAlight + 150;
    if (leftCorridor && (state.fired.getdown || state.currentStopIndex >= last || beyondM > 120)) {
      const from = state.legIndex;
      state.autoNote = `Auto-advanced past ${leg.alightName}`;
      events.push({
        type: "auto-advanced", legIndex: from + 1, fromLegIndex: from,
        inferred: true, pastName: leg.alightName,
      });
      advanceToLeg(state, legs, from + 1, fix.t, false);
      return true;
    }
  }

  const passedEvidence =
    (beyondM > 180 && proj.crossM < 500) ||
    (distAlight > 550 && state.minDistAlight < 480 &&
      distAlight > state.minDistAlight + 220 &&
      state.speedEma !== null && state.speedEma > 3);

  if (!state.fired.passed && passedEvidence && movedFromBoard) {
    // Fast-forward: a dropout that skipped the geofence lands here
    // directly from "4 stops to deboard" — inferred, not frozen.
    state.currentStopIndex = last;
    state.stopsRemaining = 0;
    state.fired = { ready: true, getdown: true, passed: true };
    events.push({
      type: "passed", legIndex: state.legIndex,
      inferred: jumped || afterDropout,
    });
  } else if (
    !state.fired.getdown && movedFromBoard &&
    (effectiveRemaining <= 260 || state.currentStopIndex >= last)
  ) {
    state.fired = { ...state.fired, ready: true, getdown: true };
    events.push({
      type: "getdown", legIndex: state.legIndex,
      inferred: jumped || afterDropout,
    });
  } else if (
    !state.fired.ready && movedFromBoard &&
    (state.currentStopIndex >= last - 1 || effectiveRemaining <= 700)
  ) {
    state.fired = { ...state.fired, ready: true };
    events.push({
      type: "ready", legIndex: state.legIndex,
      inferred: jumped || afterDropout,
    });
  }
  return false;
}

/** Feed one GPS fix. Returns alert/transition events to surface. */
export function applyFix(
  state: TrackerState,
  legs: TrackLeg[],
  fix: GpsFix,
): TrackerEvent[] {
  const events: TrackerEvent[] = [];
  if (state.finished || legs.length === 0) return events;
  const leg = legs[state.legIndex];
  if (!leg) return events;
  updateSpeed(state, leg, fix);
  // A fix may auto-advance through a walk into the next vehicle leg;
  // reprocess it there so later alerts arm (and can fire) at once.
  for (let hop = 0; hop < 4; hop += 1) {
    const current = legs[state.legIndex];
    if (!current) break;
    const reprocess = current.kind === "walk"
      ? processWalkLeg(state, legs, fix, events)
      : processVehicleLeg(state, legs, fix, events);
    if (!reprocess || state.finished) break;
  }
  state.lastFixAt = fix.t;
  if (state.note && state.note.startsWith("GPS away")) state.note = null;
  return events;
}

/** Elapsed-time fallback for a GPS blackout (tunnel/concourse):
    estimate progress at a conservative typical pace, capped before
    the alighting stop, so the card nudges forward instead of
    freezing. Never declares "passed" on time alone. */
export function applyElapsed(
  state: TrackerState,
  legs: TrackLeg[],
  now: number,
): TrackerEvent[] {
  const events: TrackerEvent[] = [];
  if (state.finished) return events;
  const leg = legs[state.legIndex];
  if (!leg || leg.kind === "walk" || !state.riding) return events;
  if (state.lastFixAt === null || now - state.lastFixAt < 30_000) return events;
  const last = leg.path.length - 1;
  if (last < 1) return events;
  const proj = projectOnPath(leg.path, leg.alightLat, leg.alightLon);
  const startAlong = state.lastAlongM ?? 0;
  const elapsedS = (now - state.lastFixAt) / 1000;
  const estimatedAlong = Math.min(
    startAlong + typicalPaceMs(leg.kind) * 0.85 * elapsedS,
    proj.totalM - 30,
  );
  if (estimatedAlong <= (state.alongM ?? 0)) return events;
  state.alongM = estimatedAlong;
  state.note = "GPS away — estimating from time";
  let candidate = state.currentStopIndex;
  for (let i = candidate + 1; i <= last; i += 1) {
    if ((proj.cumM[i] ?? Number.POSITIVE_INFINITY) <= estimatedAlong + 40) candidate = i;
    else break;
  }
  if (candidate > state.currentStopIndex) state.currentStopIndex = candidate;
  const remainingM = Math.max(0, proj.totalM - estimatedAlong);
  state.routeDistAlight = remainingM;
  state.stopsRemaining = Math.max(0, last - state.currentStopIndex);
  state.nextStop = state.currentStopIndex < last
    ? (leg.path[state.currentStopIndex + 1]?.name ?? null)
    : null;
  updateEta(state, leg, remainingM, state.stopsRemaining, now, remainingM <= 700);

  const overdue = state.expectedArrivalAt !== null &&
    now > state.expectedArrivalAt + 60_000;
  if (!state.fired.getdown && overdue && remainingM <= 60) {
    state.fired = { ...state.fired, ready: true, getdown: true };
    events.push({ type: "getdown", legIndex: state.legIndex, inferred: true });
  } else if (
    !state.fired.ready &&
    (state.currentStopIndex >= last - 1 || remainingM <= 700)
  ) {
    state.fired = { ...state.fired, ready: true };
    events.push({ type: "ready", legIndex: state.legIndex, inferred: true });
  }
  return events;
}

/* Manual controls: overrides/accelerators, never hard locks. */

export function manualBoarded(state: TrackerState, legs: TrackLeg[], now: number): void {
  const leg = legs[state.legIndex];
  if (!leg || leg.kind === "walk") return;
  state.riding = true;
  state.phase = "riding";
  state.boardedAt = now;
  state.initialized = true;
}

/** Deboarded tap: advance to the next leg, or finish. */
export function manualGotDown(
  state: TrackerState,
  legs: TrackLeg[],
  now: number,
): TrackerEvent[] {
  if (state.legIndex < legs.length - 1) {
    const from = state.legIndex;
    advanceToLeg(state, legs, from + 1, now, false);
    return [{ type: "walk-arrived", legIndex: from + 1, fromLegIndex: from }];
  }
  state.finished = true;
  return [];
}

/** "I'm there" on a walk leg. */
export function manualWalkArrived(
  state: TrackerState,
  legs: TrackLeg[],
  now: number,
): TrackerEvent[] {
  return manualGotDown(state, legs, now);
}

/** Metro manual station advance (GPS drops between stations). */
export function manualNextStation(
  state: TrackerState,
  legs: TrackLeg[],
  now: number,
): TrackerEvent[] {
  const leg = legs[state.legIndex];
  if (!leg || leg.kind === "walk") return [];
  const last = leg.path.length - 1;
  state.riding = true;
  state.phase = "riding";
  state.boardedAt = state.boardedAt ?? now;
  state.currentStopIndex = Math.min(last, state.currentStopIndex + 1);
  state.stopsRemaining = Math.max(0, last - state.currentStopIndex);
  state.nextStop = state.currentStopIndex < last
    ? (leg.path[state.currentStopIndex + 1]?.name ?? null)
    : null;
  const events: TrackerEvent[] = [];
  if (state.currentStopIndex >= last && !state.fired.getdown) {
    state.fired = { ...state.fired, ready: true, getdown: true };
    events.push({ type: "getdown", legIndex: state.legIndex });
  } else if (state.currentStopIndex >= last - 1 && !state.fired.ready) {
    state.fired = { ...state.fired, ready: true };
    events.push({ type: "ready", legIndex: state.legIndex });
  }
  return events;
}
