/* Messy-trip simulation: synthetic GPS traces driven through the
   OLD point-triggered tracker (replicated from the pre-fix code)
   and the NEW progress-based tracker in src/ride-tracking.ts,
   side by side. Run: bun scripts/simulate-ride-tracking.ts
   Exits non-zero if any new-tracker assertion fails. */
import {
  applyElapsed, applyFix, createTracker, haversineM, knownWalkM,
  roadWalkM, supportsVibration,
  type GpsFix, type TrackLeg, type TrackStop, type TrackerEvent,
} from "../src/ride-tracking";

/* ---------- trace helpers: straight-ish routes in metres ---------- */
const BASE = { lat: 17.44, lon: 78.49 };
function at(xM: number, yM: number): { lat: number; lon: number } {
  return {
    lat: BASE.lat + yM / 110_540,
    lon: BASE.lon + xM / (111_320 * Math.cos((BASE.lat * Math.PI) / 180)),
  };
}
function stop(name: string, x: number, y: number): TrackStop {
  return { name, ...at(x, y) };
}
function fix(x: number, y: number, t: number, speed: number | null = 6, accuracy = 15): GpsFix {
  return { ...at(x, y), accuracy, speed, t };
}
function vehicleLeg(
  kind: "bus" | "metro", stops: TrackStop[],
): TrackLeg {
  const first = stops[0]!;
  const lastStop = stops[stops.length - 1]!;
  return {
    kind, boardName: first.name, alightName: lastStop.name,
    boardLat: first.lat, boardLon: first.lon,
    alightLat: lastStop.lat, alightLon: lastStop.lon,
    path: stops,
  };
}
function walkLeg(from: TrackStop, to: TrackStop, walkM: number): TrackLeg {
  return {
    kind: "walk", boardName: from.name, alightName: to.name,
    boardLat: from.lat, boardLon: from.lon,
    alightLat: to.lat, alightLon: to.lon,
    path: [from, to], walkM, walkMin: Math.round(walkM / 72),
  };
}

/* ---------- OLD tracker, replicated from the pre-fix logic ----------
   passedIndex advances only within 190 m of a stop; passed alert
   needs a closest approach <480 m then >550 m at speed; legs are
   gated on a manual Deboarded tap; walk legs do not exist (the
   next vehicle leg is tracked during the transfer walk); ETA uses
   the lightly-smoothed speed directly. */
class OldTracker {
  legIndex = 0;
  passedIndex: number | null = null;
  riding = false;
  fired = { ready: false, getdown: false, passed: false };
  minDistAlight = Number.POSITIVE_INFINITY;
  alerts: string[] = [];
  smoothedSpeed: number | null = null;
  wasNearBoard = false;
  constructor(private legs: TrackLeg[], private onBus = false) {
    this.riding = onBus;
  }
  get leg(): TrackLeg { return this.legs[this.legIndex]!; }
  get stopsRemaining(): number {
    return Math.max(0, this.leg.path.length - 1 - (this.passedIndex ?? 0));
  }
  etaMin(remainingM: number): number {
    const typical = this.leg.kind === "metro" ? 8.9 : 4.17;
    const moving = this.smoothedSpeed !== null && this.smoothedSpeed >= 2.5;
    const pace = moving
      ? Math.min(this.smoothedSpeed ?? typical, 10) * 0.75 + typical * 0.25
      : typical;
    return Math.max(1, Math.round(remainingM / pace / 60 + this.stopsRemaining * 0.15));
  }
  apply(f: GpsFix): void {
    const leg = this.leg;
    const last = leg.path.length - 1;
    if (f.speed !== null) {
      const prev = this.smoothedSpeed;
      this.smoothedSpeed = prev === null ? f.speed : prev + (f.speed - prev) * 0.45;
    }
    const distAlight = haversineM(f.lat, f.lon, leg.alightLat, leg.alightLon);
    const distBoard = leg.boardLat !== null && leg.boardLon !== null
      ? haversineM(f.lat, f.lon, leg.boardLat, leg.boardLon) : null;
    let nearest = 0;
    let nearestDist = Number.POSITIVE_INFINITY;
    leg.path.forEach((s, i) => {
      const d = haversineM(f.lat, f.lon, s.lat, s.lon);
      if (d < nearestDist) { nearestDist = d; nearest = i; }
    });
    if (this.passedIndex === null) {
      this.passedIndex = this.onBus
        ? (nearestDist < 300 ? nearest : Math.max(0, nearest - 1))
        : 0;
    }
    if (distBoard !== null && distBoard < 400) this.wasNearBoard = true;
    if (!this.riding) {
      if (this.wasNearBoard && distBoard !== null && distBoard > 450) this.riding = true;
      else if (nearest >= 1 && nearestDist < 250 && (distBoard === null || distBoard > 800)) {
        this.riding = true;
        this.passedIndex = Math.max(this.passedIndex ?? 0, nearest);
      }
    }
    if (!this.riding) return;
    leg.path.forEach((s, i) => {
      if (i > (this.passedIndex ?? 0) && haversineM(f.lat, f.lon, s.lat, s.lon) < 190) {
        this.passedIndex = i;
      }
    });
    this.minDistAlight = Math.min(this.minDistAlight, distAlight);
    const passed = this.passedIndex ?? 0;
    const effectiveDist = Math.max(0, distAlight - (f.accuracy ?? 0) * 0.4);
    if (!this.fired.passed && distAlight > 550 && this.minDistAlight < 480 &&
        distAlight > this.minDistAlight + 220 && (f.speed ?? 0) > 3) {
      this.fired = { ready: true, getdown: true, passed: true };
      this.alerts.push(`passed ${leg.alightName}`);
    } else if (!this.fired.getdown && effectiveDist <= 260) {
      this.fired = { ...this.fired, getdown: true, ready: true };
      this.alerts.push(`getdown ${leg.alightName}`);
    } else if (!this.fired.ready &&
               ((last >= 2 && passed >= last - 1) || effectiveDist <= 700)) {
      this.fired = { ...this.fired, ready: true };
      this.alerts.push(`ready ${leg.alightName}`);
    }
  }
}

