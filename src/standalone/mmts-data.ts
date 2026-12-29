// Hyderabad MMTS — SEPARATE TRACK (backup mode only).
//
// This module is deliberately isolated from the bus/metro planner:
// MMTS only enters a journey when the rider explicitly turns on
// "Include MMTS" (default OFF), and even then it carries a heavy
// uncertainty penalty in ranking (see MMTS_UNCERTAINTY_PENALTY_MIN
// in actions.ts). It is NOT part of the scheduled bus/metro pushes;
// it is developed alongside, to be perfected with real-world
// testing in Hyderabad before any deploy decision. Files in this
// track: server/src/mmts-data.ts (this file) plus the MMTS-marked
// sections of actions.ts / App.tsx. Standalone copies live at
// src/standalone/mmts-data.ts — keep them flagged separate when
// syncing, never folded into a bus/metro push snapshot.
//
// Why backup-only: MMTS shares tracks with mainline express and
// freight trains, so services are regularly held 20-30+ minutes or
// cancelled, and gaps stretch 15-40+ minutes. It is never presented
// as turn-up-and-go: scheduled departure windows only, with the
// warning "Scheduled only · frequent 20-30 min delays · confirm on
// NTES/station board" on every MMTS option.
//
// Data (bundled offline, best available 29 Dec 2026):
// - Station order/codes for the three core corridors cross-checked
//   against the Falaknuma-Lingampalli route list
//   (https://en.wikipedia.org/wiki/Falaknuma%E2%80%93Lingampalli_route)
//   and the corridor station lists at
//   https://www.trainhelp.in/hyderabad-mmts-local-train-time-table/
// - Station coordinates: OpenStreetMap railway=station/halt nodes
//   in the Hyderabad bbox, fetched 29 Dec 2026 via Overpass
//   (OSM data 2026-12-29T17:51:18Z, ODbL). Coordinates are station
//   nodes, not entrances — approach roads are unverified, which is
//   exactly why walk caps are tight and long approaches are flagged
//   "awkward walk / limited feeder access".
// - Timetable: termini departure/arrival per train from the same
//   trainhelp.in compilation (accessed 29 Dec 2026). It is NOT an
//   official South Central Railway feed, and spot checks against
//   erail.in disagreed for some trains (e.g. 47175), so times are
//   shown as scheduled windows and labelled confirm-on-NTES.
//   Intermediate-station times are interpolated by distance along
//   the corridor between the scheduled termini times — a window,
//   never a precise promise. Sunday/holiday cancellations are not
//   in this data. The Hyderabad-Falaknuma corridor lists only a
//   handful of direct trains in the source; that sparseness is
//   shown honestly rather than filled in.
// - NOT included yet: Medchal and Umdanagar extension services
//   (no verified timetable bundled), first-class fares, season
//   tickets. Fare shown is the rider-facing second-class range
//   ₹5-₹11; the source confirms fares from around ₹5.

export interface MmtsStation {
  name: string;
  code: string;
  lat: number;
  lon: number;
  aliases?: string[];
  /** True only for the manual interchange links (Secunderabad,
   *  Begumpet, Kacheguda): known painless bus/metro transfers with
   *  an explicit road-factored walk + entrance hint. Every other
   *  station is walk-in only within the tight cap — no planner-
   *  invented feeder links behind railway walls. */
  goodAccess?: boolean;
}

const STATIONS: Record<string, MmtsStation> = {
  LPI: { name: "Lingampalli", code: "LPI", lat: 17.4831225, lon: 78.3177732, aliases: ["Lingampally"] },
  CDNR: { name: "Chandanagar", code: "CDNR", lat: 17.4872976, lon: 78.3322142, aliases: ["Chanda Nagar"] },
  HFZ: { name: "Hafeezpet", code: "HFZ", lat: 17.4823997, lon: 78.3630141 },
  HTCY: { name: "Hi-Tech City", code: "HTCY", lat: 17.4698143, lon: 78.3853779, aliases: ["Hitech City MMTS"] },
  BRBD: { name: "Borabanda", code: "BRBD", lat: 17.4590687, lon: 78.4078664, aliases: ["Borbanda"] },
  BTNR: { name: "Bharat Nagar", code: "BTNR", lat: 17.4626026, lon: 78.4301562, aliases: ["Bharatnagar"] },
  FNB: { name: "Fateh Nagar", code: "FNB", lat: 17.4562011, lon: 78.4499241, aliases: ["Fatehnagar"] },
  NCHS: { name: "Nature Cure Hospital", code: "NCHS", lat: 17.4456571, lon: 78.4521487, aliases: ["Nature Cure"] },
  BMT: { name: "Begumpet", code: "BMT", lat: 17.4386951, lon: 78.4580969, goodAccess: true },
  SJVP: { name: "Sanjeevaiah Park", code: "SJVP", lat: 17.4356998, lon: 78.4764022 },
  JET: { name: "James Street", code: "JET", lat: 17.4329515, lon: 78.4873218 },
  SC: { name: "Secunderabad", code: "SC", lat: 17.4338591, lon: 78.502051, aliases: ["Secunderabad Junction"], goodAccess: true },
  STPD: { name: "Sitaphalmandi", code: "STPD", lat: 17.4272947, lon: 78.5207231, aliases: ["Sitafalmandi"] },
  ATC: { name: "Arts College", code: "ATC", lat: 17.417977, lon: 78.5200383 },
  JOO: { name: "Jamai Osmania", code: "JOO", lat: 17.4116226, lon: 78.5181614, aliases: ["Jamia Osmania"] },
  VAR: { name: "Vidyanagar", code: "VAR", lat: 17.4018362, lon: 78.5108121, aliases: ["Vidya Nagar"] },
  KCG: { name: "Kacheguda", code: "KCG", lat: 17.389311, lon: 78.4992403, aliases: ["Kachiguda"], goodAccess: true },
  MXT: { name: "Malakpet", code: "MXT", lat: 17.3765035, lon: 78.4948263 },
  DQR: { name: "Dabirpura", code: "DQR", lat: 17.3665277, lon: 78.4901244 },
  YKA: { name: "Yakutpura", code: "YKA", lat: 17.3600834, lon: 78.4921942 },
  HPG: { name: "Huppuguda", code: "HPG", lat: 17.3415227, lon: 78.4825047 },
  FM: { name: "Falaknuma", code: "FM", lat: 17.3326604, lon: 78.4751984 },
  HYB: { name: "Hyderabad Deccan", code: "HYB", lat: 17.3924223, lon: 78.4675956, aliases: ["Hyderabad Nampally", "Nampally MMTS"] },
  LKPL: { name: "Lakdi-ka-pul", code: "LKPL", lat: 17.4038328, lon: 78.4635019, aliases: ["Lakdikapul"] },
  KQD: { name: "Khairatabad", code: "KQD", lat: 17.4129744, lon: 78.4610582 },
  NLRD: { name: "Necklace Road", code: "NLRD", lat: 17.4233355, lon: 78.4631857 },
};

export const MMTS_STATIONS: MmtsStation[] = Object.values(STATIONS);

/** Stations where changing between MMTS and bus/metro is a known,
 *  painless transfer — explicit walk hints are shown for these and
 *  the bus-transfer walk cap is relaxed to the metro cap. Every
 *  other station keeps the tight cap: half of them have no decent
 *  footpath or feeder, and nobody should be stranded behind a
 *  railway wall on a planner's say-so. Hints are approach guidance,
 *  not surveyed entrance directions — real-world verification in
 *  Hyderabad is still pending (separate track). */
export const MMTS_PAINLESS_TRANSFERS: Record<string, string> = {
  SC: "Use main entrance / forecourt side.",
  BMT: "Metro station is a short walk from the station entrance.",
  KCG: "City bus stops are outside the main entrance.",
};

export interface MmtsTrain {
  no: string;
  /** Scheduled departure from the corridor terminus, minutes since midnight. */
  depMin: number;
  /** Scheduled arrival at the far terminus, minutes since midnight. */
  arrMin: number;
}

export interface MmtsCorridor {
  id: string;
  name: string;
  /** Station codes in order, first terminus to last. */
  codes: string[];
  /** Trains first-terminus -> last-terminus. */
  forward: MmtsTrain[];
  /** Trains last-terminus -> first-terminus. */
  reverse: MmtsTrain[];
}