/* ---------- reporting ---------- */
let failures = 0;
function check(label: string, ok: boolean, detail: string): void {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label} — ${detail}`);
  if (!ok) failures += 1;
}
function eventText(events: TrackerEvent[]): string {
  return events.map((e) =>
    `${e.type}${e.pastName ? ` past ${e.pastName}` : ""}${e.inferred ? " (inferred)" : ""}`,
  ).join(", ") || "none";
}

/* ===== Trace 1: dropout across the alighting stop ===== */
console.log("\nTrace 1 — GPS dropout across your stop (bus, 8 stops)");
{
  const stops = Array.from({ length: 8 }, (_, i) => stop(`S${i}`, i * 600, 0));
  const legs = [vehicleLeg("bus", stops)];
  // Ride to S3 (4 stops to deboard), dropout, return 500 m past S7.
  const trace: GpsFix[] = [
    fix(0, 0, 0), fix(600, 0, 60_000), fix(1200, 0, 120_000),
    fix(1800, 0, 180_000),
    // --- 6 minutes of pocket/concourse blackout ---
    fix(4700, 0, 540_000), fix(5000, 0, 570_000),
  ];
  const old = new OldTracker(legs, true);
  trace.forEach((f) => old.apply(f));
  console.log(`  BEFORE: alerts=[${old.alerts.join(", ") || "none"}] card stuck at "${old.stopsRemaining} stops to deboard"`);
  const state = createTracker(legs, { mode: "onBus", now: 0 });
  const events = trace.flatMap((f) => applyFix(state, legs, f));
  console.log(`  AFTER:  events=[${eventText(events)}] stopsRemaining=${state.stopsRemaining} currentStopIndex=${state.currentStopIndex}`);
  check("fast-forward after dropout", events.some((e) => e.type === "passed" && e.inferred),
    "passed fires inferred when GPS returns past the stop");
  check("card catches up", state.stopsRemaining === 0, "no longer frozen at 4 stops");
}

/* ===== Trace 2: missed interchange tap at Ameerpet ===== */
console.log("\nTrace 2 — missed Deboarded tap, Ameerpet Red -> Blue to Nagole");
{
  const red = ["Miyapur", "JNTU", "KPHB", "Ameerpet"].map((n, i) => stop(n, i * 900, 0));
  const blue = ["Ameerpet", "Begumpet", "Paradise", "Rasoolpura", "Nagole"]
    .map((n, i) => stop(n, 2700, i * 900));
  const platform: TrackLeg = {
    kind: "walk", boardName: "Ameerpet", alightName: "Blue line platform",
    boardLat: red[3]!.lat, boardLon: red[3]!.lon,
    alightLat: red[3]!.lat, alightLon: red[3]!.lon,
    path: [red[3]!, red[3]!], walkM: null, walkMin: 4,
  };
  const legsNew = [vehicleLeg("metro", red), platform, vehicleLeg("metro", blue)];
  const legsOld = [vehicleLeg("metro", red), vehicleLeg("metro", blue)];
  const trace: GpsFix[] = [
    fix(0, 0, 0, 9), fix(450, 0, 25_000, 9), fix(900, 0, 50_000, 9),
    fix(1350, 0, 75_000, 9), fix(1800, 0, 100_000, 9),
    fix(2250, 0, 125_000, 9), fix(2700, 0, 150_000, 0), // Ameerpet, NO tap
    fix(2720, 120, 210_000, 1.2),           // platform walk
    fix(2700, 450, 240_000, 9), fix(2700, 900, 265_000, 9),   // Begumpet
    fix(2700, 1350, 290_000, 9), fix(2700, 1800, 315_000, 9), // Paradise
    fix(2700, 2250, 340_000, 9), fix(2700, 2700, 365_000, 9), // Rasoolpura
    fix(2700, 3150, 390_000, 9), fix(2700, 3600, 415_000, 0), // Nagole
  ];
  const old = new OldTracker(legsOld, true);
  trace.forEach((f) => old.apply(f));
  console.log(`  BEFORE: alerts=[${old.alerts.join(", ") || "none"}] still on leg ${old.legIndex} (Nagole alert never armed)`);
  const state = createTracker(legsNew, { mode: "onBus", now: 0 });
  const events = trace.flatMap((f) => applyFix(state, legsNew, f));
  console.log(`  AFTER:  events=[${eventText(events)}] leg=${state.legIndex} autoNote="${state.autoNote}"`);
  check("auto-advance past interchange", events.some((e) => e.type === "auto-advanced"),
    "leg advances on next-corridor movement, no tap needed");
  check("later alerts stay armed",
    events.some((e) => e.type === "ready" && e.legIndex === 2) &&
    events.some((e) => e.type === "getdown" && e.legIndex === 2),
    "Nagole ready + get-down both fire");
}

/* ===== Trace 3: transfer walk must never show "riding" ===== */
console.log("\nTrace 3 — transfer walk Secunderabad -> Secunderabad West (703 m straight)");
{
  const busStops = [stop("Vayupuri", -3000, 0), stop("Secunderabad", 0, 0)];
  const west = stop("Secunderabad West", 703, 0);
  const metroStops = [west, stop("Gandhi Hospital", 703, 1200), stop("MG Bus Station", 703, 2400)];
  const legsNew = [
    vehicleLeg("bus", busStops),
    walkLeg(busStops[1]!, west, knownWalkM("Secunderabad", "Secunderabad West") ?? 878),
    vehicleLeg("metro", metroStops),
  ];
  const legsOld = [vehicleLeg("bus", busStops), vehicleLeg("metro", metroStops)];
  // Walk east; a bus passes beside the walker and GPS speed spikes.
  const walkTrace: GpsFix[] = [
    fix(100, 0, 0, 1.4), fix(300, 0, 120_000, 6.5), fix(500, 0, 240_000, 6.0),
    fix(690, 0, 360_000, 1.2),
  ];
  const old = new OldTracker(legsOld, true);
  old.legIndex = 1; // after a Deboarded tap, old code tracked the metro leg during the walk
  old.passedIndex = 0;
  old.riding = false;
  old.wasNearBoard = true; // old gotDown() set this, so the walk read as riding
  walkTrace.forEach((f) => old.apply(f));
  console.log(`  BEFORE: during the walk, metro leg riding=${old.riding} (false "riding" telemetry)`);
  const state = createTracker(legsNew, { legIndex: 1, now: 0 });
  const phases: string[] = [];
  const events: TrackerEvent[] = [];
  walkTrace.forEach((f) => {
    events.push(...applyFix(state, legsNew, f));
    phases.push(state.phase);
  });
  console.log(`  AFTER:  phases=[${phases.join(", ")}] events=[${eventText(events)}] walk shown ${legsNew[1]!.walkM} m / ~${legsNew[1]!.walkMin} min`);
  check("walk never riding", phases.slice(0, 3).every((p) => p === "walking"),
    "speed spikes cannot promote a walk leg");
  check("walk arrival advances", events.some((e) => e.type === "walk-arrived") && state.legIndex === 2,
    "reaching Secunderabad West arms the metro leg");
  check("honest walk distance", legsNew[1]!.walkM === 878,
    `703 m straight-line shown as ~878 m (road factor ${roadWalkM(703)} m generic)`);
}

/* ===== Trace 4: ETA swing under speed spikes ===== */
console.log("\nTrace 4 — ETA stability (speed 8 -> 1 -> 8 m/s, fixes every 5 s)");
{
  const stops = Array.from({ length: 9 }, (_, i) => stop(`E${i}`, i * 500, 0));
  const legs = [vehicleLeg("bus", stops)];
  const speeds = [8, 8, 1, 1, 1, 8, 8, 1, 8, 8];
  const old = new OldTracker(legs, true);
  const state = createTracker(legs, { mode: "onBus", now: 0 });
  const oldEtas: number[] = [];
  const newEtas: number[] = [];
  let x = 0;
  speeds.forEach((speed, i) => {
    const f = fix(x, 0, i * 5000, speed);
    old.apply(f);
    oldEtas.push(old.etaMin(4000 - x));
    applyFix(state, legs, f);
    newEtas.push(state.etaMin ?? -1);
    x += speed * 5;
  });
  const swing = (a: number[]) => Math.max(...a) - Math.min(...a);
  console.log(`  BEFORE: ETA ${oldEtas.join(" -> ")} (swing ${swing(oldEtas)} min)`);
  console.log(`  AFTER:  ETA ${newEtas.join(" -> ")} (swing ${swing(newEtas)} min)`);
  check("ETA hysteresis", swing(newEtas) <= 3 && swing(newEtas) < swing(oldEtas) / 2,
    "EMA + blend + 15 s/100 m cadence + 2 min clamp holds the displayed minute");
}

/* ===== Trace 5: elapsed fallback in a metro blackout ===== */
console.log("\nTrace 5 — short metro hop, GPS blackout after boarding");
{
  const stops = ["A", "B", "C", "D"].map((n, i) => stop(n, i * 1000, 0));
  const legs = [vehicleLeg("metro", stops)];
  const state = createTracker(legs, { mode: "onBus", now: 0 });
  applyFix(state, legs, fix(0, 0, 0, 0));
  const events: TrackerEvent[] = [];
  for (let t = 30_000; t <= 360_000; t += 30_000) {
    events.push(...applyElapsed(state, legs, t));
  }
  console.log(`  AFTER:  events=[${eventText(events)}] currentStopIndex=${state.currentStopIndex} stopsRemaining=${state.stopsRemaining} note="${state.note}"`);
  check("elapsed nudges the card", state.currentStopIndex >= 2 && state.stopsRemaining !== null && state.stopsRemaining <= 1,
    "station count advances on time alone during the blackout");
  check("no false passed on time alone", !events.some((e) => e.type === "passed"),
    "passed still needs GPS evidence");
}

/* ===== Trace 6: monotonic index under noisy GPS ===== */
console.log("\nTrace 6 — noisy GPS jittering back across a stop boundary");
{
  const stops = Array.from({ length: 6 }, (_, i) => stop(`N${i}`, i * 600, 0));
  const legs = [vehicleLeg("bus", stops)];
  const state = createTracker(legs, { mode: "onBus", now: 0 });
  const indices: number[] = [];
  [0, 650, 500, 1250, 900, 700, 1300].forEach((x, i) => {
    applyFix(state, legs, fix(x, 30, i * 20_000, 5, 60));
    indices.push(state.currentStopIndex);
  });
  const monotonic = indices.every((v, i) => i === 0 || v >= indices[i - 1]!);
  console.log(`  AFTER:  currentStopIndex ${indices.join(" -> ")}`);
  check("monotonic advancement", monotonic, "index never goes backward");
}

/* ===== Trace 7: walk distances + iOS vibration honesty ===== */
console.log("\nTrace 7 — road-factor walks and vibration support");
{
  console.log(`  703 m straight -> ${roadWalkM(703)} m generic, ${knownWalkM("Secunderabad", "Secunderabad West")} m known pair`);
  console.log(`  JBS Parade Ground <-> Parade Ground -> ${knownWalkM("JBS Parade Ground", "Parade Ground")} m (635 m straight)`);
  check("road factor", roadWalkM(703) >= 878 && knownWalkM("JBS Parade Ground", "Parade Ground") === 794,
    "1.25x applied, interchange pairs precomputed");
  check("iOS vibration detection",
    supportsVibration({}) === false && supportsVibration({ vibrate: () => true }) === true,
    "no vibrate API -> Ring + banner are the pocket channel, UI says so");
}

console.log(failures === 0 ? "\nAll simulation checks passed." : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