function t(hhmm: string): number {
  const [h = "0", m = "0"] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
}
function trains(rows: [string, string, string][]): MmtsTrain[] {
  return rows.map(([no, dep, arr]) => ({ no, depMin: t(dep), arrMin: t(arr) }));
}

export const MMTS_CORRIDORS: MmtsCorridor[] = [
  {
    id: "LF",
    name: "Lingampalli – Falaknuma",
    codes: ["LPI", "CDNR", "HFZ", "HTCY", "BRBD", "BTNR", "FNB", "NCHS", "BMT", "SJVP", "JET", "SC", "STPD", "ATC", "JOO", "VAR", "KCG", "MXT", "DQR", "YKA", "HPG", "FM"],
    forward: trains([
      ["47171", "04:25", "05:42"], ["47173", "05:55", "07:12"],
      ["47213", "06:30", "07:50"], ["47174", "07:05", "08:30"],
      ["47175", "07:45", "09:02"], ["47176", "08:23", "09:42"],
      ["47177", "09:00", "10:27"], ["47178", "09:25", "10:42"],
      ["47212", "10:05", "11:25"], ["47179", "10:45", "12:02"],
      ["47189", "11:30", "12:53"], ["47180", "12:00", "13:17"],
      ["47181", "12:40", "14:00"], ["47215", "13:10", "14:30"],
      ["47182", "13:20", "14:40"], ["47183", "14:30", "15:52"],
      ["47184", "14:50", "16:06"], ["47185", "15:45", "17:02"],
      ["47217", "16:08", "17:28"], ["47186", "16:25", "17:42"],
      ["47187", "17:05", "18:30"], ["47210", "17:35", "18:52"],
      ["47188", "18:10", "19:37"], ["47190", "18:35", "20:00"],
      ["47191", "19:15", "20:37"], ["47219", "19:38", "20:55"],
      ["47192", "20:20", "21:37"], ["47193", "20:45", "22:07"],
      ["47159", "21:10", "22:40"], ["47194", "21:45", "23:15"],
    ]),
    reverse: trains([
      ["47149", "04:25", "05:47"], ["47150", "05:30", "06:47"],
      ["47151", "05:50", "07:12"], ["47153", "06:45", "08:15"],
      ["47152", "07:30", "08:45"], ["47154", "07:50", "09:07"],
      ["47211", "08:30", "09:50"], ["47155", "09:12", "10:35"],
      ["47165", "10:02", "11:20"], ["47156", "10:35", "11:52"],
      ["47157", "10:55", "12:20"], ["47198", "11:20", "12:50"],
      ["47214", "11:35", "13:00"], ["47158", "12:10", "13:30"],
      ["47169", "13:02", "14:25"], ["47160", "13:25", "14:42"],
      ["47216", "14:40", "16:00"], ["47161", "15:15", "16:35"],
      ["47162", "16:14", "17:35"], ["47163", "16:55", "18:12"],
      ["47164", "17:38", "19:03"], ["47218", "18:00", "19:25"],
      ["47166", "18:48", "20:10"], ["47207", "19:10", "20:30"],
      ["47167", "19:45", "21:05"], ["47203", "20:45", "22:10"],
      ["47220", "21:05", "22:50"], ["47170", "21:45", "23:10"],
    ]),
  },
  {
    id: "HL",
    name: "Hyderabad Deccan – Lingampalli",
    codes: ["HYB", "LKPL", "KQD", "NLRD", "BMT", "NCHS", "FNB", "BTNR", "BRBD", "HTCY", "HFZ", "CDNR", "LPI"],
    forward: trains([
      ["47100", "04:40", "05:25"], ["47101", "05:40", "06:25"],
      ["47102", "06:30", "07:18"], ["47103", "07:00", "07:50"],
      ["47104", "07:46", "08:31"], ["47105", "08:26", "09:11"],
      ["47106", "09:00", "09:45"], ["47107", "09:36", "10:21"],
      ["47108", "10:12", "10:57"], ["47109", "10:55", "11:40"],
      ["47110", "11:22", "12:07"], ["47111", "12:00", "12:55"],
      ["47112", "13:25", "14:10"], ["47113", "14:20", "15:05"],
      ["47114", "15:11", "15:56"], ["47115", "15:45", "16:30"],
      ["47116", "16:10", "17:05"], ["47117", "17:10", "17:55"],
      ["47118", "17:40", "18:25"], ["47119", "18:08", "18:53"],
      ["47120", "18:57", "19:45"], ["47121", "19:35", "20:20"],
      ["47122", "20:00", "20:50"], ["47123", "20:53", "21:38"],
      ["47124", "21:50", "22:35"], ["47125", "22:15", "23:00"],
    ]),
    reverse: trains([
      ["47126", "05:25", "06:10"], ["47127", "05:50", "06:40"],
      ["47128", "06:38", "07:30"], ["47129", "07:20", "08:05"],
      ["47130", "08:00", "08:50"], ["47131", "08:43", "09:28"],
      ["47132", "09:19", "10:04"], ["47133", "09:55", "10:45"],
      ["47134", "10:29", "11:14"], ["47135", "11:05", "11:52"],
      ["47136", "11:48", "12:33"], ["47137", "12:30", "13:15"],
      ["47138", "13:05", "13:55"], ["47139", "15:00", "15:45"],
      ["47140", "16:13", "16:58"], ["47141", "17:15", "18:00"],
      ["47142", "18:09", "18:54"], ["47143", "18:40", "19:25"],
      ["47144", "19:01", "19:46"], ["47145", "19:55", "20:45"],
      ["47146", "21:00", "21:45"], ["47147", "21:55", "22:40"],
      ["47148", "22:45", "23:30"],
    ]),
  },
  {
    id: "HF",
    name: "Hyderabad Deccan – Falaknuma",
    codes: ["HYB", "LKPL", "KQD", "NLRD", "SJVP", "JET", "SC", "STPD", "ATC", "JOO", "VAR", "KCG", "MXT", "DQR", "YKA", "HPG", "FM"],
    // Only these direct trains are listed in the source compilation;
    // the sparseness is real in the data we have and is shown as-is.
    forward: trains([
      ["47206", "05:48", "06:55"], ["47208", "10:05", "11:12"],
      ["47209", "12:41", "13:48"],
    ]),
    reverse: trains([
      ["47197", "08:40", "09:50"], ["47199", "13:56", "15:03"],
      ["47200", "14:15", "15:35"], ["47201", "16:00", "17:05"],
      ["47202", "20:10", "21:15"],
    ]),
  },
];

export function mmtsStation(code: string): MmtsStation {
  return STATIONS[code] as MmtsStation;
}

export function normalizeMmtsName(q: string): string {
  return q
    .toLowerCase()
    .replace(/\bmmts\b/g, " ")
    .replace(/\bstation\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** Names that must never resolve to the MMTS station on a bare typed
 *  query, because the same name means a metro/bus place somewhere
 *  materially different (Hi-Tech City metro is ~2.4 km from the
 *  MMTS station; "Secunderabad" the bus area is ~800 m from the
 *  station). Picking the MMTS entry from autocomplete still lands
 *  on the exact station coordinates. */
const AMBIGUOUS_BARE_NAMES = new Set(["hi tech city", "hitech city", "secunderabad"]);

/** Exact MMTS station match (name, alias or code), or null. Only
 *  consulted when the rider has turned MMTS on. */
export function findMmtsStation(query: string): MmtsStation | null {
  const q = normalizeMmtsName(query);
  if (!q || AMBIGUOUS_BARE_NAMES.has(q)) return null;
  for (const station of MMTS_STATIONS) {
    if (normalizeMmtsName(station.name) === q) return station;
    if (station.code.toLowerCase() === q) return station;
    for (const alias of station.aliases ?? []) {
      if (normalizeMmtsName(alias) === q) return station;
    }
  }
  return null;
}

/** Stations matching a search fragment, best first. Only consulted
 *  when the rider has turned MMTS on. */
export function searchMmtsStations(query: string): MmtsStation[] {
  const q = normalizeMmtsName(query);
  if (q.length < 2) return [];
  const scored: { station: MmtsStation; score: number }[] = [];
  for (const station of MMTS_STATIONS) {
    let best = -1;
    for (const name of [station.name, ...(station.aliases ?? [])]) {
      const n = normalizeMmtsName(name);
      const score = n === q ? 100 : n.startsWith(q) ? 80 : n.includes(q) ? 50 : -1;
      if (score > best) best = score;
    }
    if (best >= 0) scored.push({ station, score: best });
  }
  return scored.sort((a, b) => b.score - a.score).map((s) => s.station);
}

export function mmtsHaversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6_371_000;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const x = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

export function mmtsStationsNear(
  lat: number,
  lon: number,
  radiusM: number,
): { station: MmtsStation; distM: number }[] {
  return MMTS_STATIONS
    .map((station) => ({ station, distM: mmtsHaversineM(lat, lon, station.lat, station.lon) }))
    .filter((s) => s.distM <= radiusM)
    .sort((a, b) => a.distM - b.distM);
}

export interface MmtsRide {
  corridor: MmtsCorridor;
  board: MmtsStation;
  alight: MmtsStation;
  towards: string;
  stops: number;
  path: { name: string; lat: number; lon: number }[];
  /** Trains in ride direction, each with scheduled board/alight
   *  minutes interpolated by distance (exact at the termini). */
  trains: { no: string; boardMin: number; alightMin: number; rideMin: number }[];
  firstBoardMin: number;
  lastBoardMin: number;
}

/** A direct MMTS ride between two stations on one corridor, or
 *  null. No MMTS-to-MMTS changes are modelled in backup mode: one
 *  deliberate train, or it is not offered. */
export function mmtsRide(boardCode: string, alightCode: string): MmtsRide | null {
  if (boardCode === alightCode) return null;
  let best: MmtsRide | null = null;
  for (const corridor of MMTS_CORRIDORS) {
    const bi = corridor.codes.indexOf(boardCode);
    const ai = corridor.codes.indexOf(alightCode);
    if (bi < 0 || ai < 0 || bi === ai) continue;
    const forward = ai > bi;
    const step = forward ? 1 : -1;
    const codes: string[] = [];
    for (let i = bi; ; i += step) {
      codes.push(corridor.codes[i] as string);
      if (i === ai) break;
    }
    const path = codes.map((code) => {
      const s = mmtsStation(code);
      return { name: s.name, lat: s.lat, lon: s.lon };
    });
    // Cumulative distance along the whole corridor, so a train's
    // scheduled termini times interpolate to this boarding station
    // by where it sits along the run.
    const corridorStations = corridor.codes.map(mmtsStation);
    const cum: number[] = [0];
    for (let i = 1; i < corridorStations.length; i++) {
      const a = corridorStations[i - 1] as MmtsStation;
      const b = corridorStations[i] as MmtsStation;
      cum.push((cum[i - 1] ?? 0) + mmtsHaversineM(a.lat, a.lon, b.lat, b.lon));
    }
    const totalM = cum[cum.length - 1] ?? 1;
    const frac = (idx: number) => {
      const fromOriginM = forward ? (cum[idx] ?? 0) : totalM - (cum[idx] ?? 0);
      return totalM > 0 ? fromOriginM / totalM : 0;
    };
    const boardFrac = frac(bi);
    const alightFrac = frac(ai);
    const source = forward ? corridor.forward : corridor.reverse;
    const rideTrains = source.map((train) => {
      const span = train.arrMin - train.depMin;
      const boardMin = Math.round(train.depMin + span * boardFrac);
      const alightMin = Math.round(train.depMin + span * alightFrac);
      return { no: train.no, boardMin, alightMin, rideMin: Math.max(2, alightMin - boardMin) };
    }).sort((a, b) => a.boardMin - b.boardMin);
    if (rideTrains.length === 0) continue;
    const ride: MmtsRide = {
      corridor,
      board: mmtsStation(boardCode),
      alight: mmtsStation(alightCode),
      towards: mmtsStation(corridor.codes[forward ? corridor.codes.length - 1 : 0] as string).name,
      stops: Math.abs(ai - bi),
      path,
      trains: rideTrains,
      firstBoardMin: rideTrains[0]?.boardMin ?? 0,
      lastBoardMin: rideTrains[rideTrains.length - 1]?.boardMin ?? 0,
    };
    // Same station pair can sit on two corridors (e.g. Begumpet ->
    // Lingampalli on LF and HL): keep the one with more trains.
    if (!best || ride.trains.length > best.trains.length) best = ride;
  }
  return best;
}
