import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "./components/SafeAreaTopScrim";
import { MapViewer } from "./components/MapViewer";
import {
  ArrowRight, Bell, BellRing, Bus, Check, ChevronDown, Clock,
  Footprints, LocateFixed, MapPin, MoonStar, Navigation, Repeat, Route as RouteIcon,
  Search, Star, Sunrise, TrainFront, Trash2, Volume2, X,
} from "lucide-react";
import type { ActionMap as Actions } from "./standalone/actions";
import { api, type ApiResponse } from "./api";
import { shortStopName, shortStopNames, stopDisplayNames } from "./stop-names";
import { metroSegmentGeometry } from "./metro-track";
import {
  applyElapsed, applyFix, createTracker, manualBoarded, manualGotDown,
  manualNextStation, supportsVibration,
  type FiredAlerts, type TrackLeg, type TrackPhase, type TrackerEvent,
  type TrackerState,
} from "./ride-tracking";
import logoUrl from "./assets/logo.png";

const FIELDS = {
  searchPlaces: { q: { maxLength: 80 } },
  routeStops: { route: { maxLength: 20 } },
} as const;

type Place = ApiResponse<typeof api, "searchPlaces">["places"][number];
type Plan = ApiResponse<typeof api, "planJourney">;
type Option = Plan["options"][number];
type Leg = Option["legs"][number];

interface Endpoint {
  label: string;
  query: string; // place name, or "lat,lon"
  lat: number | null;
  lon: number | null;
}

const POPULAR = [
  "Secunderabad", "Koti", "Charminar", "Hitech City", "Ameerpet",
  "Mehdipatnam", "Dilsukhnagar", "Uppal", "Miyapur", "LB Nagar",
  "Begumpet", "Nampally", "Jubilee Hills Checkpost", "Kondapur",
];

function fmtTime(t: string | null): string {
  if (!t) return "—";
  const [hRaw = "0", mRaw = "0"] = t.split(":");
  const h = Number(hRaw);
  const m = Number(mRaw);
  if (Number.isNaN(h) || Number.isNaN(m)) return t;
  const suffix = h >= 12 && h < 24 ? "pm" : "am";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
}

function fmtDuration(min: number | null): string {
  if (min === null) return "";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

function fmtEvery(everyMin: number | null): string {
  if (!everyMin || everyMin <= 0) return "";
  if (everyMin <= 3) return "every couple of minutes";
  if (everyMin >= 55) return "about once an hour";
  return `every ~${Math.round(everyMin)} min`;
}

/* ---------------- Service window notice ----------------
   No full timetable: just a heads-up near the edges of the service
   day, from the route's first/last bus at the boarding stop.
   Within an hour before the first bus: "Service starts in X mins".
   Earlier than that (small hours): the start time. Within an hour
   before the last bus: "Service ends in X mins". After it: service
   has ended and when it resumes. Mid-day: nothing. Bus times are
   IST, so "now" is read in Asia/Kolkata whatever the device zone. */

function fmtClockMin(min: number): string {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  const suffix = h >= 12 ? "pm" : "am";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m % 60).padStart(2, "0")} ${suffix}`;
}

function istNowMin(): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

type ServiceNoticeKind = "starts-soon" | "starts" | "ends-soon" | "ended";

function serviceNotice(
  firstMin: number | null,
  lastMin: number | null,
  nowMin: number,
  boardLabel: string,
  noun: string = "bus",
): { kind: ServiceNoticeKind; headline: string; detail: string } | null {
  if (firstMin === null) return null;
  const last = lastMin !== null && lastMin > firstMin ? lastMin : null;
  const from = boardLabel ? ` ${boardLabel}` : "";
  // Inside a service window (today's, or yesterday's after-midnight
  // tail): only speak up in the last hour.
  if (last !== null) {
    for (const shift of [-1440, 0]) {
      if (nowMin >= firstMin + shift && nowMin < last + shift) {
        const endsIn = last + shift - nowMin;
        if (endsIn > 60) return null;
        return {
          kind: "ends-soon",
          headline: `Service ends in ${Math.max(1, Math.round(endsIn))} mins`,
          detail: `Last ${noun} ~${fmtClockMin(last)}${from}`,
        };
      }
    }
  }
  // Next first bus after now (today's, or tomorrow's).
  const nextFirst = nowMin < firstMin ? firstMin : firstMin + 1440;
  const startsIn = nextFirst - nowMin;
  if (startsIn <= 60) {
    return {
      kind: "starts-soon",
      headline: `Service starts in ${Math.max(1, Math.round(startsIn))} mins`,
      detail: `First ${noun} ~${fmtClockMin(firstMin)}${from}`,
    };
  }
  if (nowMin < firstMin) {
    // Small hours, after yesterday's last bus: say it has ended.
    if (nowMin < 180 && last !== null && last < 1440) {
      return {
        kind: "ended",
        headline: "Service has ended for tonight",
        detail: `Last ${noun} was ~${fmtClockMin(last)}${from} · resumes ~${fmtClockMin(firstMin)}`,
      };
    }
    return {
      kind: "starts",
      headline: `Service starts at ~${fmtClockMin(firstMin)}`,
      detail: `First ${noun}${from} · in about ${fmtDuration(Math.round(startsIn))}`,
    };
  }
  if (last !== null && nowMin >= last) {
    return {
      kind: "ended",
      headline: "Service has ended for today",
      detail: `Last ${noun} was ~${fmtClockMin(last)}${from} · resumes tomorrow ~${fmtClockMin(firstMin)}`,
    };
  }
  return null;
}

function ServiceNotice({
  firstMin, lastMin, boardLabel, noun = "bus",
}: {
  firstMin: number | null;
  lastMin: number | null;
  boardLabel: string;
  noun?: string;
}) {
  const [nowMin, setNowMin] = useState(istNowMin);
  useEffect(() => {
    const id = setInterval(() => setNowMin(istNowMin()), 30_000);
    return () => clearInterval(id);
  }, []);
  const notice = serviceNotice(firstMin, lastMin, nowMin, boardLabel, noun);
  if (!notice) return null;
  const Icon =
    notice.kind === "starts" || notice.kind === "starts-soon"
      ? Sunrise
      : notice.kind === "ends-soon"
        ? Clock
        : MoonStar;
  return (
    <div
      role="status"
      className="mt-3 flex items-start gap-2.5 rounded-2xl bg-[var(--signal)]/15 px-3.5 py-3 text-left ring-1 ring-[var(--signal)]/45"
    >
      <Icon size={19} strokeWidth={2.5} aria-hidden className="mt-0.5 shrink-0 text-[var(--signal)]" />
      <p className="min-w-0 leading-snug">
        <strong className="font-display font-extrabold tracking-tight text-[var(--text)]">
          {notice.headline}
        </strong>{" "}
        <span className="tnum text-sm font-medium text-[var(--dim)]">{notice.detail}</span>
      </p>
    </div>
  );
}

function walkDirectionsUrl(lat: number, lon: number): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=walking`;
}

/* The route number as in the design: a plain amber tile, dark text. */
function RouteBadge({ route, big }: { route: string; big?: boolean }) {
  return (
    <span
      className={`font-display inline-flex shrink-0 items-center justify-center bg-[var(--signal)] font-black tracking-tight text-[var(--on-signal)] ${
        big
          ? "min-h-14 min-w-[4.5rem] rounded-[14px] px-3 text-[1.7rem]"
          : "min-h-9 min-w-12 rounded-[10px] px-2 text-base"
      }`}
    >
      {route}
    </span>
  );
}

/* Metro legs wear their line colour everywhere — badge, map line,
   station strip — while bus legs keep the amber tile. */
const METRO_LINE_COLORS: Record<string, string> = {
  red: "#e2231a",
  blue: "#2563eb",
  green: "#159947",
};

function metroLineName(id: string | null | undefined): string {
  if (!id) return "Metro";
  return `${id.charAt(0).toUpperCase()}${id.slice(1)} line`;
}

function MetroBadge({ line, big }: { line: string | null; big?: boolean }) {
  return (
    <span
      className={`font-display inline-flex shrink-0 items-center justify-center gap-1.5 font-black tracking-tight text-white ${
        big
          ? "min-h-14 rounded-[14px] px-3.5 text-[1.35rem]"
          : "min-h-9 rounded-[10px] px-2.5 text-base"
      }`}
      style={{ background: METRO_LINE_COLORS[line ?? ""] ?? "#2563eb" }}
    >
      <TrainFront size={big ? 22 : 16} strokeWidth={2.5} aria-hidden />
      {metroLineName(line)}
    </span>
  );
}

function MetroDots({ lines }: { lines: string[] }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1" aria-hidden>
      {lines.map((line) => (
        <span
          key={line}
          className="h-2.5 w-2.5 rounded-full ring-2 ring-white/70"
          style={{ background: METRO_LINE_COLORS[line] ?? "#2563eb" }}
        />
      ))}
    </span>
  );
}

/* A walk leg is never folded into a generic "1 change · N min
   walking" total: wherever one appears — card header, directions,
   station strip — it gets its own pill naming the time, distance
   and where it leads ("~12 min walk · 878 m to Secunderabad West"),
   so a long transfer trek is visible before the rider commits. */
function fmtWalkDistance(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

function walkDestination(
  leg: Leg,
  nextVehicle: Leg | null | undefined,
  destinationName: string | null | undefined,
  displayName: (name: string | null | undefined) => string | null | undefined,
): string {
  const raw = leg.walkTo
    ?? (leg.walkRole === "egress" ? destinationName : null)
    ?? nextVehicle?.board
    ?? (leg.walkRole === "access" ? "your stop" : null)
    ?? (leg.walkRole === "change" ? "the change stop" : null)
    ?? destinationName
    ?? "your destination";
  const shown = displayName(raw) ?? raw;
  // "Secunderabad West station" reads long in a pill; the metro leg
  // right after it already says it is a station.
  return shown.replace(/\s+station$/i, "");
}

function walkLegLabel(
  leg: Leg,
  nextVehicle: Leg | null | undefined,
  destinationName: string | null | undefined,
  displayName: (name: string | null | undefined) => string | null | undefined,
): string {
  const parts = [
    leg.walkMin !== null ? `~${leg.walkMin} min walk` : "Walk",
    leg.walkM !== null ? fmtWalkDistance(leg.walkM) : null,
  ].filter(Boolean).join(" · ");
  return `${parts} to ${walkDestination(leg, nextVehicle, destinationName, displayName)}`;
}

function WalkPill({ label, transfer }: { label: string; transfer?: boolean }) {
  return (
    <span
      className={`tnum inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] font-extrabold leading-snug ring-1 ${
        transfer
          ? "bg-[var(--signal)]/15 text-[var(--signal)] ring-[var(--signal)]/55"
          : "bg-white/10 text-[var(--text)] ring-white/25"
      }`}
    >
      <Footprints size={14} strokeWidth={2.5} className="shrink-0" aria-hidden />
      <span>{label}</span>
    </span>
  );
}

/* ---------------- Stop alerts ("notify me when my stop comes") ----------------
   Live-location ride tracking on the progress-based state machine in
   ride-tracking.ts: position is projected onto the leg's ordered
   stop list, currentStopIndex never goes backward, and a GPS
   dropout across a stop fast-forwards ready/get-down/passed as
   inferred when fixes return instead of freezing the card. Legs
   advance on inferred movement (leaving the interchange corridor,
   travelling along the next leg) with a subtle auto-advanced cue —
   the Deboarded tap is an override, not a hard lock, so a missed
   tap never kills later alerts. Walk legs are first-class and can
   never show riding telemetry. Alerts land as a big in-app banner,
   chime, spoken announcement, vibration where the platform has it
   (iOS Safari does not — Ring/Voice + banner are the pocket channel
   there; the card notes it briefly, then the note dismisses
   itself), and a browser notification where
   allowed. A wake lock keeps the screen on while riding; the ride
   persists so a reload mid-ride resumes tracking. */

interface RideStop { name: string; lat: number; lon: number }

interface RideLeg {
  kind: "bus" | "metro" | "walk";
  metroLine?: string | null;
  bus: string;
  towards: string | null;
  board: string | null;
  boardLat: number | null;
  boardLon: number | null;
  alight: string;
  alightLat: number;
  alightLon: number;
  path: RideStop[];
  alsoRoutes: string[];
  nextBus: string | null;
  nextTowards: string | null;
  nextKind?: "bus" | "metro";
  walkM?: number | null;
  walkMin?: number | null;
  walkRole?: string | null;
}

interface Ride {
  id: string;
  title: string;
  mode: "journey" | "onBus";
  legs: RideLeg[];
  startedAt: number;
}

type AlertLevel = "ready" | "getdown" | "passed";

interface SavedRide {
  ride: Ride;
  legIndex: number;
  passedIndex: number | null;
  riding: boolean;
  fired: FiredAlerts;
  savedAt: number;
}

interface RideStatus {
  phase: TrackPhase | "error";
  distBoard: number | null;
  distAlight: number | null;
  routeDistAlight: number | null;
  stopsRemaining: number | null;
  nextStop: string | null;
  passedIndex: number | null;
  accuracy: number | null;
  speed: number | null;
  etaMin: number | null;
  updatedAt: number | null;
  note: string | null;
}

const RIDE_STORAGE_KEY = "hbn-ride-alerts-v1";
const PREFS_STORAGE_KEY = "hbn-ride-alert-prefs-v1";
const BUZZ_NOTE_SEEN_KEY = "hbn-buzz-note-seen-v1";

function toTrackLeg(leg: RideLeg): TrackLeg {
  return {
    kind: leg.kind,
    boardName: leg.board,
    alightName: leg.alight,
    boardLat: leg.boardLat,
    boardLon: leg.boardLon,
    alightLat: leg.alightLat,
    alightLon: leg.alightLon,
    path: leg.path,
    walkM: leg.walkM ?? null,
    walkMin: leg.walkMin ?? null,
  };
}

function fmtDistance(m: number | null): string {
  if (m === null) return "";
  if (m < 950) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
  return `${(m / 1000).toFixed(1)} km`;
}

/* Ring and Voice are independent toggles: Ring only rings, Voice
   only speaks, both together speak first and then ring. Both start
   on (bright green); the colour always shows the toggle's actual
   state. Vibration, where the platform has it (iPhone Safari does
   not), rides along with whichever of Ring/Voice is on — there is
   no separate buzz toggle to explain. */
interface AlertPrefs { ring: boolean; voice: boolean }

function loadAlertPrefs(): AlertPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as {
        ring?: boolean; voice?: boolean; sound?: boolean;
      };
      const ring = parsed.ring ?? parsed.sound ?? true;
      /* Older prefs bundled voice into Ring, so Voice inherits it. */
      return { ring, voice: parsed.voice ?? ring };
    }
  } catch { /* storage unavailable; defaults below */ }
  return { ring: true, voice: true };
}

function loadSavedRide(): SavedRide | null {
  try {
    const raw = window.localStorage.getItem(RIDE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedRide;
    if (!parsed.ride || !Array.isArray(parsed.ride.legs) || parsed.ride.legs.length === 0) return null;
    if (!parsed.ride.legs.every((l) => l.kind === "bus" || l.kind === "metro" || l.kind === "walk")) return null;
    if (Date.now() - parsed.savedAt > 4 * 60 * 60 * 1000) return null;
    return parsed;
  } catch {
    return null;
  }
}

function clearSavedRide() {
  try { window.localStorage.removeItem(RIDE_STORAGE_KEY); } catch { /* ignore */ }
}

/* Alert sound: a small WebAudio chime. The context must be unlocked
   from the tap that starts alerts, or iOS keeps it suspended. */
let alertAudioCtx: AudioContext | null = null;

function unlockAlertAudio(): boolean {
  try {
    const w = window as unknown as { webkitAudioContext?: typeof AudioContext };
    const AC = window.AudioContext ?? w.webkitAudioContext;
    if (!AC) return false;
    if (!alertAudioCtx) alertAudioCtx = new AC();
    void alertAudioCtx.resume();
    return alertAudioCtx.state === "running";
  } catch {
    return false;
  }
}

function playAlertChime(level: AlertLevel) {
  try {
    if (!alertAudioCtx) unlockAlertAudio();
    const ctx = alertAudioCtx;
    if (!ctx) return;
    void ctx.resume();
    const notes =
      level === "getdown" ? [880, 880, 1318.5]
      : level === "passed" ? [659.3, 523.3, 659.3]
      : [880, 1174.7];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = ctx.currentTime + i * 0.22;
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.5, start + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.34);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.4);
    });
  } catch { /* sound is best-effort; banner still fires */ }
}

/* How names should be *said*, which is not always how they are
   written: the voice spelled HITEC City out letter by letter, and
   read Raidurg as "Ray-durg" when it is Rai-durg — Rai like rye.
   Every metro station and the common bus stops were audited for
   this; names whose spelling misleads an en-IN voice get a phonetic
   respelling here (ai -> y as in rye, long aa/ee/oo marked, -guda
   as goodaa, -pally as pully…), word-like acronyms get their spoken
   form, well-known initials get their full name, and every remaining
   all-caps token (LB, ECIL, KPHB, JNTU…) is spaced so it is read as
   letters — which is how those are actually said. Plain-English
   names (Parade Ground, Paradise, Assembly, Stadium, New Market,
   Jubilee Hills, Victoria Memorial…) are already said right and
   need no entry. Display text is untouched; this only feeds the
   voice. Longest names first so "Secunderabad East" and friends
   match whole. */
const SPOKEN_NAMES: [RegExp, string][] = [
  /* Acronyms and initials, expanded or letter-spaced. */
  [/\bHITEC City\b/gi, "High-tech City"],
  [/\bHITEC\b/gi, "High-tech"],
  [/\bMGBS\b/gi, "Mahaatmaa Gaan-dhee Bus Station"],
  [/\bMG Bus (?:Station|Stn)\b/gi, "Mahaatmaa Gaan-dhee Bus Station"],
  [/\bJBS Parade Ground\b/gi, "Jubilee Bus Station Parade Ground"],
  [/\bJBS\b/gi, "Jubilee Bus Station"],
  [/\bRTC (?:X|Cross) Roads\b/gi, "R T C Cross Roads"],
  [/\bLB Nagar\b/gi, "L B Nagar"],
  [/\bL\.B\. Nagar\b/gi, "L B Nagar"],
  [/\bSR Nagar\b/gi, "S R Nagar"],
  [/\bS\.R\. Nagar\b/gi, "S R Nagar"],
  [/\bAS Rao\b/gi, "A S Rao"],
  [/\bESI\b/gi, "E S I"],
  [/\bECIL\b/gi, "E C I L"],
  [/\bJNTU\b/gi, "J N T U"],
  [/\bKPHB\b/gi, "K P H B"],
  [/\bNGRI\b/gi, "N G R I"],
  [/\bMG\b/gi, "M G"],
  /* Metro stations whose spelling misleads the voice. */
  [/\bRaidurg\b/gi, "Rye-durg"],
  [/\bSecunderabad\b/gi, "Sikundaraabaad"],
  [/\bMiyapur\b/gi, "Mee-ya-poor"],
  [/\bKukatpally\b/gi, "Koo-kat-pully"],
  [/\bBalanagar\b/gi, "Baalaa-nagar"],
  [/\bMoosapet\b/gi, "Moo-saa-pet"],
  [/\bBharat\b/gi, "Bhaarat"],
  [/\bErragadda\b/gi, "Erra-gudda"],
  [/\bAmeerpet\b/gi, "Ameer-pet"],
  [/\b(?:Punjagutta|Panjagutta)\b/gi, "Punja-gutta"],
  [/\bIrrum Manzil\b/gi, "Eerum Munzil"],
  [/\bKhairatabad\b/gi, "Khy-raa-taa-baad"],
  [/\b(?:Lakdi-ka-pul|Lakdikapul)\b/gi, "Lukdee-kaa-pul"],
  [/\bNampally\b/gi, "Naam-pully"],
  [/\bGandhi\b/gi, "Gaan-dhee"],
  [/\bOsmania\b/gi, "Os-maa-niyaa"],
  [/\bMalakpet\b/gi, "Mulluk-pet"],
  [/\b(?:Musarambagh|Mussarambagh)\b/gi, "Moo-saa-rum-baagh"],
  [/\b(?:Dilsukhnagar|Dilsukh Nagar)\b/gi, "Dilsookh-nagar"],
  [/\bChaitanyapuri\b/gi, "Chy-tun-yaa-poori"],
  [/\bNagole\b/gi, "Naa-gol"],
  [/\bUppal\b/gi, "Up-pal"],
  [/\bHabsiguda\b/gi, "Hubsee-goodaa"],
  [/\bTarnaka\b/gi, "Taar-naa-kaa"],
  [/\bMettuguda\b/gi, "Mettu-goodaa"],
  [/\bRasoolpura\b/gi, "Rasool-pooraa"],
  [/\bPrakash\b/gi, "Prakaash"],
  [/\bBegumpet\b/gi, "Bay-gum-pet"],
  [/\bMadhura\b/gi, "Madhoo-raa"],
  [/\b(?:Yusufguda|Yousufguda)\b/gi, "Yoosuf-goodaa"],
  [/\bPeddamma Gudi\b/gi, "Ped-dum-maa Goodee"],
  [/\b(?:Peddamma|Pedamma) Temple\b/gi, "Ped-dum-maa Temple"],
  [/\bPeddamma\b/gi, "Ped-dum-maa"],
  [/\bMadhapur\b/gi, "Maadha-poor"],
  [/\bDurgam Cheruvu\b/gi, "Durgum Cheroovoo"],
  [/\bMusheerabad\b/gi, "Moo-sheeraa-baad"],
  [/\bChikkadpally\b/gi, "Chikkad-pully"],
  [/\b(?:Narayanguda|Narayanaguda)\b/gi, "Naaraayan-goodaa"],
  [/\bSultan (?:Bazaar|Bazar)\b/gi, "Sultaan Bazaar"],
  /* Common bus stops and hubs, same treatment. */
  [/\bKacheguda\b/gi, "Kaache-goodaa"],
  [/\bRashtrapati Nilayam\b/gi, "Raashtrapati Nilaayam"],
  [/\bMalkajgiri\b/gi, "Mulkaaj-giree"],
  [/\bLalaguda\b/gi, "Laalaa-goodaa"],
  [/\bSitaphalmandi\b/gi, "Seetaaphul-mundee"],
  [/\bCharminar\b/gi, "Chaarminaar"],
  [/\bMehdipatnam\b/gi, "Mehdee-putnum"],
  [/\bTolichowki\b/gi, "Tolee-chowki"],
  [/\bAttapur\b/gi, "Attaa-poor"],
  [/\bRajendranagar\b/gi, "Raajendra-nagar"],
  [/\bAbids\b/gi, "Ay-bids"],
  [/\bBasheerbagh\b/gi, "Basheer-baagh"],
  [/\bHimayatnagar\b/gi, "Himaayat-nagar"],
  [/\bVidyanagar\b/gi, "Vidyaa-nagar"],
  [/\bAmberpet\b/gi, "Umber-pet"],
  [/\bRamanthapur\b/gi, "Raamantha-poor"],
  [/\bBoduppal\b/gi, "Boh-duppal"],
  [/\bPeerzadiguda\b/gi, "Peerzaadee-goodaa"],
  [/\bKushaiguda\b/gi, "Kooshy-goodaa"],
  [/\bAlwal\b/gi, "Aalwal"],
  [/\bBolarum\b/gi, "Bolaarum"],
  [/\bKompally\b/gi, "Kom-pully"],
  [/\bJeedimetla\b/gi, "Jeedee-metlaa"],
  [/\bQuthbullapur\b/gi, "Kutbulla-poor"],
  [/\bSuchitra\b/gi, "Suchitraa"],
  [/\bBowenpally\b/gi, "Boen-pully"],
  [/\bTrimulgherry\b/gi, "Trimool-gherree"],
  [/\bSainikpuri\b/gi, "Synik-poori"],
  [/\bVayupuri\b/gi, "Vaayu-poori"],
  [/\bSafilguda\b/gi, "Saafil-goodaa"],
  [/\bAnand Bagh\b/gi, "Aanand Baagh"],
  [/\bVanasthalipuram\b/gi, "Vanasthalee-pooram"],
  [/\bHayathnagar\b/gi, "Hayaat-nagar"],
  [/\b(?:Saroornagar|Saroor Nagar)\b/gi, "Saroor-nagar"],
  [/\bChampapet\b/gi, "Champaa-pet"],
  [/\bSaidabad\b/gi, "Sydaabaad"],
  [/\bYakutpura\b/gi, "Yaakoot-pooraa"],
  [/\bFalaknuma\b/gi, "Falak-noomaa"],
  [/\bShalibanda\b/gi, "Shaalee-bandaa"],
  [/\bBahadurpura\b/gi, "Bahaadur-pooraa"],
  [/\bAramghar\b/gi, "Aaraam-ghar"],
  [/\bShamshabad\b/gi, "Shamshaabaad"],
  [/\bGachibowli\b/gi, "Gachi-baulee"],
  [/\bKokapet\b/gi, "Kokaa-pet"],
  [/\bNarsingi\b/gi, "Narsingee"],
  [/\bManikonda\b/gi, "Manikondaa"],
  [/\bPuppalguda\b/gi, "Puppal-goodaa"],
  [/\bBanjara\b/gi, "Banjaaraa"],
  [/\bYellareddyguda\b/gi, "Yella-reddy-goodaa"],
  [/\bFateh\b/gi, "Futeh"],
  [/\bBorabanda\b/gi, "Borabandaa"],
  [/\bChandanagar\b/gi, "Chandaa-nagar"],
  [/\bLingampally\b/gi, "Lingam-pully"],
  [/\bHafeezpet\b/gi, "Hafeez-pet"],
  [/\bKondapur\b/gi, "Kondaa-poor"],
  [/\bPatny\b/gi, "Patnee"],
  [/\bChilkalguda\b/gi, "Chilkal-goodaa"],
  [/\bWarasiguda\b/gi, "Warasi-goodaa"],
  [/\bNacharam\b/gi, "Naachaaram"],
  [/\bMallapur\b/gi, "Mallaa-poor"],
  [/\bKoti\b/gi, "Kotee"],
  [/\bIbrahimpatnam\b/gi, "Ibraaheem-putnum"],
  [/\bIbrahim\b/gi, "Ibraaheem"],
  [/\bPuranapool\b/gi, "Puraanaapool"],
];

function speakable(text: string): string {
  /* Route lists joined with a slash ("16A/250X") are alternatives,
     not a fraction: say "or", and space the letter suffix so the
     voice reads "16 A or 250 X", never "slash". */
  let out = text
    .replace(/\b(\d+)([A-Za-z]{1,3})\b/g, "$1 $2")
    .replace(/\s*\/\s*/g, " or ");
  for (const [pattern, spoken] of SPOKEN_NAMES) {
    out = out.replace(pattern, spoken);
  }
  return out
    /* Stop-name shorthand the voice would mangle. */
    .replace(/\bX Roads\b/gi, "Cross Roads")
    .replace(/\bX Road\b/gi, "Cross Road")
    .replace(/\bRoad No\.?\s+(?=\d)/gi, "Road number ")
    .replace(/\bCheckpost\b/gi, "Check Post")
    .replace(/\bStn\b/gi, "Station")
    /* Recurring place-name endings, so stops with no entry above
       still come out close: -pally is pully, -guda is goodaa,
       -pur/-pura/-puram/-puri carry a long oo, -abad a long aa. */
    .replace(/pally\b/gi, "pully")
    .replace(/guda\b/gi, "goodaa")
    .replace(/puram\b/gi, "pooram")
    .replace(/pura\b/gi, "pooraa")
    .replace(/puri\b/gi, "poori")
    .replace(/pur\b/gi, "poor")
    .replace(/abad\b/gi, "aabaad")
    .replace(/bagh\b/gi, "baagh")
    .replace(/cheruvu\b/gi, "cheroovoo")
    .replace(/gudi\b/gi, "goodee")
    .replace(/mandi\b/gi, "mundee")
    .replace(/\b[A-Z]{2,}\b/g, (token) => token.split("").join(" "));
}

function speakAlert(text: string, onDone?: () => void) {
  let done = false;
  const finish = () => { if (!done) { done = true; onDone?.(); } };
  try {
    if (!("speechSynthesis" in window)) { finish(); return; }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(speakable(text));
    utterance.lang = "en-IN";
    utterance.rate = 1.02;
    utterance.onend = finish;
    utterance.onerror = finish;
    /* Prefer a real Indian-English voice when the device has one;
       lang alone often still picks the default US voice, which is
       what mangles the respellings above. Voices load async on
       some browsers: if none are loaded yet, wait briefly for
       voiceschanged (600 ms cap) before speaking, so the first
       alert of the ride gets the Indian voice too. */
    const pickVoice = () => {
      const voices = window.speechSynthesis.getVoices();
      return voices.find((v) => v.lang.toLowerCase().replace("_", "-") === "en-in")
        ?? voices.find((v) => v.lang.toLowerCase().startsWith("en-in"))
        ?? voices.find((v) => /india/i.test(v.name))
        ?? null;
    };
    let spoken = false;
    const speakNow = () => {
      if (spoken) return;
      spoken = true;
      const voice = pickVoice();
      if (voice) utterance.voice = voice;
      window.speechSynthesis.speak(utterance);
      /* Some browsers never fire onend; don't let the ring wait forever. */
      if (onDone) {
        const words = text.split(/\s+/).length;
        window.setTimeout(finish, Math.min(12_000, 1500 + words * 550));
      }
    };
    if (window.speechSynthesis.getVoices().length > 0) {
      speakNow();
    } else {
      window.speechSynthesis.onvoiceschanged = speakNow;
      window.setTimeout(speakNow, 600);
    }
  } catch { finish(); /* voice is best-effort */ }
}


function vibrateAlert(level: AlertLevel) {
  try {
    if (!supportsVibration(navigator)) return;
    navigator.vibrate(
      level === "getdown" ? [250, 120, 250, 120, 450]
      : level === "passed" ? [400, 150, 400]
      : [200, 100, 200],
    );
  } catch { /* vibration is best-effort */ }
}

function notifyAlert(title: string, body: string) {
  try {
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification(title, { body, tag: "hbn-stop-alert" });
    }
  } catch { /* in-app banner is the reliable channel */ }
}

interface WakeLockSentinelLike { release: () => Promise<void> }
type NavigatorWithWakeLock = Navigator & {
  wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
};

function RideAlertsPanel({
  ride, initial, onClose,
}: {
  ride: Ride;
  initial: SavedRide | null;
  onClose: () => void;
}) {
  const restored = initial && initial.ride.id === ride.id ? initial : null;
  const canVibrate = supportsVibration(navigator);
  const trackLegsRef = useRef<TrackLeg[]>(ride.legs.map(toTrackLeg));
  const trackerRef = useRef<TrackerState>(createTracker(trackLegsRef.current, {
    mode: ride.mode,
    legIndex: restored?.legIndex ?? 0,
    currentStopIndex: restored?.passedIndex ?? 0,
    riding: restored?.riding,
    fired: restored?.fired,
  }));
  const [legIndex, setLegIndex] = useState(trackerRef.current.legIndex);
  const [fired, setFired] = useState<FiredAlerts>(trackerRef.current.fired);
  const [status, setStatus] = useState<RideStatus>({
    phase: trackerRef.current.phase, distBoard: null, distAlight: null,
    routeDistAlight: null, stopsRemaining: trackerRef.current.stopsRemaining,
    nextStop: null, passedIndex: trackerRef.current.currentStopIndex,
    accuracy: null, speed: null, etaMin: null, updatedAt: null, note: null,
  });
  const [banner, setBanner] = useState<
    { level: AlertLevel; title: string; body: string; voice: string } | null
  >(null);
  const [finished, setFinished] = useState(false);
  const [prefs, setPrefs] = useState<AlertPrefs>(loadAlertPrefs);
  const [autoNote, setAutoNote] = useState<string | null>(null);
  const [testNote, setTestNote] = useState<string | null>(null);
  /* The can't-buzz note is read once and then it's just lit pixels
     making the card taller — show it briefly, then it goes. */
  const [showBuzzNote, setShowBuzzNote] = useState(() => {
    if (canVibrate) return false;
    try { return !window.localStorage.getItem(BUZZ_NOTE_SEEN_KEY); }
    catch { return true; }
  });
  const [now, setNow] = useState(Date.now());

  const prefsRef = useRef(prefs);
  const lastPersistRef = useRef(0);
  const errorRef = useRef<string | null>(null);

  const leg = ride.legs[Math.min(legIndex, ride.legs.length - 1)] ?? ride.legs[0]!;
  const isWalk = leg.kind === "walk";
  const isChange = !isWalk && leg.nextBus !== null;

  useEffect(() => { prefsRef.current = prefs; }, [prefs]);

  function persist() {
    try {
      const t = trackerRef.current;
      const saved: SavedRide = {
        ride,
        legIndex: t.legIndex,
        passedIndex: t.currentStopIndex,
        riding: t.riding,
        fired: t.fired,
        savedAt: Date.now(),
      };
      window.localStorage.setItem(RIDE_STORAGE_KEY, JSON.stringify(saved));
    } catch { /* resume-after-reload is best-effort */ }
  }

  function fireAlert(level: AlertLevel, forLeg: RideLeg, nextStopIsYours: boolean, inferred: boolean) {
    const changeText = forLeg.nextBus
      ? forLeg.nextKind === "metro"
        ? ` Then take the ${forLeg.nextBus}${forLeg.nextTowards ? ` towards ${shortStopName(forLeg.nextTowards)}` : ""}.`
        : ` Then wait for the ${forLeg.nextBus}${forLeg.nextTowards ? ` towards ${shortStopName(forLeg.nextTowards)}` : ""}.`
      : "";
    const changeVoice = forLeg.nextBus
      ? forLeg.nextKind === "metro"
        ? ` Then take the ${forLeg.nextBus}${forLeg.nextTowards ? ` towards ${forLeg.nextTowards}` : ""}.`
        : ` Then wait for the ${forLeg.nextBus}${forLeg.nextTowards ? ` towards ${forLeg.nextTowards}` : ""}.`
      : "";
    const isMetroLeg = forLeg.kind === "metro";
    const vehicleText = isMetroLeg ? `the ${metroLineName(forLeg.metroLine)}` : `the ${forLeg.bus}`;
    const title =
      level === "getdown" ? `Get down now — ${shortStopName(forLeg.alight)}`
      : level === "passed" ? `You may have passed ${shortStopName(forLeg.alight)}`
      : nextStopIsYours ? (isMetroLeg ? "Next station is yours" : "Next stop is yours")
      : isMetroLeg ? "Your station is coming up" : "Your stop is coming up";
    const caughtUp = inferred ? " GPS was away — caught up from your position." : "";
    const body =
      (level === "getdown"
        ? `This is your ${isMetroLeg ? "station" : "stop"} on ${vehicleText}.${changeText}`
        : level === "passed"
          ? `Get down at the next ${isMetroLeg ? "station" : "stop"} and walk back, or replan from there.`
          : `Get ready to get down at ${shortStopName(forLeg.alight)} on ${vehicleText}.${changeText}`) + caughtUp;
    const voice =
      level === "getdown"
        ? `Get down now at ${forLeg.alight}.${changeVoice}`
        : level === "passed"
          ? `You may have passed ${forLeg.alight}. Get down at the next ${isMetroLeg ? "station" : "stop"}.`
          : nextStopIsYours
            ? `Get ready. The next ${isMetroLeg ? "station" : "stop"}, ${forLeg.alight}, is yours.${changeVoice}`
            : `Get ready. Your ${isMetroLeg ? "station" : "stop"}, ${forLeg.alight}, is coming up.${changeVoice}`;
    setBanner({ level, title, body, voice });
    const { ring, voice: voiceOn } = prefsRef.current;
    if (voiceOn && ring) speakAlert(voice, () => playAlertChime(level));
    else if (voiceOn) speakAlert(voice);
    else if (ring) playAlertChime(level);
    if (ring || voiceOn) vibrateAlert(level);
    notifyAlert(title, body);
  }

  /* Surface tracker events: alerts banner+ring, auto-advance is a
     subtle cue (card line + soft voice), later alerts stay armed. */
  function handleEvents(events: TrackerEvent[]) {
    for (const event of events) {
      const eventLeg = ride.legs[event.legIndex] ?? leg;
      if (event.type === "ready" || event.type === "getdown" || event.type === "passed") {
        const t = trackerRef.current;
        fireAlert(
          event.type, eventLeg,
          t.stopsRemaining !== null && t.stopsRemaining <= 1,
          event.inferred ?? false,
        );
      } else if (event.type === "auto-advanced") {
        setBanner(null);
        if (prefsRef.current.voice && event.pastName) {
          const next = ride.legs[event.legIndex];
          speakAlert(
            `Auto-advanced past ${event.pastName}.` +
            (next && next.kind !== "walk"
              ? ` Alerts for ${next.alight} are on.`
              : ""),
          );
        }
      } else if (event.type === "walk-arrived") {
        const next = ride.legs[event.legIndex];
        if (prefsRef.current.voice && next && next.kind !== "walk") {
          speakAlert(next.kind === "metro"
              ? `You're at ${next.board ?? "the station"}. Board the ${metroLineName(next.metroLine)} metro${next.towards ? ` towards ${next.towards}` : ""}. I'll alert you before ${next.alight}.`
              : `You're at ${next.board ?? "the stop"}. Wait for the ${next.bus}${next.towards ? ` towards ${next.towards}` : ""}. I'll alert you before ${next.alight}.`);
        }
      }
    }
  }

  function syncFromTracker(events: TrackerEvent[], accuracy: number | null, updatedAt: number | null) {
    const t = trackerRef.current;
    setLegIndex(t.legIndex);
    setFired({ ...t.fired });
    setAutoNote(t.autoNote);
    if (t.finished) {
      clearSavedRide();
      setFinished(true);
    }
    setStatus({
      phase: errorRef.current ? "error" : t.phase,
      distBoard: t.distBoard,
      distAlight: t.distAlight,
      routeDistAlight: t.routeDistAlight,
      stopsRemaining: t.stopsRemaining,
      nextStop: t.nextStop,
      passedIndex: t.currentStopIndex,
      accuracy,
      speed: t.speedEma,
      etaMin: t.etaMin,
      updatedAt,
      note: errorRef.current ?? t.note,
    });
    handleEvents(events);
    if (Date.now() - lastPersistRef.current > 5000) {
      lastPersistRef.current = Date.now();
      persist();
    }
  }

  /* Live tracking: every fix goes through the progress-based
     tracker, which projects onto the stop list and fast-forwards
     after dropouts. */
  useEffect(() => {
    if (finished) return;
    if (!("geolocation" in navigator)) {
      errorRef.current = "This device doesn't share location here, so stop alerts can't track you.";
      syncFromTracker([], null, null);
      return;
    }
    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        errorRef.current = null;
        const events = applyFix(trackerRef.current, trackLegsRef.current, {
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          accuracy: pos.coords.accuracy ?? null,
          speed: pos.coords.speed ?? null,
          t: Date.now(),
        });
        syncFromTracker(events, pos.coords.accuracy ?? null, Date.now());
      },
      (err) => {
        errorRef.current = err.code === 1
          ? "Location permission is off, so alerts can't track your stop. Allow location for this app, then start alerts again."
          : null;
        setStatus((s) => ({
          ...s,
          phase: err.code === 1 ? "error" : s.phase,
          note: err.code === 1
            ? errorRef.current
            : "GPS signal is weak right now — still trying. Alerts may land a little late.",
        }));
      },
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 20_000 },
    );
    return () => navigator.geolocation.clearWatch(watchId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ride.id, finished]);

  /* Keep the screen on while riding, where the platform allows it. */
  useEffect(() => {
    if (finished) return;
    let sentinel: WakeLockSentinelLike | null = null;
    const request = async () => {
      try {
        const nav = navigator as NavigatorWithWakeLock;
        if (!nav.wakeLock) return;
        sentinel = await nav.wakeLock.request("screen");
      } catch { /* wake lock is best-effort */ }
    };
    void request();
    const onVisible = () => {
      if (document.visibilityState === "visible") void request();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      void sentinel?.release().catch(() => undefined);
    };
  }, [ride.id, finished]);

  /* A get-down alert repeats its chime until acknowledged; a
     get-ready banner clears itself so it never blocks the map. */
  useEffect(() => {
    if (!banner) return;
    if (banner.level === "ready") {
      const t = window.setTimeout(() => setBanner(null), 25_000);
      return () => window.clearTimeout(t);
    }
    if (banner.level === "getdown") {
      let repeats = 0;
      const interval = window.setInterval(() => {
        repeats += 1;
        if (repeats > 3) { window.clearInterval(interval); return; }
        if (prefsRef.current.voice && prefsRef.current.ring) {
          speakAlert(banner.voice, () => playAlertChime("getdown"));
        } else if (prefsRef.current.voice) speakAlert(banner.voice);
        else if (prefsRef.current.ring) playAlertChime("getdown");
        if (prefsRef.current.ring || prefsRef.current.voice) vibrateAlert("getdown");
      }, 5000);
      return () => window.clearInterval(interval);
    }
    return undefined;
  }, [banner]);

  /* Transient notes dismiss themselves; the card shrinks back. */
  useEffect(() => {
    if (!showBuzzNote) return;
    /* Read once, ever: persist that it was seen so later rides
       never pay the lit pixels (or the taller card) again. */
    try { window.localStorage.setItem(BUZZ_NOTE_SEEN_KEY, "1"); } catch { /* ignore */ }
    const t = window.setTimeout(() => setShowBuzzNote(false), 6000);
    return () => window.clearTimeout(t);
  }, [showBuzzNote]);

  /* The green auto-advanced note is a cue, not a status line: it
     dismisses itself like the other transient notes. */
  useEffect(() => {
    if (!autoNote) return;
    const t = window.setTimeout(() => {
      setAutoNote(null);
      trackerRef.current.autoNote = null;
    }, 6000);
    return () => window.clearTimeout(t);
  }, [autoNote]);

  useEffect(() => {
    if (!testNote) return;
    const t = window.setTimeout(() => setTestNote(null), 5000);
    return () => window.clearTimeout(t);
  }, [testNote]);

  /* Elapsed-time fallback tick: during a GPS blackout the tracker
     estimates progress from time so the card nudges forward. */
  useEffect(() => {
    const t = window.setInterval(() => {
      setNow(Date.now());
      if (finished) return;
      const events = applyElapsed(trackerRef.current, trackLegsRef.current, Date.now());
      if (events.length > 0 || trackerRef.current.note) {
        syncFromTracker(events, null, trackerRef.current.lastFixAt);
      }
    }, 5000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finished]);

  function savePrefs(next: AlertPrefs) {
    setPrefs(next);
    try { window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  }

  /* Ring toggle: the ring sound only. Turning it on rings once so
     it's obvious the sound works. */
  function toggleRing() {
    const next = { ...prefs, ring: !prefs.ring };
    savePrefs(next);
    if (next.ring) {
      unlockAlertAudio();
      playAlertChime("ready");
    }
  }

  /* Voice toggle: spoken announcements only. Turning it on says
     where you'll get down, so the pronunciation is checked now. */
  function toggleVoice() {
    const next = { ...prefs, voice: !prefs.voice };
    savePrefs(next);
    if (next.voice) {
      speakAlert(`Voice on. I'll alert you before ${leg.alight}.`);
    } else {
      try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    }
  }

  /* One-tap test before boarding: hear exactly what the stop alert
     will do with the current Ring/Voice combination, so a silent
     switch is discovered now, not at the interchange. */
  function testAlert() {
    unlockAlertAudio();
    const sample = `Get down now at ${leg.alight}.`;
    if (prefs.voice && prefs.ring) speakAlert(sample, () => playAlertChime("getdown"));
    else if (prefs.voice) speakAlert(sample);
    else if (prefs.ring) playAlertChime("getdown");
    else {
      /* Honest test: with both off the real alert is silent, so
         the test is silent too — it must not fake a working alert. */
      setTestNote("Ring and Voice are both off — your stop alert would be silent. Turn one on, then test again.");
      return;
    }
    setTestNote("Heard that? That's your pocket alert.");
  }

  function markOnBus() {
    manualBoarded(trackerRef.current, trackLegsRef.current, Date.now());
    syncFromTracker([], status.accuracy, status.updatedAt);
    persist();
  }

  /* Deboarded / I'm there: manual override that advances the leg.
     Missing it is fine — movement auto-advances instead. */
  function gotDown() {
    setBanner(null);
    trackerRef.current.autoNote = null;
    const events = manualGotDown(trackerRef.current, trackLegsRef.current, Date.now());
    syncFromTracker(events, status.accuracy, status.updatedAt);
    persist();
  }

  /* Metro GPS drops out between stations, so the rider can advance
     the station count by hand; elapsed estimation also nudges it. */
  function advanceStation() {
    const events = manualNextStation(trackerRef.current, trackLegsRef.current, Date.now());
    syncFromTracker(events, status.accuracy, status.updatedAt);
    persist();
  }

  function stopAlerts() {
    clearSavedRide();
    try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    onClose();
  }

  if (finished) {
    return (
      <section
        id="ride-alerts"
        aria-label="Stop alerts"
        className="rise-in rounded-[16px] bg-black p-3.5 ring-1 ring-white/30"
      >
        <p className="font-display flex items-center gap-2 text-base font-extrabold tracking-tight text-white" title={leg.alight}>
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-white">
            <Check size={15} strokeWidth={3} aria-hidden />
          </span>
          <span className="truncate">
            {isWalk ? `You've arrived at ${shortStopName(leg.alight)}` : `You're off at ${shortStopName(leg.alight)}`}
          </span>
        </p>
        <p className="mt-1.5 text-[13px] text-white/60">Stop alerts are off. Have a good one.</p>
        <button
          type="button"
          aria-label="Dismiss stop alerts"
          onClick={onClose}
          className="font-display mt-3 rounded-[10px] bg-[var(--accent)] min-h-12 px-6 py-2.5 text-base font-extrabold text-white transition-transform active:scale-95"
        >
          Done
        </button>
      </section>
    );
  }

  const stale = status.updatedAt !== null && now - status.updatedAt > 35_000;
  const isMetro = leg.kind === "metro";
  const stopWord = isMetro ? "station" : "stop";
  const stopsWord = isMetro ? "stations" : "stops";
  const riding = !isWalk && (status.phase === "riding" || fired.ready || fired.getdown || fired.passed);
  const stopsToGo =
    status.stopsRemaining ?? Math.max(0, leg.path.length - 1);
  const etaMin = status.etaMin;
  const etaLabel =
    etaMin === null
      ? null
      : etaMin >= 90
        ? `~${Math.floor(etaMin / 60)}h ${etaMin % 60}m`
        : `~${etaMin} ${etaMin === 1 ? "min" : "mins"}`;
  const moving = status.speed !== null && status.speed >= 2.5;
  const speedKmh =
    status.speed !== null ? Math.round(status.speed * 3.6) : null;
  const walkProgress = isWalk && leg.walkM
    ? Math.min(100, Math.max(0, (1 - (status.routeDistAlight ?? leg.walkM) / leg.walkM) * 100))
    : null;

  /* The live navigator: one small thin-outlined card anchored to the
     bottom of a pitch black screen, in thumb reach one-handed on a
     big phone in a crowded bus — compact type, but big tap targets.
     Black above it, so most OLED pixels stay off while the screen
     is kept awake for the ride. */
  return (
    <>
      {banner && (
        <div
          role="alert"
          className="fixed inset-x-0 bottom-0 z-50 flex justify-center px-4 pb-safe"
        >
          <div
            className={`rise-in mb-4 w-full max-w-xl rounded-[22px] p-4 ring-2 ${
              banner.level === "passed"
                ? "bg-[var(--danger)] text-white ring-white/40"
                : "alert-pulse bg-[var(--signal)] text-[var(--on-signal)] ring-black"
            }`}
          >
            <p className="font-display flex items-start gap-2.5 text-xl font-black leading-tight tracking-tight">
              <BellRing size={24} strokeWidth={2.5} className="mt-0.5 shrink-0" aria-hidden />
              {banner.title}
            </p>
            <p className="mt-1.5 text-sm font-medium leading-relaxed opacity-80">{banner.body}</p>
            <div className="mt-3 flex gap-2">
              {banner.level !== "ready" && (
                <button
                  type="button"
                  aria-label={isChange ? "I got down, track my next leg" : "I got down, stop alerts"}
                  onClick={gotDown}
                  className="font-display flex-1 min-h-14 rounded-[14px] bg-black py-3.5 font-black text-white transition-transform active:scale-95"
                >
                  {isChange ? (leg.nextKind === "metro" ? "Deboarded — change" : "Deboarded — next bus") : "Deboarded"}
                </button>
              )}
              <button
                type="button"
                aria-label="Dismiss this alert"
                onClick={() => setBanner(null)}
                className={`font-display flex-1 min-h-14 rounded-[14px] py-3.5 font-black transition-transform active:scale-95 ${
                  banner.level === "ready"
                    ? "bg-black text-white"
                    : "bg-black/15"
                }`}
              >
                Got it
              </button>
            </div>
          </div>
        </div>
      )}

      <section
        id="ride-alerts"
        aria-label="Stop alerts"
        className={`rise-in scroll-mt-4 rounded-[16px] bg-black p-3.5 ring-1 ${
          fired.passed
            ? "ring-[var(--danger)]"
            : fired.getdown || fired.ready
              ? "alert-pulse ring-[var(--signal)]"
              : "ring-white/30"
        }`}
      >
        <div className="flex items-center gap-2.5">
          {isWalk ? (
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[var(--signal)] text-[var(--on-signal)]">
              <Footprints size={18} strokeWidth={2.5} aria-hidden />
            </span>
          ) : isMetro ? <MetroBadge line={leg.metroLine ?? null} /> : <RouteBadge route={leg.bus} />}
          <div className="min-w-0">
            <p className="font-display truncate text-[15px] font-bold tracking-tight text-white" title={isWalk ? leg.alight : leg.towards ?? leg.alight}>
              {isWalk
                ? `Walk to ${shortStopName(leg.alight).replace(/\s+station$/i, "")}`
                : `Towards ${shortStopName(leg.towards ?? leg.alight)}`}
            </p>
            {isWalk ? (
              <p className="tnum truncate text-xs text-white/55">
                {leg.walkM
                  ? `~${leg.walkMin ?? "?"} min · ${fmtWalkDistance(leg.walkM)} on foot`
                  : `~${leg.walkMin ?? 4} min platform change`}
                {leg.nextBus ? ` · then ${leg.nextBus}` : ""}
              </p>
            ) : leg.alsoRoutes.length > 1 && (
              <p className="truncate text-xs text-white/55">
                any of {leg.alsoRoutes.join(", ")}
              </p>
            )}
          </div>
        </div>

        <div aria-live="polite">
          <div className="mt-3 flex items-end justify-between gap-2">
            <p className="font-display min-w-0 truncate text-[1.15rem] font-extrabold leading-snug tracking-tight text-white" title={leg.board ?? undefined}>
              {status.phase === "error" && !isMetro && !isWalk ? (
                <>Alerts can't <span className="text-[var(--signal)]">track you</span></>
              ) : status.phase === "error" && isMetro ? (
                <>Manual <span className="text-[var(--signal)]">station tracking</span></>
              ) : isWalk ? (
                <><span className="text-[var(--signal)]">Walk</span> to {shortStopName(leg.alight).replace(/\s+station$/i, "")}</>
              ) : status.phase === "locating" ? (
                <>Finding your <span className="text-[var(--signal)]">location…</span></>
              ) : fired.passed ? (
                <span className="text-[#ff7a66]">You passed your {stopWord}</span>
              ) : fired.getdown ? (
                <span className="text-[var(--signal)]">Get down now</span>
              ) : fired.ready ? (
                <><span className="text-[var(--signal)]">Get ready</span> — your {stopWord} is next</>
              ) : status.phase === "toBoard" ? (
                <><span className="text-[var(--signal)]">Head to</span> {leg.board ? shortStopName(leg.board) : `your ${stopWord}`}{isMetro ? " station" : ""}</>
              ) : status.phase === "waiting" ? (
                <><span className="text-[var(--signal)]">Waiting</span> at {leg.board ? shortStopName(leg.board) : `your ${stopWord}`}{isMetro ? " station" : ""}</>
              ) : (
                <>
                  <span className="tnum text-[var(--signal)]">
                    {stopsToGo} {stopsToGo === 1 ? (isMetro ? "Station" : "Stop") : (isMetro ? "Stations" : "Stops")}
                  </span>{" "}
                  To deboard
                </>
              )}
            </p>
            {(riding || isWalk) && status.distAlight !== null && (
              <p className="tnum shrink-0 pb-0.5 text-xs font-semibold text-white/85">
                {fmtDistance(status.distAlight)} away
              </p>
            )}
            {!riding && !isWalk && status.distBoard !== null && status.distBoard >= 80 &&
              (status.phase === "toBoard" || status.phase === "waiting") && (
              <p className="tnum shrink-0 pb-0.5 text-xs font-semibold text-white/85">
                {fmtDistance(status.distBoard)} away
              </p>
            )}
          </div>

          {(leg.path.length > 1 || walkProgress !== null) && (
            <div
              className="mt-1.5 h-[3px] overflow-hidden rounded-full bg-white/20"
              role="progressbar"
              aria-label="Journey progress"
              aria-valuemin={0}
              aria-valuemax={isWalk ? 100 : leg.path.length - 1}
              aria-valuenow={isWalk ? Math.round(walkProgress ?? 0) : Math.min(status.passedIndex ?? 0, leg.path.length - 1)}
            >
              <div
                className={`h-full rounded-full transition-[width] duration-700 ${
                  fired.passed ? "bg-[var(--danger)]" : "bg-[var(--accent)]"
                }`}
                style={{
                  width: isWalk
                    ? `${walkProgress ?? 0}%`
                    : `${Math.min(100, ((status.passedIndex ?? 0) / (leg.path.length - 1)) * 100)}%`,
                }}
              />
            </div>
          )}

          <div className="mt-2 text-[13px] leading-snug">
            {status.phase === "error" && isMetro ? (
              <p className="text-white/75">
                GPS drops on the metro — tap Boarded, then Next station as you pass
                each one. I'll warn you before <strong className="text-white" title={leg.alight}>{shortStopName(leg.alight)}</strong>.
              </p>
            ) : status.phase === "error" || status.note ? (
              <p className="text-white/75">{status.note}</p>
            ) : isWalk ? (
              <p className="text-white/75">
                {leg.nextBus
                  ? <>Then {leg.nextKind === "metro" ? "board" : "wait for"} the <strong className="text-white">{leg.nextBus}</strong>
                    {leg.nextTowards ? <> towards {shortStopName(leg.nextTowards)}</> : null} — alerts stay on.</>
                  : <>Alerts finish when you arrive.</>}
              </p>
            ) : !riding ? (
              <p className="text-white/75">
                {isMetro ? (
                  <>Board the <strong className="text-white">{metroLineName(leg.metroLine)}</strong> metro</>
                ) : (
                  <>Flag down {leg.alsoRoutes.length > 1
                    ? <>any of <strong className="text-white">{leg.alsoRoutes.join(", ")}</strong></>
                    : <>the <strong className="text-white">{leg.bus}</strong></>}</>
                )}
                {leg.towards ? <> towards {shortStopName(leg.towards)}</> : null} — I'll alert you
                before <strong className="text-white" title={leg.alight}>{shortStopName(leg.alight)}</strong>
                {isChange ? ", where you change" : ""}.
              </p>
            ) : (
              <p className="text-white/65">
                Get down at <strong className="text-white" title={leg.alight}>{shortStopName(leg.alight)}</strong>
                {status.nextStop && !fired.getdown && <> · next {stopWord} <span title={status.nextStop}>{shortStopName(status.nextStop)}</span></>}
                {isChange && <> · then the {leg.nextBus}
                  {leg.nextTowards ? ` towards ${shortStopName(leg.nextTowards)}` : ""}</>}
              </p>
            )}
            {autoNote && (
              <p className="mt-1 font-semibold text-[var(--teal)]">{autoNote} — alerts for the next leg are on.</p>
            )}
          </div>
        </div>

        {/* Pace/GPS and Boarded/Deboarded on the left; Ring and Voice
            stacked below each other on the right, as designed. Both
            are toggles: bright green is on, dark green is off. A walk
            leg shows walk time/distance here — never riding speed. */}
        <div className="mt-2.5 grid grid-cols-[1.15fr_1fr] items-end gap-2">
          <div className="flex min-w-0 flex-col items-start gap-2.5 text-[13px] leading-snug">
            <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-white">
              {isWalk ? (
                <span className="tnum">
                  {etaLabel
                    ? `${etaLabel} walk${status.routeDistAlight !== null ? ` · ${fmtWalkDistance(status.routeDistAlight)} to go` : ""}`
                    : leg.walkM
                      ? `~${leg.walkMin ?? "?"} mins walk · ${fmtWalkDistance(leg.walkM)}`
                      : `~${leg.walkMin ?? 4} mins to the platform`}
                </span>
              ) : riding && status.phase !== "error" ? (
                <>
                  <span className="tnum">
                    {etaLabel
                      ? `${etaLabel} ${moving ? "at this pace" : "away"}`
                      : "Calculating pace…"}
                  </span>
                  <span className="tnum rounded-full bg-[#06382a] px-1.5 py-px text-[11px] font-bold text-[var(--teal)] ring-1 ring-[var(--teal)]/50">
                    {speedKmh !== null ? `${speedKmh} km/h` : "– km/h"}
                  </span>
                </>
              ) : (
                <span className="tnum">
                  {etaLabel
                    ? `${etaLabel} ride · ${stopsToGo} ${stopsToGo === 1 ? stopWord : stopsWord}`
                    : `${stopsToGo} ${stopsToGo === 1 ? stopWord : stopsWord} to ${shortStopName(leg.alight)}`}
                </span>
              )}
            </p>
            {status.accuracy !== null && status.phase !== "error" && (
              <p className={`tnum font-semibold ${stale ? "text-[var(--signal)]" : "text-[var(--teal)]"}`}>
                {stale && isMetro
                  ? "GPS lost on the metro · last known station kept"
                  : <>GPS ~{Math.round(status.accuracy)}m{stale ? " · hasn't updated — keep the app open" : ""}</>}
              </p>
            )}
            {isWalk ? (
              <button
                type="button"
                aria-label={leg.nextBus ? `I'm there, track my next leg` : "Arrived, finish alerts"}
                onClick={gotDown}
                className="font-display flex w-full items-center justify-center gap-1.5 rounded-[10px] bg-[var(--accent)] min-h-14 px-3 py-3 text-base font-extrabold text-white transition-transform active:scale-95"
              >
                <Footprints size={15} aria-hidden /> {leg.nextBus ? "I'm there" : "Arrived"}
              </button>
            ) : riding ? (
              <button
                type="button"
                aria-label={isChange ? "Deboarded, track my next leg" : "Deboarded, finish alerts"}
                onClick={gotDown}
                className="font-display w-full rounded-[10px] bg-[var(--danger)] min-h-14 px-3 py-3 text-base font-extrabold text-white transition-transform active:scale-95"
              >
                Deboarded
              </button>
            ) : status.phase === "error" && !isMetro ? (
              <button
                type="button"
                aria-label="Stop alerts"
                onClick={stopAlerts}
                className="font-display w-full rounded-[10px] bg-[var(--danger)] min-h-14 px-3 py-3 text-base font-extrabold text-white transition-transform active:scale-95"
              >
                Stop alerts
              </button>
            ) : (
              <button
                type="button"
                aria-label={isMetro ? "I'm on the metro, start tracking my station" : "I'm on the bus, start tracking my stop"}
                onClick={markOnBus}
                className="font-display flex w-full items-center justify-center gap-1.5 rounded-[10px] bg-[var(--accent)] min-h-14 px-3 py-3 text-base font-extrabold text-white transition-transform active:scale-95"
              >
                {isMetro ? <TrainFront size={15} aria-hidden /> : <Bus size={15} aria-hidden />} Boarded
              </button>
            )}
          </div>
          <div className="flex flex-col gap-2">
            <button
              type="button"
              aria-pressed={prefs.ring}
              aria-label={`Ring — ring sound ${prefs.ring ? "on" : "off"}, tap to turn ${prefs.ring ? "off" : "on"}`}
              onClick={toggleRing}
              className={`font-display flex items-center justify-center gap-1.5 rounded-[10px] min-h-14 px-3 py-3 text-base font-extrabold text-white transition-all active:scale-95 ${
                prefs.ring
                  ? "bg-[var(--accent)]"
                  : "bg-[#06382a] ring-1 ring-[var(--teal)]/60"
              }`}
            >
              <Bell size={15} aria-hidden /> Ring
            </button>
            <button
              type="button"
              aria-pressed={prefs.voice}
              aria-label={`Voice — spoken announcements ${prefs.voice ? "on" : "off"}, tap to turn ${prefs.voice ? "off" : "on"}`}
              onClick={toggleVoice}
              className={`font-display flex items-center justify-center gap-1.5 rounded-[10px] min-h-14 px-3 py-3 text-base font-extrabold text-white transition-all active:scale-95 ${
                prefs.voice
                  ? "bg-[var(--accent)]"
                  : "bg-[#06382a] ring-1 ring-[var(--teal)]/60"
              }`}
            >
              <Volume2 size={15} aria-hidden /> Voice
            </button>
          </div>
        </div>
        {!riding && (
          <button
            type="button"
            aria-label="Test alert before you board"
            onClick={testAlert}
            className="font-display mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-[10px] min-h-12 px-3 py-2.5 text-[15px] font-extrabold text-white ring-1 ring-white/35 transition-transform active:scale-95"
          >
            <BellRing size={15} aria-hidden /> Test alert before you board
          </button>
        )}
        {showBuzzNote && (
          <button
            type="button"
            aria-label="Dismiss note: iPhone Safari can't buzz, keep the silent switch off"
            onClick={() => setShowBuzzNote(false)}
            className="mt-2 block w-full text-left text-[12px] leading-snug text-white/60"
          >
            iPhone Safari can't buzz — Ring, Voice and the banner are your
            pocket alert. Keep the silent switch off. <span className="text-white/40">Tap to dismiss.</span>
          </button>
        )}
        {testNote && (
          <p className="mt-2 text-[12px] font-semibold leading-snug text-[var(--teal)]">{testNote}</p>
        )}
        {isMetro && riding && !fired.getdown && (
          <button
            type="button"
            aria-label="Mark next station passed"
            onClick={advanceStation}
            className="font-display mt-2.5 w-full rounded-[10px] min-h-12 px-3 py-2.5 text-[15px] font-extrabold text-white ring-1 ring-white/35 transition-transform active:scale-95"
          >
            Next station →
          </button>
        )}
      </section>
    </>
  );
}

/* ---------------- Place autocomplete field ---------------- */

function PlaceField({
  id, label, ariaLabel, value, onChange, onPick, placeholder,
}: {
  id: string;
  label: string;
  ariaLabel: string;
  value: string;
  onChange: (v: string) => void;
  onPick: (p: Endpoint) => void;
  placeholder: string;
}) {
  const [open, setOpen] = useState(false);
  const [debounced, setDebounced] = useState("");
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setDebounced(value.trim()), 280);
    return () => window.clearTimeout(timer.current);
  }, [value]);

  const results = useQuery({
    queryKey: ["places", debounced],
    queryFn: () => api.searchPlaces({ q: debounced }),
    enabled: open && debounced.length >= 2,
    staleTime: 60_000,
  });

  const places: Place[] = results.data?.places ?? [];
  const placeDisplay = shortStopNames(places.map((place) => place.name));

  return (
    <div className="relative">
      <label htmlFor={id} className="font-display block text-lg font-bold text-white">
        {label}
      </label>
      <div className="relative mt-1.5">
        <input
          {...FIELDS.searchPlaces.q}
          id={id}
          aria-label={ariaLabel}
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          onChange={(e) => { onChange(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onBlur={() => window.setTimeout(() => setOpen(false), 180)}
          className="min-h-12 w-full rounded-[14px] bg-[var(--field)] px-10 py-3 text-center text-[17px] font-semibold text-white outline-none ring-1 ring-white/30 transition-shadow placeholder:font-medium placeholder:text-white/75 focus:ring-2 focus:ring-[var(--teal)]"
        />
        {value && (
          <button
            type="button"
            aria-label={`Clear ${ariaLabel}`}
            onClick={() => onChange("")}
            className="absolute right-1.5 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full text-white/70 transition-transform active:scale-90"
          >
            <X size={17} />
          </button>
        )}
      </div>
      {open && debounced.length >= 2 && (
        <div className="card-shadow absolute inset-x-0 top-full z-30 mt-1.5 overflow-hidden rounded-[18px] bg-[var(--surface)] ring-1 ring-[var(--border)]">
          {results.isPending && <p className="px-4 py-3 text-sm text-[var(--dim)]">Searching stops…</p>}
          {results.isError && <p className="px-4 py-3 text-sm text-[var(--dim)]">Couldn't search right now. Keep typing or try again.</p>}
          {!results.isPending && places.length === 0 && !results.isError && (
            <p className="px-4 py-3 text-sm text-[var(--dim)]">No stop, station or place matches “{debounced}”. Try a nearby area or landmark.</p>
          )}
          {places.map((p, i) => (
            <button
              key={`${p.name}-${i}`}
              type="button"
              aria-label={`Choose ${p.name}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onPick({ label: p.name, query: p.name, lat: p.lat, lon: p.lon });
                setOpen(false);
              }}
              className="flex w-full items-center gap-3 border-t border-white/10 px-4 py-3 text-left first:border-t-0 active:bg-[var(--surface-2)]"
            >
              <span
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white"
                style={{
                  background: p.kind === "metro"
                    ? (METRO_LINE_COLORS[p.metroLines[0] ?? ""] ?? "#2563eb")
                    : "var(--teal-soft)",
                  color: p.kind === "metro" ? "#ffffff" : "var(--teal)",
                }}
              >
                {p.kind === "metro" ? <TrainFront size={15} aria-hidden /> : <MapPin size={15} />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2 font-semibold text-white" title={p.name}>
                  <span className="truncate">{placeDisplay[i]}</span>
                  {p.kind === "metro" && <MetroDots lines={p.metroLines} />}
                </span>
                <span className="block text-xs text-[var(--dim)]">
                  {p.kind === "metro"
                    ? `Metro station · ${p.metroLines.map((l) => metroLineName(l)).join(" + ")}`
                    : p.kind === "landmark" ? "Landmark" : "Bus stop"}
                  {p.tripsPerDay ? ` · ${p.tripsPerDay.toLocaleString("en-IN")} buses a day` : ""}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------------- Journey result ---------------- */

function LegRow({ leg, isFirstBus, alsoRoutes, display, nextLeg, immediateNextLeg, destinationName }: {
  leg: Leg;
  isFirstBus: boolean;
  alsoRoutes?: string[];
  display?: Map<string, string>;
  nextLeg?: Leg | null;
  immediateNextLeg?: Leg | null;
  destinationName?: string | null;
}) {
  const dn = (name: string | null | undefined) =>
    name ? (display?.get(name) ?? shortStopName(name)) : name;
  if (leg.kind === "walk") {
    return (
      <li className="relative flex gap-3.5 pb-6 pl-1">
        <span className={`z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full ring-1 ${
          leg.walkRole === "change"
            ? "bg-[var(--signal)] text-[var(--on-signal)] ring-[var(--signal)]"
            : "bg-[var(--ink)] text-[var(--dim)] ring-[var(--border)]"
        }`}>
          <Footprints size={16} />
        </span>
        <div className="min-w-0 pt-1">
          <WalkPill
            label={walkLegLabel(leg, nextLeg, destinationName, dn)}
            transfer={leg.walkRole === "change"}
          />
          {leg.walkRole === "change" && leg.walkMin !== null && leg.walkMin >= 8 && (
            <p className="mt-1.5 text-sm font-medium text-[var(--dim)]">
              A proper transfer walk — already counted in the total above.
            </p>
          )}
        </div>
      </li>
    );
  }
  const nextWalkLabel = immediateNextLeg?.kind === "walk"
    ? walkLegLabel(immediateNextLeg, nextLeg, destinationName, dn)
    : null;
  if (leg.kind === "metro") {
    const lineColor = METRO_LINE_COLORS[leg.metroLine ?? ""] ?? "#2563eb";
    return (
      <li className="relative flex gap-3.5 pb-6 pl-1">
        <span
          className="z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white"
          style={{ background: lineColor }}
        >
          <TrainFront size={17} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-3">
            <MetroBadge line={leg.metroLine} big={isFirstBus} />
            <div className="min-w-0">
              <p className="font-display truncate text-base font-extrabold leading-tight tracking-tight text-[var(--text)]" title={leg.towards ?? undefined}>
                towards {dn(leg.towards) ?? "—"}
              </p>
              <p className="tnum mt-0.5 text-sm text-[var(--dim)]">
                {leg.rideMin !== null && `~${leg.rideMin} min ride`}
                {leg.stops !== null && ` · ${leg.stops} ${leg.stops === 1 ? "station" : "stations"}`}
                {leg.everyMin !== null && leg.everyMin > 0 && ` · trains ${fmtEvery(leg.everyMin)}`}
              </p>
            </div>
          </div>
          <div className="mt-3.5 overflow-hidden rounded-2xl bg-[var(--ink)] px-4 py-3.5 text-[var(--on-ink)] ring-1 ring-white/15">
            <p className="flex items-center gap-2 text-[11px] font-black uppercase tracking-[0.18em]" style={{ color: lineColor === "#159947" ? "#2fd67a" : lineColor }}>
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: lineColor }} aria-hidden />
              {isFirstBus ? "Wait at this station" : "Change here — wait at"}
            </p>
            <p className="font-display mt-1.5 truncate text-[1.35rem] font-extrabold leading-tight tracking-tight" title={leg.board ?? undefined}>{dn(leg.board)}</p>
            <p className="mt-1 text-sm leading-relaxed text-white/70">
              Board the <strong className="text-white">{metroLineName(leg.metroLine)}</strong> metro
              heading towards <span title={leg.towards ?? undefined}>{dn(leg.towards)}</span>.
            </p>
            {(leg.firstWaitMin ?? 0) > 0 && leg.serviceFirstMin !== null && (
              <p className="tnum mt-1.5 text-sm font-semibold leading-relaxed text-[var(--signal)]">
                First train ~{fmtClockMin(leg.serviceFirstMin)} · ~{leg.firstWaitMin} min wait —
                counted in the total above.
              </p>
            )}
            {leg.boardLat !== null && leg.boardLon !== null && (
              <a
                href={walkDirectionsUrl(leg.boardLat, leg.boardLon)}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Walking directions to ${leg.board} metro station`}
                className="mt-3 inline-flex min-h-10 items-center gap-1.5 rounded-full bg-[var(--signal)] px-4 py-2 text-sm font-bold text-[var(--on-signal)] transition-transform active:scale-95"
              >
                <Navigation size={14} /> Walk me to this station
              </a>
            )}
          </div>
          <p className="mt-3 text-[var(--text)]">
            Get down at <strong className="font-display font-extrabold tracking-tight" title={leg.alight ?? undefined}>{dn(leg.alight)}</strong>
            {leg.stops !== null && <span className="text-[var(--dim)]"> — count {leg.stops} {leg.stops === 1 ? "station" : "stations"} from where you board</span>}
            {nextWalkLabel ? (
              <span className="font-semibold text-[var(--signal)]">, then {nextWalkLabel}
                {nextLeg?.kind === "metro" && <> for the {metroLineName(nextLeg.metroLine)} towards {dn(nextLeg.towards)}</>}
                {nextLeg?.kind === "bus" && <> for the {nextLeg.bus} bus</>}
              </span>
            ) : (
              <>
                {nextLeg?.kind === "metro" && (
                  <span className="text-[var(--dim)]">, then change for the {metroLineName(nextLeg.metroLine)} towards {dn(nextLeg.towards)}</span>
                )}
                {nextLeg?.kind === "bus" && (
                  <span className="text-[var(--dim)]">, then change for the {nextLeg.bus} bus</span>
                )}
              </>
            )}
          </p>
        </div>
      </li>
    );
  }
  return (
    <li className="relative flex gap-3.5 pb-6 pl-1">
      <span className="z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-white">
        <Bus size={17} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-3">
          <RouteBadge route={leg.bus ?? "?"} big={isFirstBus} />
          <div className="min-w-0">
            <p className="font-display truncate text-base font-extrabold leading-tight tracking-tight text-[var(--text)]" title={leg.towards ?? undefined}>
              towards {dn(leg.towards) ?? "—"}
            </p>
            <p className="tnum mt-0.5 text-sm text-[var(--dim)]">
              {leg.rideMin !== null && `~${leg.rideMin} min ride`}
              {leg.stops !== null && ` · ${leg.stops} ${leg.stops === 1 ? "stop" : "stops"}`}
              {leg.everyMin !== null && leg.everyMin > 0 && ` · ${fmtEvery(leg.everyMin)}`}
            </p>
          </div>
        </div>

        {/* The answer the whole app exists for, set like a destination
            board: ink panel, signal-yellow label, the stop name big. */}
        <div className="mt-3.5 overflow-hidden rounded-2xl bg-[var(--ink)] px-4 py-3.5 text-[var(--on-ink)] ring-1 ring-white/15">
          <p className="flex items-center gap-2 text-[11px] font-black uppercase tracking-[0.18em] text-[var(--signal)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--signal)]" aria-hidden />
            {isFirstBus ? "Wait at this stop" : "Change here — wait at"}
          </p>
          <p className="font-display mt-1.5 truncate text-[1.35rem] font-extrabold leading-tight tracking-tight" title={leg.board ?? undefined}>{dn(leg.board)}</p>
          {leg.boardHint && (
            <p className="mt-0.5 text-sm font-bold leading-snug text-[var(--signal)]">{leg.boardHint}</p>
          )}
          <p className="mt-1 text-sm leading-relaxed text-white/70">
            {alsoRoutes && alsoRoutes.length > 1 ? (
              <>Flag down <strong className="text-white">any of these</strong>:{" "}
              <strong className="text-white">{alsoRoutes.join(", ")}</strong>. They all stop at{" "}
              <span title={leg.alight ?? undefined}>{dn(leg.alight)}</span> — their boards show different final destinations, and that's fine.</>
            ) : (
              <>Flag down the <strong className="text-white">{leg.bus}</strong> heading towards <span title={leg.towards ?? undefined}>{dn(leg.towards)}</span>.
              {leg.alsoWorks.length > 0 && (
                <> Also works on this stretch: <strong className="text-white">{leg.alsoWorks.join(", ")}</strong>.</>
              )}</>
            )}
          </p>
          {(leg.firstWaitMin ?? 0) > 0 && leg.serviceFirstMin !== null && (
            <p className="tnum mt-1.5 text-sm font-semibold leading-relaxed text-[var(--signal)]">
              First bus ~{fmtClockMin(leg.serviceFirstMin)} · ~{leg.firstWaitMin} min wait —
              counted in the total above.
            </p>
          )}
          {leg.boardLat !== null && leg.boardLon !== null && (
            <a
              href={walkDirectionsUrl(leg.boardLat, leg.boardLon)}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Walking directions to ${leg.board} bus stop`}
              className="mt-3 inline-flex min-h-10 items-center gap-1.5 rounded-full bg-[var(--signal)] px-4 py-2 text-sm font-bold text-[var(--on-signal)] transition-transform active:scale-95"
            >
              <Navigation size={14} /> Walk me to this stop
            </a>
          )}
        </div>

        <p className="mt-3 text-[var(--text)]">
          Get down at <strong className="font-display font-extrabold tracking-tight" title={leg.alight ?? undefined}>{dn(leg.alight)}</strong>
          {leg.stops !== null && <span className="text-[var(--dim)]"> — count {leg.stops} {leg.stops === 1 ? "stop" : "stops"} from where you board</span>}
          {nextWalkLabel ? (
            <span className="font-semibold text-[var(--signal)]">, then {nextWalkLabel}
              {nextLeg?.kind === "metro" && <> for the {metroLineName(nextLeg.metroLine)} metro</>}
              {nextLeg?.kind === "bus" && <> for the {nextLeg.bus} bus</>}
            </span>
          ) : nextLeg?.kind === "metro" && (
            <span className="text-[var(--dim)]">, then take the {metroLineName(nextLeg.metroLine)} metro from {dn(nextLeg.board)} station</span>
          )}
        </p>
      </div>
    </li>
  );
}

/* ---------------- Route map ----------------
   The whole route on a real map: a line through every station the bus
   or metro passes, traced along the roads between bus stops (see
   tracePaths) and along the track between metro stations (see
   metro-track.ts), a tappable dot per station, and labelled pins for
   where to wait / change / get down, so stations can be spotted at a
   glance. */

type StationKind = "start" | "wait" | "change" | "alight" | "dest" | "stop" | "you" | "nearby";

interface MapStation {
  name: string;
  fullName?: string;
  lat: number;
  lng: number;
  kind: StationKind;
  badge?: string;
  detail?: string;
  /** Metro line colour for stations on a metro leg. */
  color?: string;
}

interface MapSegment {
  points: { lat: number; lng: number }[];
  kind: "bus" | "walk" | "metro";
  color?: string;
  /** Metro line id ("red" | "blue" | "green") so the segment can be
   *  drawn along that line's bundled track geometry. */
  metroLine?: string | null;
}

const LEG_COLORS = ["#0da678", "#e4572e", "#7c5cd6"];

const BADGE_STYLES: Record<string, { bg: string; fg: string }> = {
  start: { bg: "#06382a", fg: "#ffffff" },
  dest: { bg: "#06382a", fg: "#ffffff" },
  wait: { bg: "#f7b955", fg: "#2a1a00" },
  change: { bg: "#f7b955", fg: "#2a1a00" },
  alight: { bg: "#0da678", fg: "#ffffff" },
  you: { bg: "#2563eb", fg: "#ffffff" },
  nearby: { bg: "#06382a", fg: "#f7b955" },
};

function markerHtml(station: MapStation, selected: boolean): string {
  const dotColor = selected ? "#e4572e" : station.color ?? (station.kind === "stop" ? "#0da678" : "#06382a");
  const dotSize = selected ? 16 : station.kind === "stop" ? 11 : 13;
  const dot = `<span style="display:block;width:${dotSize}px;height:${dotSize}px;border-radius:9999px;background:${selected ? "#e4572e" : "#ffffff"};border:3px solid ${dotColor};box-shadow:0 1px 4px rgba(12,36,27,.45);transform:translateY(50%);box-sizing:border-box"></span>`;
  if (!station.badge) {
    // Generous invisible touch target around the small station dot.
    return `<span style="display:flex;align-items:flex-end;justify-content:center;width:30px;height:30px;cursor:pointer">${dot}</span>`;
  }
  const style = BADGE_STYLES[station.kind] ?? BADGE_STYLES.start!;
  const bg = selected ? "#e4572e" : style.bg;
  const fg = selected ? "#ffffff" : style.fg;
  return `<span style="display:flex;flex-direction:column;align-items:center;cursor:pointer"><span style="background:${bg};color:${fg};font:800 10px/1 system-ui,sans-serif;letter-spacing:.06em;padding:5px 8px;border-radius:9999px;white-space:nowrap;box-shadow:0 2px 6px rgba(12,36,27,.4);border:2px solid #ffffff">${station.badge}</span>${dot}</span>`;
}

function RouteMap({
  stations, segments, height = 320, selected, onSelect, hint, legend,
}: {
  stations: MapStation[];
  segments: MapSegment[];
  height?: number;
  selected: number | null;
  onSelect: (index: number | null) => void;
  hint: string;
  legend?: ReactNode;
}) {
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => { setUnavailable(false); }, [stations]);

  const places = useMemo(
    () => stations.map((s) => ({ label: s.name, lat: s.lat, lng: s.lng })),
    [stations],
  );

  // Trace each segment along its real path instead of joining the
  // station dots with straight lines that cut across blocks: bus legs
  // along roads (car profile) and walks on foot via tracePaths, metro
  // legs along the bundled track geometry for their line (instant and
  // offline — see metro-track.ts). Until a road trace lands — or if it
  // fails — the straight line shows faintly so the route is never
  // missing; a metro leg whose track slice fails falls back to a
  // smooth curve through its stations, drawn faintly, never a chord.
  const traceSignature = useMemo(
    () => segments
      .map((seg) => `${seg.kind}:${seg.metroLine ?? ""}:${seg.points.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(";")}`)
      .join("|"),
    [segments],
  );
  const traceQuery = useQuery({
    queryKey: ["trace-paths", traceSignature],
    queryFn: () => api.tracePaths({
      paths: segments
        .map((seg, i) => ({ seg, i }))
        .filter(({ seg }) => seg.points.length >= 2 && seg.kind !== "metro")
        .map(({ seg, i }) => ({
          id: String(i),
          profile: seg.kind === "bus" ? ("car" as const) : ("foot" as const),
          points: seg.points.map((p) => ({ lat: p.lat, lon: p.lng })),
        })),
    }),
    enabled: segments.some((seg) => seg.points.length >= 2 && seg.kind !== "metro"),
    staleTime: 24 * 60 * 60 * 1000,
    retry: 1,
  });
  const tracedByIndex = useMemo(() => {
    const map = new Map<number, { lat: number; lng: number }[]>();
    for (const p of traceQuery.data?.paths ?? []) {
      if (p.geometry.length >= 2) {
        map.set(Number(p.id), p.geometry.map((g) => ({ lat: g.lat, lng: g.lon })));
      }
    }
    return map;
  }, [traceQuery.data]);
  const anyTraced = tracedByIndex.size > 0;

  const overlays = useMemo(() => {
    const usable = segments
      .map((seg, i) => {
        if (seg.kind === "metro") {
          const metro = metroSegmentGeometry(seg.metroLine, seg.points);
          return { seg, geometry: metro.points, traced: metro.onTrack };
        }
        const traced = tracedByIndex.get(i);
        return { seg, geometry: traced ?? seg.points, traced: traced !== undefined };
      })
      .filter(({ seg }) => seg.points.length >= 2);
    if (usable.length === 0) return undefined;
    return [{
      id: "route-line",
      data: {
        type: "FeatureCollection",
        features: usable.map(({ seg, geometry, traced }) => ({
          type: "Feature",
          properties: {
            kind: seg.kind,
            color: seg.color ?? LEG_COLORS[0],
            traced,
          },
          geometry: {
            type: "LineString",
            coordinates: geometry.map((p) => [p.lng, p.lat]),
          },
        })),
      },
      layers: [
        {
          id: "route-line-casing", type: "line", source: "route-line",
          filter: ["!=", ["get", "kind"], "walk"],
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": "#ffffff", "line-width": 7.5,
            "line-opacity": ["case", ["get", "traced"], 0.9, 0.45],
          },
        },
        {
          id: "route-line-vehicle", type: "line", source: "route-line",
          filter: ["!=", ["get", "kind"], "walk"],
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": ["get", "color"], "line-width": 4.5,
            "line-opacity": ["case", ["get", "traced"], 1, 0.45],
          },
        },
        {
          id: "route-line-walk", type: "line", source: "route-line",
          filter: ["==", ["get", "kind"], "walk"],
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": "#5d6f64", "line-width": 3, "line-dasharray": [0.1, 1.6],
            "line-opacity": ["case", ["get", "traced"], 1, 0.5],
          },
        },
      ],
    }];
  }, [segments, tracedByIndex]);

  if (stations.length === 0) return null;
  const chosen = selected !== null ? stations[selected] : undefined;

  if (unavailable) {
    return (
      <div className="rounded-2xl bg-[var(--surface)] px-4 py-3 ring-1 ring-[var(--border)]">
        <p className="text-sm font-semibold text-[var(--text)]">Stations on this route</p>
        <ol className="mt-1.5 space-y-1 text-sm text-[var(--dim)]">
          {stations.map((s, i) => (
            <li key={i} title={s.fullName ?? s.name}>{i + 1}. {s.name}{s.detail ? ` — ${s.detail}` : ""}</li>
          ))}
        </ol>
      </div>
    );
  }

  return (
    <div>
      <div className="overflow-hidden rounded-[20px] ring-2 ring-[var(--accent)]/70">
        <MapViewer
          places={places}
          overlays={overlays}
          marker={(_place, index, isSelected) => {
            const station = stations[index];
            return station ? markerHtml(station, isSelected) : "";
          }}
          selectedIndex={selected}
          onSelectPlace={onSelect}
          onUnavailable={() => setUnavailable(true)}
          className="w-full"
          style={{ height }}
        />
      </div>
      <div
        aria-live="polite"
        className="mt-2.5 flex min-h-12 items-center gap-2.5 rounded-2xl bg-[var(--ink)] px-4 py-2.5 text-[var(--on-ink)] ring-1 ring-white/15"
      >
        <MapPin size={16} className="shrink-0 text-[var(--signal)]" />
        {chosen ? (
          <p className="min-w-0 text-sm">
            <strong className="font-display font-extrabold tracking-tight" title={chosen.fullName ?? chosen.name}>{chosen.name}</strong>
            {chosen.detail && <span className="text-white/65"> · {chosen.detail}</span>}
          </p>
        ) : (
          <p className="text-sm text-white/65">{hint}</p>
        )}
      </div>
      {legend}
      {anyTraced && segments.some((seg) => seg.kind === "bus") && (
        <p className="mt-1.5 text-xs text-[var(--dim)]">
          The bus line follows the roads between stops, the way the bus actually goes
          {segments.some((seg) => seg.kind === "metro")
            ? ", and the metro line follows the track between stations."
            : "."}
        </p>
      )}
    </div>
  );
}

function JourneyMap({ plan, option, display }: {
  plan: Plan;
  option: Option;
  display?: Map<string, string>;
}) {
  type StripItem =
    | { type: "station"; stationIndex: number }
    | {
        type: "walk";
        leg: Leg;
        label: string;
        fullLabel: string;
        targetStationIndex: number | null;
      };
  const { stations, segments, stripItems } = useMemo(() => {
    const dn = (name: string | null | undefined) =>
      name ? (display?.get(name) ?? shortStopName(name)) : name;
    const sts: MapStation[] = [];
    const segs: MapSegment[] = [];
    const strip: StripItem[] = [];
    const busLegs = option.legs.filter((l) => l.kind !== "walk");
    const firstBoard = busLegs[0]?.board?.toLowerCase();
    const lastAlight = busLegs[busLegs.length - 1]?.alight?.toLowerCase();
    const pushStation = (station: MapStation) => {
      sts.push(station);
      strip.push({ type: "station", stationIndex: sts.length - 1 });
    };

    if (plan.fromLat !== null && plan.fromLon !== null &&
        (plan.fromName ?? "").toLowerCase() !== firstBoard) {
      pushStation({
        name: dn(plan.fromName) ?? "Start", fullName: plan.fromName ?? undefined,
        lat: plan.fromLat, lng: plan.fromLon,
        kind: "start", badge: "START", detail: "You start here",
      });
    }

    let prevPoint: { lat: number; lng: number } | null =
      plan.fromLat !== null && plan.fromLon !== null
        ? { lat: plan.fromLat, lng: plan.fromLon } : null;

    let busColorIdx = 0;
    let vehicleIdx = 0;
    option.legs.forEach((leg, legIdx) => {
      const nextVehicle =
        option.legs.slice(legIdx + 1).find((l) => l.kind !== "walk") ?? null;
      if (leg.kind === "walk") {
        // The walk gets its own node in the strip, between the
        // station you leave and the one you head to — never hidden
        // inside a generic change marker.
        strip.push({
          type: "walk",
          leg,
          label: walkLegLabel(leg, nextVehicle, plan.toName, dn),
          fullLabel: walkLegLabel(leg, nextVehicle, plan.toName, (n) => n),
          targetStationIndex: null,
        });
        return;
      }
      const path = leg.path.length >= 2
        ? leg.path
        : [
            ...(leg.board && leg.boardLat !== null && leg.boardLon !== null
              ? [{ name: leg.board, lat: leg.boardLat, lon: leg.boardLon }] : []),
            ...(leg.alight && leg.alightLat !== null && leg.alightLon !== null
              ? [{ name: leg.alight, lat: leg.alightLat, lon: leg.alightLon }] : []),
          ];
      if (path.length === 0) {
        vehicleIdx++;
        return;
      }
      const boardPt = path[0]!;
      if (prevPoint && (Math.abs(prevPoint.lat - boardPt.lat) > 0.0004 ||
          Math.abs(prevPoint.lng - boardPt.lon) > 0.0004)) {
        segs.push({ kind: "walk", points: [prevPoint, { lat: boardPt.lat, lng: boardPt.lon }] });
      }
      segs.push({
        kind: leg.kind === "metro" ? "metro" : "bus",
        color: leg.kind === "metro"
          ? (METRO_LINE_COLORS[leg.metroLine ?? ""] ?? "#2563eb")
          : LEG_COLORS[busColorIdx++ % LEG_COLORS.length],
        metroLine: leg.kind === "metro" ? leg.metroLine : null,
        points: path.map((p) => ({ lat: p.lat, lng: p.lon })),
      });
      const prevLeg = option.legs[legIdx - 1];
      const immediateNextLeg = option.legs[legIdx + 1];
      const arriveWalkLabel = prevLeg?.kind === "walk"
        ? walkLegLabel(prevLeg, leg, plan.toName, dn)
        : null;
      const leaveWalkLabel = immediateNextLeg?.kind === "walk"
        ? walkLegLabel(immediateNextLeg, nextVehicle, plan.toName, dn)
        : null;
      const thisVehicleIdx = vehicleIdx;
      path.forEach((p, i) => {
        const isBoard = i === 0;
        const isAlight = i === path.length - 1;
        pushStation({
          name: dn(p.name) ?? p.name, fullName: p.name, lat: p.lat, lng: p.lon,
          kind: isBoard ? (thisVehicleIdx === 0 ? "wait" : "change") : isAlight ? "alight" : "stop",
          badge: isBoard ? (thisVehicleIdx === 0 ? "WAIT HERE" : "CHANGE") : isAlight ? "GET DOWN" : undefined,
          color: leg.kind === "metro"
            ? (METRO_LINE_COLORS[leg.metroLine ?? ""] ?? "#2563eb")
            : undefined,
          detail: isBoard
            ? `${thisVehicleIdx === 0 ? "Wait here" : "Change here"} for the ${leg.kind === "metro" ? `${metroLineName(leg.metroLine)} metro` : leg.bus} towards ${dn(leg.towards) ?? "—"}${arriveWalkLabel ? ` · after ${arriveWalkLabel}` : ""}`
            : isAlight
              ? `Get down here${leaveWalkLabel ? `, then ${leaveWalkLabel}` : thisVehicleIdx < busLegs.length - 1 ? `, then change for the ${busLegs[thisVehicleIdx + 1]?.kind === "metro" ? `${metroLineName(busLegs[thisVehicleIdx + 1]?.metroLine)} metro` : busLegs[thisVehicleIdx + 1]?.bus}` : ""}`
              : `On the ${leg.kind === "metro" ? metroLineName(leg.metroLine) : leg.bus} · ${path.length - 1 - i} ${path.length - 1 - i === 1 ? (leg.kind === "metro" ? "station" : "stop") : (leg.kind === "metro" ? "stations" : "stops")} before ${dn(leg.alight)}`,
        });
      });
      vehicleIdx++;
      const last = path[path.length - 1]!;
      prevPoint = { lat: last.lat, lng: last.lon };
    });

    if (busLegs.length === 0 &&
        plan.fromLat !== null && plan.fromLon !== null &&
        plan.toLat !== null && plan.toLon !== null) {
      segs.push({
        kind: "walk",
        points: [
          { lat: plan.fromLat, lng: plan.fromLon },
          { lat: plan.toLat, lng: plan.toLon },
        ],
      });
    }

    if (plan.toLat !== null && plan.toLon !== null &&
        (plan.toName ?? "").toLowerCase() !== lastAlight) {
      if (prevPoint && busLegs.length > 0 &&
          (Math.abs(prevPoint.lat - plan.toLat) > 0.0004 ||
           Math.abs(prevPoint.lng - plan.toLon) > 0.0004)) {
        segs.push({ kind: "walk", points: [prevPoint, { lat: plan.toLat, lng: plan.toLon }] });
      }
      const lastLeg = option.legs[option.legs.length - 1];
      const arriveWalkLabel = lastLeg?.kind === "walk"
        ? walkLegLabel(lastLeg, null, plan.toName, dn)
        : null;
      pushStation({
        name: dn(plan.toName) ?? "Destination", fullName: plan.toName ?? undefined,
        lat: plan.toLat, lng: plan.toLon,
        kind: "dest", badge: "END",
        detail: `Your destination${arriveWalkLabel ? ` · after ${arriveWalkLabel}` : ""}`,
      });
    }
    // Tapping a walk node spots the station it leads to (or, for the
    // last stretch, the destination) on the map.
    strip.forEach((item, i) => {
      if (item.type !== "walk") return;
      const isStation = (
        x: StripItem,
      ): x is Extract<StripItem, { type: "station" }> => x.type === "station";
      const next = strip.slice(i + 1).find(isStation);
      const prev = strip.slice(0, i).reverse().find(isStation);
      item.targetStationIndex = next?.stationIndex ?? prev?.stationIndex ?? null;
    });
    return { stations: sts, segments: segs, stripItems: strip };
  }, [plan, option, display]);

  const waitIndex = stations.findIndex((s) => s.kind === "wait");
  const [selected, setSelected] = useState<number | null>(waitIndex >= 0 ? waitIndex : null);
  useEffect(() => {
    setSelected(waitIndex >= 0 ? waitIndex : null);
    // Reset only when a new journey option is shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [option]);

  if (stations.length < 2) return null;
  const busLegs = option.legs.filter((l) => l.kind !== "walk");
  let legendBusIdx = 0;

  return (
    <div>
      <p className="mb-2.5 flex items-baseline justify-between gap-3">
        <span className="font-display text-sm font-extrabold tracking-tight">Route map</span>
        <span className="tnum text-xs font-medium text-[var(--dim)]">{stations.length} stations on the way</span>
      </p>
      <RouteMap
        stations={stations}
        segments={segments}
        height={330}
        selected={selected}
        onSelect={setSelected}
        hint="Tap any station dot on the map to see its name."
        legend={
          <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-medium text-[var(--dim)]">
            {busLegs.map((leg, i) => (
              <span key={i} className="flex items-center gap-1.5">
                <span
                  className="h-1 w-6 rounded-full"
                  style={{
                    background: leg.kind === "metro"
                      ? (METRO_LINE_COLORS[leg.metroLine ?? ""] ?? "#2563eb")
                      : LEG_COLORS[legendBusIdx++ % LEG_COLORS.length],
                  }}
                  aria-hidden
                />
                {leg.kind === "metro" ? metroLineName(leg.metroLine) : `${leg.bus} route`}
              </span>
            ))}
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-white ring-[3px] ring-[var(--teal)]" aria-hidden />
              station
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-0 w-6 border-t-[3px] border-dotted border-[var(--dim)]" aria-hidden />
              walk
            </span>
          </div>
        }
      />
      {/* The journey as a metro line diagram: stations on a line, in
          order, scrollable sideways the way the bus travels, with a
          walk node wherever a walk leg sits between two stations.
          Tapping a station (or a walk) spots it on the map above.
          Every item gets an equal column (at least 5.75rem, growing
          to fill the card when there is room), so the line can end
          exactly at the first and last centres — half a column in
          from each end — instead of running on past the final stop.
          The equal top/bottom padding keeps the circles' rings clear
          of the scroll box edge, and 1rem of end padding keeps the
          first/last labels off the viewport edges when scrolled. */}
      <div
        className="no-scrollbar mt-2 overflow-x-auto"
        aria-label="Stations and walks in order"
      >
        <div
          className="relative flex px-4 py-2.5"
          style={{ width: `max(100%, calc(${stripItems.length} * 5.75rem + 2rem))` }}
        >
          <span
            className="absolute top-[calc(0.625rem+8.5px)] h-[3px] rounded-full bg-white/70"
            style={{
              left: `calc(1rem + (100% - 2rem) / ${stripItems.length * 2})`,
              right: `calc(1rem + (100% - 2rem) / ${stripItems.length * 2})`,
            }}
            aria-hidden
          />
          {stripItems.map((item, i) => {
            if (item.type === "walk") {
              const isTransfer = item.leg.walkRole === "change";
              const isSelected =
                item.targetStationIndex !== null && selected === item.targetStationIndex;
              return (
                <button
                  key={`walk-${i}`}
                  type="button"
                  aria-pressed={isSelected}
                  aria-label={`${item.fullLabel}. Spot it on the map`}
                  title={item.fullLabel}
                  onClick={() => setSelected(item.targetStationIndex)}
                  className="group relative flex flex-[1_0_5.75rem] flex-col items-center px-1.5 text-center"
                >
                  <span className="flex h-5 items-center justify-center" aria-hidden>
                    <span
                      className={`relative z-10 flex h-5 w-5 items-center justify-center rounded-full ring-[3px] ring-white transition-transform group-active:scale-90 ${
                        isTransfer
                          ? "bg-[var(--signal)] text-[var(--on-signal)]"
                          : "bg-[var(--ink)] text-[var(--dim)]"
                      }`}
                    >
                      <Footprints size={11} strokeWidth={2.75} />
                    </span>
                  </span>
                  <span
                    className={`tnum mt-2.5 line-clamp-4 min-h-[2.55rem] text-[11px] font-extrabold leading-snug ${
                      isTransfer ? "text-[var(--signal)]" : "text-[var(--text)]"
                    }`}
                  >
                    {item.label}
                  </span>
                  <span className="mt-auto pt-1.5 text-[8.5px] font-black uppercase leading-3 tracking-[0.08em] text-[var(--dim)]">
                    {isTransfer ? "Transfer walk" : item.leg.walkRole === "access" ? "Walk first" : "Walk last"}
                  </span>
                </button>
              );
            }
            const s = stations[item.stationIndex];
            if (!s) return null;
            const stationIndex = item.stationIndex;
            const isKey = s.kind === "wait" || s.kind === "change" || s.kind === "alight";
            return (
              <button
                key={`${s.name}-${i}`}
                type="button"
                aria-pressed={selected === stationIndex}
                aria-label={`Spot ${s.fullName ?? s.name} on the map`}
                title={s.fullName ?? s.name}
                onClick={() => setSelected(stationIndex)}
                className="group relative flex flex-[1_0_5.75rem] flex-col items-center px-1.5 text-center"
              >
                <span className="flex h-5 items-center justify-center" aria-hidden>
                  <span
                    className={`relative z-10 rounded-full transition-transform group-active:scale-90 ${
                      selected === stationIndex || s.kind === "wait" || s.kind === "change"
                        ? "h-5 w-5 bg-[var(--signal)] ring-[3px] ring-white"
                        : s.kind === "alight"
                          ? "h-5 w-5 bg-[var(--accent)] ring-[3px] ring-white"
                          : "h-3.5 w-3.5 bg-[#06382a] ring-[3px] ring-white"
                    }`}
                    style={s.color && selected !== stationIndex && s.kind === "stop"
                      ? { background: s.color }
                      : undefined}
                  />
                </span>
                <span
                  className={`mt-2.5 line-clamp-4 min-h-[2.55rem] text-[11px] leading-snug ${
                    selected === stationIndex
                      ? "font-extrabold text-[var(--signal)]"
                      : isKey
                        ? "font-bold text-[var(--text)]"
                        : "font-medium text-[var(--dim)]"
                  }`}
                >
                  {s.name}
                </span>
                <span className="mt-auto pt-1.5 text-[9px] font-black uppercase leading-3 tracking-[0.14em] text-[var(--dim)]">
                  {s.kind === "wait" ? "Wait" : s.kind === "change" ? "Change" : s.kind === "alight" ? "Get down" : ""}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function RouteStopsMap({
  route, towards, stops, selected, onSelect, color, segmentKind = "bus", metroLine = null,
}: {
  route: string;
  towards: string | null;
  stops: { name: string; lat: number | null; lon: number | null }[];
  selected: number | null;
  onSelect: (index: number | null) => void;
  color?: string;
  segmentKind?: "bus" | "metro";
  metroLine?: string | null;
}) {
  const { stations, segments, indexMap } = useMemo(() => {
    const display = stopDisplayNames([...stops.map((s) => s.name), towards]);
    const dn = (name: string | null | undefined) =>
      name ? (display.get(name) ?? shortStopName(name)) : name;
    const sts: MapStation[] = [];
    const idx: number[] = [];
    stops.forEach((s, i) => {
      if (s.lat === null || s.lon === null) return;
      idx.push(i);
      sts.push({
        name: dn(s.name) ?? s.name, fullName: s.name, lat: s.lat, lng: s.lon,
        kind: i === 0 ? "start" : i === stops.length - 1 ? "dest" : "stop",
        badge: i === 0 ? "START" : i === stops.length - 1 ? "END" : undefined,
        color: segmentKind === "metro" ? color : undefined,
        detail: `${segmentKind === "metro" ? "Station" : "Stop"} ${i + 1} of ${stops.length} on the ${route}${towards ? ` towards ${dn(towards)}` : ""}`,
      });
    });
    return {
      stations: sts,
      indexMap: idx,
      segments: sts.length >= 2
        ? [{
            kind: segmentKind,
            color: color ?? LEG_COLORS[0],
            metroLine: segmentKind === "metro" ? metroLine : null,
            points: sts.map((s) => ({ lat: s.lat, lng: s.lng })),
          }]
        : [],
    };
  }, [route, towards, stops, color, segmentKind, metroLine]);

  if (stations.length < 2) return null;
  const mapSelected = selected !== null ? indexMap.indexOf(selected) : -1;
  return (
    <div className="mt-4">
      <p className="mb-2.5 flex items-baseline justify-between gap-3">
        <span className="font-display text-sm font-extrabold tracking-tight">Route map</span>
        <span className="tnum text-xs font-medium text-[var(--dim)]">all {stations.length} stations</span>
      </p>
      <RouteMap
        stations={stations}
        segments={segments}
        height={330}
        selected={mapSelected >= 0 ? mapSelected : null}
        onSelect={(i) => onSelect(i === null ? null : (indexMap[i] ?? null))}
        hint={`Tap any station dot to spot it, or tap a stop in the list below.`}
      />
    </div>
  );
}

function NearbyMap({
  coords, stops, selected, onSelect,
}: {
  coords: { lat: number; lon: number };
  stops: { name: string; lat: number | null; lon: number | null; walkM: number | null; walkMin: number | null; routesCount: number | null; kind?: string; metroLines?: string[] }[];
  selected: number | null;
  onSelect: (index: number | null) => void;
}) {
  const { stations, segments, indexMap } = useMemo(() => {
    const sts: MapStation[] = [{
      name: "You are here", lat: coords.lat, lng: coords.lon,
      kind: "you", badge: "YOU", detail: "Your current location",
    }];
    const idx: number[] = [];
    const segs: MapSegment[] = [];
    const display = stopDisplayNames(stops.map((s) => s.name));
    stops.forEach((s, i) => {
      if (s.lat === null || s.lon === null) return;
      idx.push(i);
      sts.push({
        name: display.get(s.name) ?? shortStopName(s.name), fullName: s.name,
        lat: s.lat, lng: s.lon, kind: "nearby", badge: String(i + 1),
        color: s.kind === "metro"
          ? (METRO_LINE_COLORS[s.metroLines?.[0] ?? ""] ?? "#2563eb")
          : undefined,
        detail: [
          s.walkM !== null ? `${s.walkM >= 1000 ? `${(s.walkM / 1000).toFixed(1)} km` : `${s.walkM} m`} away` : null,
          s.walkMin !== null ? `${s.walkMin} min walk` : null,
          s.kind === "metro"
            ? `Metro · ${(s.metroLines ?? []).map((l) => metroLineName(l)).join(" + ")}`
            : s.routesCount !== null ? `${s.routesCount} routes` : null,
        ].filter(Boolean).join(" · "),
      });
      segs.push({
        kind: "walk",
        points: [
          { lat: coords.lat, lng: coords.lon },
          { lat: s.lat, lng: s.lon },
        ],
      });
    });
    return { stations: sts, segments: segs, indexMap: idx };
  }, [coords, stops]);

  if (stations.length < 2) return null;
  const mapSelected = selected !== null ? indexMap.indexOf(selected) : -1;
  return (
    <div className="mt-4">
      <p className="mb-2.5 flex items-baseline justify-between gap-3">
        <span className="font-display text-sm font-extrabold tracking-tight">Stops around you</span>
        <span className="text-xs font-medium text-[var(--dim)]">numbers match the list</span>
      </p>
      <RouteMap
        stations={stations}
        segments={segments}
        height={300}
        selected={mapSelected >= 0 ? mapSelected + 1 : null}
        onSelect={(i) => onSelect(i === null || i === 0 ? null : (indexMap[i - 1] ?? null))}
        hint="Tap a numbered pin to see which stop it is."
      />
    </div>
  );
}

function OptionCard({
  plan, option, index, onStartAlerts,
}: {
  plan: Plan;
  option: Option;
  index: number;
  onStartAlerts: (plan: Plan, option: Option) => void;
}) {
  const [expanded, setExpanded] = useState(index === 0);
  const busLegs = option.legs.filter((l) => l.kind !== "walk");
  const firstBus = busLegs[0];
  const hasMetro = busLegs.some((l) => l.kind === "metro");
  const isDirect = option.changes === 0 && busLegs.length === 1 && firstBus?.kind === "bus";
  const isWalk = busLegs.length === 0;
  let busSeen = 0;

  const display = stopDisplayNames([
    plan.fromName, plan.toName,
    ...busLegs.flatMap((leg) => [
      leg.board, leg.alight, leg.towards,
      ...leg.path.map((stop) => stop.name),
    ]),
    ...option.legs.map((leg) => leg.walkTo),
    ...option.directRoutes.map((r) => r.towards),
  ]);
  const dn = (name: string | null | undefined) =>
    name ? (display.get(name) ?? shortStopName(name)) : name;

  const legLabel = (leg: Leg) =>
    leg.kind === "metro" ? `the ${metroLineName(leg.metroLine)} metro` : `the ${leg.bus}`;
  // Every walk leg named in the summary too, not just in the pills:
  // a transfer trek should be impossible to miss on a collapsed card.
  const walkLabels = option.legs.flatMap((leg, i) =>
    leg.kind === "walk"
      ? [walkLegLabel(
          leg,
          option.legs.slice(i + 1).find((l) => l.kind !== "walk") ?? null,
          plan.toName,
          dn,
        )]
      : [],
  );
  const walkLabelsFull = option.legs.flatMap((leg, i) =>
    leg.kind === "walk"
      ? [walkLegLabel(
          leg,
          option.legs.slice(i + 1).find((l) => l.kind !== "walk") ?? null,
          plan.toName,
          (n) => n,
        )]
      : [],
  );
  const walkClause = !isWalk && walkLabels.length > 0
    ? ` Includes ${walkLabels.join("; ")}.`
    : "";
  const walkClauseFull = !isWalk && walkLabelsFull.length > 0
    ? ` Includes ${walkLabelsFull.join("; ")}.`
    : "";
  const summary = (isWalk
    ? `It's a short hop — about ${fmtDuration(option.totalMin)} on foot.`
    : firstBus
      ? isDirect && option.directRoutes.length > 1
        ? `Wait at ${dn(firstBus.board)} and flag down any of ${option.directRoutes.map((r) => r.route).join(", ")} — they all stop at ${dn(firstBus.alight)}, even though their boards show different final destinations.`
        : `Wait at ${dn(firstBus.board)} for ${legLabel(firstBus)} towards ${dn(firstBus.towards)}${busLegs.length > 1 ? `, then ${busLegs.slice(1).map((l) => legLabel(l)).join(", then ")}` : ""}. Get down at ${dn(busLegs[busLegs.length - 1]?.alight)}.`
      : "") + walkClause;
  // The aria-label keeps the full timetable names.
  const summaryFull = (isWalk || !firstBus
    ? summary
    : isDirect && option.directRoutes.length > 1
      ? `Wait at ${firstBus.board} and flag down any of ${option.directRoutes.map((r) => r.route).join(", ")} — they all stop at ${firstBus.alight}, even though their boards show different final destinations.`
      : `Wait at ${firstBus.board} for ${legLabel(firstBus)} towards ${firstBus.towards}. Get down at ${busLegs[busLegs.length - 1]?.alight}.`) + walkClauseFull;

  return (
    <section className={`rise-in overflow-hidden rounded-[22px] bg-[var(--surface)] ring-1 ${isDirect ? "ring-2 ring-[var(--accent)]" : "ring-[var(--border)]"}`}>
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={`${option.label}: about ${fmtDuration(option.totalMin)}. ${summaryFull} ${expanded ? "Hide" : "Show"} directions`}
        onClick={() => setExpanded((v) => !v)}
        className="block w-full p-4 text-left sm:p-5"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-black uppercase tracking-[0.12em] ${isDirect || isWalk ? "bg-[var(--accent)] text-white" : "bg-white/10 text-[var(--dim)]"}`}
            >
              {(isDirect || isWalk) && <Check size={12} strokeWidth={3.5} aria-hidden />}
              {option.label}
            </span>
            {option.everyMin !== null && option.everyMin > 0 && (
              <p className="tnum mt-2 text-sm font-semibold text-[var(--dim)]">
                {firstBus?.kind === "metro" ? "Metro trains" : "A bus"} {fmtEvery(option.everyMin)}
                {option.nextBusAt && <> · next around <span className="text-[var(--text)]">{fmtTime(option.nextBusAt)}</span></>}
              </p>
            )}
          </div>
          <div className="shrink-0 text-right">
            <p className="tnum font-display text-[1.75rem] font-black leading-none tracking-tight text-[var(--text)]">
              ~{fmtDuration(option.totalMin)}
            </p>
            <p className="mt-1 text-xs font-medium text-[var(--dim)]">door to door</p>
          </div>
        </div>

        {/* The whole journey in sequence: vehicle badges with each
            walk leg as its own pill between them, so a transfer walk
            is never hidden inside a "1 change" pill or an aggregated
            "N min walking" total. */}
        {option.legs.length > 0 && (
          <div className="mt-3.5 flex flex-wrap items-center gap-1.5">
            {option.legs.map((leg, i) => {
              if (leg.kind === "walk") {
                return (
                  <WalkPill
                    key={i}
                    transfer={leg.walkRole === "change"}
                    label={walkLegLabel(
                      leg,
                      option.legs.slice(i + 1).find((l) => l.kind !== "walk") ?? null,
                      plan.toName,
                      dn,
                    )}
                  />
                );
              }
              const vehicleIndex = option.legs
                .slice(0, i)
                .filter((l) => l.kind !== "walk").length;
              const walkBefore = option.legs[i - 1]?.kind === "walk";
              return (
                <span key={i} className="flex flex-wrap items-center gap-1.5">
                  {vehicleIndex > 0 && !walkBefore && (
                    <Repeat size={13} className="text-[var(--dim)]" aria-label="change" />
                  )}
                  {isDirect && option.directRoutes.length > 0
                    ? option.directRoutes.map((r) => (
                        <RouteBadge
                          key={r.route}
                          route={r.route}
                          big={option.directRoutes.length <= 3}
                        />
                      ))
                    : leg.kind === "metro"
                      ? <MetroBadge line={leg.metroLine} />
                      : <RouteBadge route={leg.bus ?? "?"} />}
                </span>
              );
            })}
            {!isWalk && (
              <span className="ml-1.5 text-sm font-medium text-[var(--dim)]">
                {isDirect
                  ? `${option.directRoutes.length > 1 ? "any of these, no change" : "no change"}${firstBus?.stops != null ? ` · ${firstBus.stops} stops` : ""}`
                  : option.changes === 0
                    ? "no change"
                    : option.changes === 1
                      ? "1 change"
                      : `${option.changes} changes`}
              </span>
            )}
          </div>
        )}

        {option.serviceState === "unknown" && !option.unknownDemoted && option.serviceNote ? (
          /* Daytime unverified: a subtle tag, not an alarm — the
             bus is probably running, the timetable just cannot
             confirm its full service window. */
          <p role="status" className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-left">
            <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-extrabold text-[var(--signal)] ring-1 ring-[var(--signal)]/60">
              <Clock size={12} strokeWidth={2.75} aria-hidden />
              Timings unverified
            </span>
            <span className="text-sm font-medium leading-snug text-[var(--dim)]">
              {option.serviceNote.replace(/^Timings unverified — /, "")}
            </span>
          </p>
        ) : option.serviceNote ? (
          <div
            role="status"
            className="mt-3 flex items-start gap-2.5 rounded-2xl bg-[var(--signal)]/15 px-3.5 py-3 text-left ring-1 ring-[var(--signal)]/45"
          >
            {option.serviceState === "last-chance" || option.serviceState === "unknown" ? (
              <Clock size={19} strokeWidth={2.5} aria-hidden className="mt-0.5 shrink-0 text-[var(--signal)]" />
            ) : option.serviceState === "not-started" || (option.firstServiceWaitMin ?? 0) > 0 ? (
              <Sunrise size={19} strokeWidth={2.5} aria-hidden className="mt-0.5 shrink-0 text-[var(--signal)]" />
            ) : (
              <MoonStar size={19} strokeWidth={2.5} aria-hidden className="mt-0.5 shrink-0 text-[var(--signal)]" />
            )}
            <p className="min-w-0 text-sm font-semibold leading-snug text-[var(--text)]">
              {option.serviceNote}
            </p>
          </div>
        ) : firstBus ? (
          <ServiceNotice
            firstMin={option.serviceFirstMin}
            lastMin={option.serviceLastMin}
            boardLabel={firstBus.board ? `from ${dn(firstBus.board)}` : ""}
            noun={firstBus.kind === "metro" ? "train" : "bus"}
          />
        ) : null}
        {!expanded && summary && <p className="mt-3 text-sm leading-relaxed text-[var(--dim)]">{summary}</p>}
        <p className="mt-3.5 flex items-center gap-1 text-sm font-bold text-[var(--teal)]">
          {expanded ? "Hide directions" : "Step-by-step directions"}
          <ChevronDown
            size={16}
            strokeWidth={2.75}
            aria-hidden
            className={`transition-transform duration-300 ${expanded ? "rotate-180" : ""}`}
          />
        </p>
      </button>

      {expanded && (
        <div className="rise-in px-4 pb-5 sm:px-5">
          {busLegs.length > 0 && busLegs.every((l) => l.alightLat !== null && l.alightLon !== null) && (
            <button
              type="button"
              aria-label={`Notify me when to get down at ${busLegs[busLegs.length - 1]?.alight ?? "my stop"}`}
              onClick={() => onStartAlerts(plan, option)}
              className="mb-4 flex w-full items-center gap-3 rounded-[18px] bg-[var(--accent)] px-4 py-3.5 text-left text-white transition-transform active:scale-[0.99]"
            >
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/20 text-white">
                <BellRing size={20} strokeWidth={2.5} aria-hidden />
              </span>
              <span className="min-w-0">
                <span className="font-display block font-black leading-tight tracking-tight">
                  Notify me when to get down
                </span>
                <span className="mt-0.5 block text-sm leading-snug text-white/85">
                  Live location alerts one {hasMetro ? "station/stop" : "stop"} before{" "}
                  {dn(busLegs[busLegs.length - 1]?.alight)}
                  {busLegs.length > 1 ? " and at your change" : ""} —{" "}
                  {supportsVibration(navigator)
                    ? "a ring, a voice, or both — plus vibration, so you can pocket the phone."
                    : "a ring, a voice, or both, so you can pocket the phone."}
                </span>
              </span>
            </button>
          )}
          <JourneyMap plan={plan} option={option} display={display} />
          <ol className="relative mt-2">
            <span className="absolute bottom-6 left-[21px] top-2 w-[3px] rounded-full bg-white/35" aria-hidden />
            <li className="relative flex gap-3.5 pb-6 pl-1">
              <span className="z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#06382a] ring-[3px] ring-white">
                <span className="h-2.5 w-2.5 rounded-full bg-white" />
              </span>
              <p className="pt-1.5 font-medium text-[var(--text)]">
                Start at <strong className="font-display font-extrabold tracking-tight" title={plan.fromName ?? undefined}>{dn(plan.fromName) ?? "your start"}</strong>
              </p>
            </li>
            {option.legs.map((leg, i) => {
              const isFirstBus = leg.kind !== "walk" && busSeen++ === 0;
              const nextLeg = option.legs.slice(i + 1).find((l) => l.kind !== "walk") ?? null;
              return (
                <LegRow
                  key={i}
                  leg={leg}
                  isFirstBus={isFirstBus}
                  alsoRoutes={isFirstBus && isDirect ? option.directRoutes.map((r) => r.route) : undefined}
                  display={display}
                  nextLeg={nextLeg}
                  immediateNextLeg={option.legs[i + 1] ?? null}
                  destinationName={plan.toName}
                />
              );
            })}
            <li className="relative flex gap-3.5 pl-1">
              <span className="z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--signal)] text-[var(--on-signal)]">
                <MapPin size={17} />
              </span>
              <p className="pt-1.5 font-medium text-[var(--text)]">
                Arrive <strong className="font-display font-extrabold tracking-tight" title={plan.toName ?? undefined}>{dn(plan.toName) ?? "at your destination"}</strong>
                <span className="tnum text-[var(--dim)]"> · about {fmtDuration(option.totalMin)} in all</span>
              </p>
            </li>
          </ol>
          {isDirect && option.directRoutes.length > 1 && (
            <ul className="mt-5 divide-y divide-white/10 rounded-2xl bg-[var(--ink)] px-4 py-1.5 text-sm ring-1 ring-white/10">
              {option.directRoutes.map((r) => (
                <li key={r.route} className="tnum flex flex-wrap items-baseline gap-x-2 py-2">
                  <strong className="font-display font-extrabold">{r.route}</strong>
                  <span className="text-[var(--dim)]">
                    towards {dn(r.towards) ?? "—"} · {r.stops} stops · ~{r.rideMin} min ride
                    {r.everyMin ? ` · ${fmtEvery(r.everyMin)}` : ""}
                    {r.nextAt ? ` · next around ${fmtTime(r.nextAt)}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

/* Loading state: a bus travelling a dotted route line between two stops,
   instead of a spinner or a bare line of text. */
function RouteLoading({ message }: { message: string }) {
  return (
    <div className="rise-in rounded-[22px] bg-[var(--surface)] px-5 py-6 ring-1 ring-[var(--border)]" role="status">
      <svg viewBox="0 0 320 36" className="w-full" aria-hidden>
        <line x1="14" y1="18" x2="306" y2="18" stroke="var(--teal)" strokeWidth="3" strokeLinecap="round" strokeDasharray="1 13" className="route-dash" opacity="0.55" />
        <circle cx="14" cy="18" r="7" fill="var(--surface)" stroke="var(--teal)" strokeWidth="4" />
        <circle cx="160" cy="18" r="5" fill="var(--surface)" stroke="var(--teal)" strokeWidth="3.5" />
        <circle cx="306" cy="18" r="7" fill="var(--signal)" stroke="var(--surface)" strokeWidth="2.5" />
      </svg>
      <p className="mt-3 text-center text-sm font-semibold text-[var(--dim)]">{message}</p>
    </div>
  );
}

/* ---------------- Departures board ---------------- */

function DeparturesBoard({ stop, onRoute }: { stop: string; onRoute: (route: string) => void }) {
  const [showAll, setShowAll] = useState(false);
  const query = useQuery({
    queryKey: ["departures", stop],
    queryFn: () => api.stopDepartures({ stop, windowMin: 90 }),
    staleTime: 30_000,
  });
  if (query.isPending) return <p className="py-4 text-sm text-[var(--dim)]">Loading buses from {shortStopName(stop)}…</p>;
  if (query.isError) return (
    <p className="py-4 text-sm text-[var(--dim)]">
      Couldn't load departures.{" "}
      <button
        type="button"
        aria-label={`Retry loading buses from ${stop}`}
        onClick={() => void query.refetch()}
        className="font-bold text-[var(--teal)]"
      >
        Try again
      </button>
    </p>
  );
  const data = query.data;
  if (data.error) return <p className="py-4 text-sm text-[var(--dim)]">{data.error}</p>;
  const towardsDisplay = shortStopNames(data.routes.map((route) => route.towards));
  return (
    <div>
      <p className="tnum text-sm text-[var(--dim)]">
        {data.fromTime
          ? `Next 90 min from ${fmtTime(data.fromTime)} · timetable times`
          : "How often buses run from here · timetable"}
      </p>
      {data.routes.length === 0 && (
        <p className="py-3 text-sm text-[var(--dim)]">No buses scheduled from here in the next 90 minutes.</p>
      )}
      <ul className="mt-2 divide-y divide-white/10">
        {(showAll ? data.routes : data.routes.slice(0, 12)).map((r, i) => (
          <li key={`${r.route}-${r.towards}-${i}`}>
            <button
              type="button"
              aria-label={`See all stops on bus ${r.route} towards ${r.towards ?? ""}`}
              onClick={() => onRoute(r.route)}
              className="flex w-full items-center gap-3 py-3 text-left transition-opacity active:opacity-60"
            >
              <RouteBadge route={r.route} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-semibold text-[var(--text)]" title={r.towards ?? undefined}>towards {towardsDisplay[i] || "—"}</span>
                <span className="tnum block text-xs text-[var(--dim)]">
                  {r.first
                    ? `next ${fmtTime(r.first)}${r.everyMin ? ` · every ~${r.everyMin} min` : ""}`
                    : r.everyMin
                      ? `every ~${r.everyMin} min`
                      : "a few buses a day"}
                </span>
              </span>
              <ArrowRight size={16} className="shrink-0 text-[var(--dim)]" />
            </button>
          </li>
        ))}
      </ul>
      {data.routes.length > 12 && (
        <button
          type="button"
          aria-expanded={showAll}
          aria-label={showAll ? "Show fewer buses" : `Show all ${data.routes.length} buses from this stop`}
          onClick={() => setShowAll((v) => !v)}
          className="mt-1 text-sm font-semibold text-[var(--teal)]"
        >
          {showAll ? "Show fewer" : `Show all ${data.routes.length} buses`}
        </button>
      )}
    </div>
  );
}


/* ---------------- Metro line diagrams (Routes tab) ----------------
   The three Hyderabad Metro lines in the same white line-diagram
   style as the bus routes, each in its line colour: a mini diagram
   per line up top, and the full station-by-station diagram for the
   selected line below, interchanges marked with the line they
   change for. */

type MetroLineData = ApiResponse<typeof api, "metroLines">["lines"][number];

function MetroLinesSection({
  lines, selectedLine, selectedStation, reverse,
  onSelectLine, onSelectStation, onReverse, onGo, onNotify,
}: {
  lines: MetroLineData[];
  selectedLine: string | null;
  selectedStation: string | null;
  reverse: boolean;
  onSelectLine: (id: string | null) => void;
  onSelectStation: (name: string | null) => void;
  onReverse: (reverse: boolean) => void;
  onGo: (station: { name: string; lat: number; lon: number }) => void;
  onNotify: (
    line: MetroLineData,
    towards: string,
    stops: { name: string; lat: number; lon: number }[],
    targetIndex: number,
  ) => void;
}) {
  if (lines.length === 0) return null;
  const line = lines.find((l) => l.id === selectedLine) ?? null;
  const stations = line
    ? (reverse ? [...line.stations].reverse() : line.stations)
    : [];
  const selectedIndex = selectedStation
    ? stations.findIndex((st) => st.name === selectedStation)
    : -1;
  const towards = stations[stations.length - 1]?.name ?? "";

  return (
    <div className="mt-5">
      <h2 className="font-display text-lg font-bold">Metro lines:</h2>
      <div className="mt-2.5 space-y-2.5">
        {lines.map((l) => {
          const first = l.stations[0];
          const last = l.stations[l.stations.length - 1];
          const isSelected = selectedLine === l.id;
          return (
            <button
              key={l.id}
              type="button"
              aria-pressed={isSelected}
              aria-label={`${l.name}, ${first?.name} to ${last?.name}, ${l.stations.length} stations. ${isSelected ? "Hide" : "Show"} line diagram`}
              onClick={() => {
                onSelectLine(isSelected ? null : l.id);
                onSelectStation(null);
                onReverse(false);
              }}
              className={`block w-full rounded-[20px] bg-[#0a4533]/70 p-4 text-left ring-1 transition-shadow ${
                isSelected ? "ring-2" : "ring-[var(--border)]"
              }`}
              style={isSelected ? { ["--tw-ring-color" as string]: l.color } : undefined}
            >
              <span className="flex items-center gap-2.5">
                <MetroBadge line={l.id} />
                <span className="min-w-0">
                  <span className="block font-semibold leading-snug text-white">
                    {first?.name} — {last?.name}
                  </span>
                  <span className="tnum block text-sm text-[var(--dim)]">
                    {l.stations.length} stations
                  </span>
                </span>
              </span>
              {/* Mini line diagram: every station a dot on the line,
                  interchanges ringed white. */}
              <span className="relative mt-3.5 block px-1" aria-hidden>
                <span
                  className="absolute left-1 right-1 top-1/2 h-[3px] -translate-y-1/2 rounded-full"
                  style={{ background: l.color }}
                />
                <span className="relative flex items-center justify-between">
                  {l.stations.map((st) => (
                    <span
                      key={st.name}
                      className={`shrink-0 rounded-full ${
                        st.interchangeLines.length > 0
                          ? "h-3 w-3 bg-white ring-2"
                          : "h-2 w-2 bg-white"
                      }`}
                      style={st.interchangeLines.length > 0 ? { ["--tw-ring-color" as string]: l.color } : undefined}
                    />
                  ))}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      {line && (
        <div className="mt-6">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <MetroBadge line={line.id} big />
            <div className="min-w-0">
              <p className="font-display text-lg font-bold">Towards:</p>
              <div className="mt-1.5 flex flex-wrap gap-2" role="group" aria-label="Metro direction">
                {[false, true].map((rev) => {
                  const terminus = rev ? line.stations[0] : line.stations[line.stations.length - 1];
                  return (
                    <button
                      key={String(rev)}
                      type="button"
                      aria-pressed={reverse === rev}
                      aria-label={`Direction towards ${terminus?.name ?? ""}`}
                      onClick={() => onReverse(rev)}
                      className={`max-w-full truncate rounded-full px-4 py-1.5 font-bold ring-1 transition-colors ${
                        reverse === rev
                          ? "bg-[var(--accent)] text-white ring-[var(--accent)]"
                          : "text-white/90 ring-white/35 active:bg-white/10"
                      }`}
                    >
                      {terminus?.name}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
          <p className="tnum mt-3 text-sm text-[var(--dim)]">
            {stations.length} stations · trains every ~7 min
          </p>

          <ol className="relative mt-5">
            {/* Line centre = circle centre, same geometry as the bus
                diagram: px-1 rows, w-6 circle slot, centre 16px. */}
            <span
              className="absolute bottom-4 left-[14.5px] top-3 w-[3px] rounded-full"
              style={{ background: line.color }}
              aria-hidden
            />
            {stations.map((st, i) => (
              <li
                key={st.name}
                id={`metro-stop-${st.name}`}
                className={`relative flex items-center gap-3.5 rounded-xl px-1 py-2 transition-colors ${
                  selectedStation === st.name ? "bg-white/10" : ""
                }`}
              >
                <span className="z-10 flex w-6 shrink-0 items-center justify-center" aria-hidden>
                  <span
                    className={`shrink-0 rounded-full ${
                      selectedStation === st.name
                        ? "h-6 w-6 bg-[var(--signal)] ring-[3px] ring-white"
                        : i === 0 || i === stations.length - 1
                          ? "h-6 w-6 bg-white"
                          : st.interchangeLines.length > 0
                            ? "h-5 w-5 bg-white ring-[3px]"
                            : "h-3.5 w-3.5 bg-[#06382a] ring-[3px] ring-white"
                    }`}
                    style={st.interchangeLines.length > 0 && selectedStation !== st.name
                      ? { ["--tw-ring-color" as string]: line.color }
                      : undefined}
                  />
                </span>
                <button
                  type="button"
                  aria-label={`Spot ${st.name} station on the map`}
                  aria-pressed={selectedStation === st.name}
                  onClick={() => onSelectStation(st.name)}
                  className={`flex min-w-0 flex-1 items-baseline gap-2 text-left text-[17px] ${
                    i === 0 || i === stations.length - 1 ? "font-display font-extrabold" : "font-semibold"
                  }`}
                >
                  <span className="tnum shrink-0 text-xs font-bold text-white/45">{i + 1}</span>
                  <span className="truncate">{st.name}</span>
                  {st.interchangeLines.length > 0 && (
                    <span className="flex shrink-0 items-center gap-1.5 text-xs font-bold text-white/70">
                      <MetroDots lines={st.interchangeLines} />
                      {st.interchangeLines.map((id) => metroLineName(id)).join(" + ")}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  aria-label={`Plan a journey to ${st.name} station`}
                  onClick={() => onGo(st)}
                  className="flex shrink-0 items-center gap-1 rounded-full px-3 py-1 text-xs font-extrabold text-[var(--teal)] ring-1 ring-[var(--teal)] transition-transform active:scale-95"
                >
                  Go <ArrowRight size={12} aria-hidden />
                </button>
              </li>
            ))}
          </ol>

          {selectedIndex > 0 && (
            <button
              type="button"
              aria-label={`Notify me when the ${line.name} metro reaches ${selectedStation}`}
              onClick={() => onNotify(line, towards, stations, selectedIndex)}
              className="mt-4 flex w-full items-center gap-3 rounded-[18px] bg-[var(--accent)] px-4 py-3.5 text-left text-white transition-transform active:scale-[0.99]"
            >
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/20 text-white">
                <BellRing size={20} strokeWidth={2.5} aria-hidden />
              </span>
              <span className="min-w-0">
                <span className="font-display block truncate font-black leading-tight tracking-tight">
                  Notify me at {selectedStation}
                </span>
                <span className="mt-0.5 block text-sm leading-snug text-white/85">
                  Already on this metro? Alerts one station before yours —{" "}
                  {supportsVibration(navigator)
                    ? "a ring, a voice, or both — plus vibration, on a pitch-black screen."
                    : "a ring, a voice, or both, on a pitch-black screen."}
                </span>
              </span>
            </button>
          )}

          <RouteStopsMap
            route={line.name}
            towards={towards}
            stops={stations}
            selected={selectedIndex >= 0 ? selectedIndex : null}
            onSelect={(i) => onSelectStation(i === null ? null : (stations[i]?.name ?? null))}
            color={line.color}
            segmentKind="metro"
            metroLine={line.id}
          />
        </div>
      )}
    </div>
  );
}

/* ---------------- Initial loading screen ----------------
   The Transit logo on pitch black, shown once per session for about
   1.2 s while the app loads underneath, then fading into the planner.
   A tap skips it instantly, repeat opens in the same session skip it
   entirely, and it never covers a resumed ride's stop alerts. The
   logo file is a square with the wordmark centred in black; the wide
   frame crops the empty black above and below so the wordmark fills
   the width of the phone. */

function SplashScreen({ onDone }: { onDone: () => void }) {
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    const fade = window.setTimeout(() => setLeaving(true), 850);
    const done = window.setTimeout(onDone, 1250);
    return () => {
      window.clearTimeout(fade);
      window.clearTimeout(done);
    };
  }, [onDone]);
  return (
    <button
      type="button"
      aria-label="Skip loading screen"
      onClick={onDone}
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black transition-opacity duration-[400ms] ${
        leaving ? "pointer-events-none opacity-0" : "opacity-100"
      }`}
    >
      <span className="splash-logo block aspect-[2.6/1] w-[min(90vw,620px)] overflow-hidden">
        <img
          src={logoUrl}
          alt="Transit"
          className="h-full w-full object-cover object-center"
        />
      </span>
    </button>
  );
}

/* ---------------- Main app ---------------- */

type Tab = "plan" | "nearby" | "routes";

export function App() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>("plan");

  const [showSplash, setShowSplash] = useState(() => {
    try {
      if (window.sessionStorage.getItem("hbn-splash-shown")) return false;
    } catch { /* storage unavailable: show it once anyway */ }
    return loadSavedRide() === null;
  });
  useEffect(() => {
    if (!showSplash) return;
    try {
      window.sessionStorage.setItem("hbn-splash-shown", "1");
    } catch { /* best-effort */ }
  }, [showSplash]);
  const dismissSplash = useCallback(() => setShowSplash(false), []);

  const [from, setFrom] = useState<Endpoint | null>(null);
  const [fromText, setFromText] = useState("");
  const [to, setTo] = useState<Endpoint | null>(null);
  const [toText, setToText] = useState("");
  const [formError, setFormError] = useState("");
  const [geoError, setGeoError] = useState("");
  const [locating, setLocating] = useState(false);

  const [planResult, setPlanResult] = useState<Plan | null>(null);
  const [plannedFor, setPlannedFor] = useState<{ from: Endpoint; to: Endpoint } | null>(null);

  const [nearbyCoords, setNearbyCoords] = useState<{ lat: number; lon: number } | null>(null);
  const [nearbyStop, setNearbyStop] = useState<string | null>(null);
  const [radiusKm, setRadiusKm] = useState(1);
  const [radiusM, setRadiusM] = useState(1000);
  useEffect(() => {
    const t = window.setTimeout(() => setRadiusM(Math.round(radiusKm * 1000)), 400);
    return () => window.clearTimeout(t);
  }, [radiusKm]);

  const [routeInput, setRouteInput] = useState("");
  const [routeQuery, setRouteQuery] = useState("");
  const [recentRoutes, setRecentRoutes] = useState<string[]>([]);
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem("hbn-recent-routes-v1");
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          setRecentRoutes(parsed.filter((r): r is string => typeof r === "string").slice(0, 8));
        }
      }
    } catch { /* recent searches are best-effort */ }
  }, []);
  const [routeDirection, setRouteDirection] = useState(0);
  const [metroLineSel, setMetroLineSel] = useState<string | null>(null);
  const [metroStationSel, setMetroStationSel] = useState<string | null>(null);
  const [metroReverse, setMetroReverse] = useState(false);
  const [routeStopSel, setRouteStopSel] = useState<number | null>(null);
  const [nearbySel, setNearbySel] = useState<number | null>(null);
  const [showAllPopular, setShowAllPopular] = useState(false);
  const [ride, setRide] = useState<Ride | null>(null);
  const [rideInitial, setRideInitial] = useState<SavedRide | null>(null);

  /* Navigator is pitch black edge to edge: the notch/status-bar area
     must go black too, not stay the app's green. theme-color drives
     that bar on iOS/Android; html/body background covers the safe
     area the card doesn't paint. Restored when the ride ends. */
  useEffect(() => {
    if (!ride) return;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const prevTheme = meta?.content;
    if (meta) meta.content = "#000000";
    const prevHtml = document.documentElement.style.background;
    const prevBody = document.body.style.background;
    document.documentElement.style.background = "#000000";
    document.body.style.background = "#000000";
    return () => {
      if (meta && prevTheme !== undefined) meta.content = prevTheme;
      document.documentElement.style.background = prevHtml;
      document.body.style.background = prevBody;
    };
  }, [ride]);

  // A ride interrupted by a reload resumes tracking on its own —
  // missing the stop because the page refreshed would defeat the point.
  useEffect(() => {
    const saved = loadSavedRide();
    if (saved) {
      setRideInitial(saved);
      setRide(saved.ride);
    }
  }, []);

  const savedQuery = useQuery({
    queryKey: ["saved-recents"],
    queryFn: () => api.listSavedAndRecents({}),
  });

  const planMutation = useMutation({
    mutationFn: (args: { from: Endpoint; to: Endpoint }) =>
      api.planJourney({
        from: args.from.query,
        to: args.to.query,
      }),
    onSuccess: (data, args) => {
      setPlanResult(data);
      setPlannedFor({ from: args.from, to: args.to });
      if (!data.error && data.options.length > 0) {
        void api.recordJourney({
          fromLabel: args.from.label, fromQuery: args.from.query,
          toLabel: args.to.label, toQuery: args.to.query,
        }).then(() => queryClient.invalidateQueries({ queryKey: ["saved-recents"] }));
      }
      window.setTimeout(() => {
        document.getElementById("journey-results")
          ?.scrollIntoView({ block: "start", behavior: "smooth" });
      }, 80);
    },
    onError: () => setFormError("Couldn't reach the bus data service. Check your connection and try again."),
  });

  const savePlaceMutation = useMutation({
    mutationFn: (p: Endpoint) => api.savePlace({ label: p.label, query: p.query, lat: p.lat, lon: p.lon }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["saved-recents"] }),
  });
  const deleteSavedMutation = useMutation({
    mutationFn: (id: number) => api.deleteSavedPlace({ id }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["saved-recents"] }),
  });
  const clearRecentsMutation = useMutation({
    mutationFn: () => api.clearRecents({}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["saved-recents"] }),
  });

  const nearbyQuery = useQuery({
    queryKey: ["nearby", nearbyCoords?.lat, nearbyCoords?.lon, radiusM],
    queryFn: () => api.nearbyStops({ lat: nearbyCoords!.lat, lon: nearbyCoords!.lon, radiusM }),
    enabled: nearbyCoords !== null,
    staleTime: 60_000,
  });

  // Pre-select the nearest stop on the nearby map.
  useEffect(() => {
    if (nearbyQuery.data && nearbyQuery.data.stops.length > 0) setNearbySel(0);
  }, [nearbyQuery.data]);

  const routeResult = useQuery({
    queryKey: ["route", routeQuery],
    queryFn: () => api.routeStops({ route: routeQuery }),
    enabled: routeQuery.length > 0,
  });

  const metroLinesQuery = useQuery({
    queryKey: ["metro-lines"],
    queryFn: () => api.metroLines({}),
    staleTime: Number.POSITIVE_INFINITY,
  });
  const metroLines = metroLinesQuery.data?.lines ?? [];

  // Scroll a searched metro station into view in its line diagram.
  useEffect(() => {
    if (!metroStationSel) return;
    const t = window.setTimeout(() => {
      document.getElementById(`metro-stop-${metroStationSel}`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 120);
    return () => window.clearTimeout(t);
  }, [metroStationSel, metroLineSel]);

  function resolveEndpoint(text: string, picked: Endpoint | null): Endpoint | null {
    const t = text.trim();
    if (!t) return null;
    if (picked && picked.label === t) return picked;
    return { label: t, query: t, lat: null, lon: null };
  }

  function findBus(fromEp?: Endpoint, toEp?: Endpoint) {
    const f = fromEp ?? resolveEndpoint(fromText, from);
    const t = toEp ?? resolveEndpoint(toText, to);
    if (!f) { setFormError("Enter where you are — a stop, area or landmark."); return; }
    if (!t) { setFormError("Enter where you want to go."); return; }
    const samePlace =
      f.query.toLowerCase() === t.query.toLowerCase() ||
      f.label.toLowerCase() === t.label.toLowerCase() ||
      (f.lat !== null && f.lon !== null && t.lat !== null && t.lon !== null &&
        Math.hypot((f.lat - t.lat) * 111_320, (f.lon - t.lon) * 105_000) < 200);
    if (samePlace) {
      setFormError("Start and destination look the same — pick two different places.");
      return;
    }
    setFormError("");
    planMutation.mutate({ from: f, to: t });
  }

  function useMyLocation(target: "from" | "nearby") {
    setGeoError("");
    if (!("geolocation" in navigator)) {
      setGeoError("This device doesn't share location here — type your area or nearest stop instead.");
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false);
        const { latitude, longitude } = pos.coords;
        if (target === "from") {
          const ep: Endpoint = {
            label: "My location",
            query: `${latitude.toFixed(5)},${longitude.toFixed(5)}`,
            lat: latitude, lon: longitude,
          };
          setFrom(ep);
          setFromText("My location");
        } else {
          setNearbyCoords({ lat: latitude, lon: longitude });
          setNearbyStop(null);
          setNearbySel(null);
        }
      },
      () => {
        setLocating(false);
        setGeoError("Couldn't get your location — type your area or nearest stop instead.");
      },
      { timeout: 10_000, maximumAge: 60_000 },
    );
  }

  function openRoute(route: string) {
    // Metro line or station search lands on the line diagram.
    const q = route.trim().toLowerCase().replace(/\bmetro\b/g, "").trim();
    const lineMatch = metroLines.find(
      (l) => q === l.id || q === `${l.id} line`,
    );
    const stationMatch = lineMatch
      ? null
      : metroLines.flatMap((l) => l.stations.map((st) => ({ line: l, station: st })))
          .find(({ station }) => station.name.toLowerCase() === route.trim().toLowerCase());
    if (lineMatch || stationMatch) {
      const line = lineMatch ?? stationMatch!.line;
      setMetroLineSel(line.id);
      setMetroStationSel(stationMatch?.station.name ?? null);
      setMetroReverse(false);
      setRouteInput(route);
      setRouteQuery("");
      setRecentRoutes((prev) => {
        const label = stationMatch?.station.name ?? line.name;
        const next = [label, ...prev.filter((r) => r !== label)].slice(0, 8);
        try { window.localStorage.setItem("hbn-recent-routes-v1", JSON.stringify(next)); } catch { /* ignore */ }
        return next;
      });
      setTab("routes");
      return;
    }
    setMetroLineSel(null);
    setMetroStationSel(null);
    setRecentRoutes((prev) => {
      const next = [route, ...prev.filter((r) => r !== route)].slice(0, 8);
      try { window.localStorage.setItem("hbn-recent-routes-v1", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
    setRouteInput(route);
    setRouteQuery(route);
    setRouteDirection(0);
    setRouteStopSel(null);
    setTab("routes");
  }

  function beginRide(nextRide: Ride, confirmText: string) {
    // Unlock sound + ask for notification permission inside the tap,
    // or iOS and the browser will refuse both later.
    unlockAlertAudio();
    try {
      if ("Notification" in window && Notification.permission === "default") {
        void Notification.requestPermission().catch(() => undefined);
      }
    } catch { /* notifications are a bonus channel */ }
    clearSavedRide();
    setRideInitial(null);
    setRide(nextRide);
    if (loadAlertPrefs().voice) speakAlert(confirmText);
    window.setTimeout(() => {
      document.getElementById("ride-alerts")
        ?.scrollIntoView({ block: "start", behavior: "smooth" });
    }, 60);
  }

  function startJourneyAlerts(plan: Plan, option: Option) {
    const vehicleLegs = option.legs.filter((l) => l.kind !== "walk");
    if (vehicleLegs.length === 0) return;
    const vehicleLabel = (l: Leg | undefined) =>
      !l ? null : l.kind === "metro" ? `${metroLineName(l.metroLine)} metro` : l.bus;
    /* Every leg in journey order, walks included: a transfer walk is
       tracked as walking (never riding), and the next vehicle leg
       stays armed behind it. Walk endpoints come from the vehicle
       legs either side (or the journey start/destination). */
    const legs: RideLeg[] = [];
    let vehicleSeen = 0;
    option.legs.forEach((leg, i) => {
      const nextVehicle = option.legs.slice(i + 1).find((l) => l.kind !== "walk");
      if (leg.kind === "walk") {
        const prevVehicle = [...option.legs.slice(0, i)].reverse()
          .find((l) => l.kind !== "walk");
        const fromLat = prevVehicle?.alightLat ?? plan.fromLat;
        const fromLon = prevVehicle?.alightLon ?? plan.fromLon;
        const toLat = nextVehicle?.boardLat ?? plan.toLat;
        const toLon = nextVehicle?.boardLon ?? plan.toLon;
        if (fromLat === null || fromLon === null || toLat === null || toLon === null) return;
        const fromName = prevVehicle?.alight ?? plan.fromName ?? "Start";
        const toName = leg.walkTo ?? nextVehicle?.board ?? plan.toName ?? "your destination";
        legs.push({
          kind: "walk",
          metroLine: null,
          bus: "Walk",
          towards: null,
          board: fromName,
          boardLat: fromLat,
          boardLon: fromLon,
          alight: toName,
          alightLat: toLat,
          alightLon: toLon,
          path: [
            { name: fromName, lat: fromLat, lon: fromLon },
            { name: toName, lat: toLat, lon: toLon },
          ],
          alsoRoutes: [],
          nextBus: vehicleLabel(nextVehicle),
          nextTowards: nextVehicle?.towards ?? null,
          nextKind: nextVehicle?.kind === "metro" ? "metro" : "bus",
          walkM: leg.walkM,
          walkMin: leg.walkMin,
          walkRole: leg.walkRole,
        });
        return;
      }
      if (!leg.alight || leg.alightLat === null || leg.alightLon === null) return;
      const path: RideStop[] = leg.path.length >= 2
        ? leg.path
        : [
            ...(leg.board && leg.boardLat !== null && leg.boardLon !== null
              ? [{ name: leg.board, lat: leg.boardLat, lon: leg.boardLon }] : []),
            { name: leg.alight, lat: leg.alightLat, lon: leg.alightLon },
          ];
      legs.push({
        kind: leg.kind === "metro" ? "metro" : "bus",
        metroLine: leg.metroLine,
        bus: leg.bus ?? "?",
        towards: leg.towards,
        board: leg.board,
        boardLat: leg.boardLat,
        boardLon: leg.boardLon,
        alight: leg.alight,
        alightLat: leg.alightLat,
        alightLon: leg.alightLon,
        path,
        alsoRoutes: vehicleSeen === 0 && option.directRoutes.length > 1
          ? option.directRoutes.map((r) => r.route)
          : [],
        nextBus: vehicleLabel(nextVehicle),
        nextTowards: nextVehicle?.towards ?? null,
        nextKind: nextVehicle?.kind === "metro" ? "metro" : "bus",
      });
      vehicleSeen += 1;
    });
    if (legs.length === 0) return;
    const finalVehicle = [...legs].reverse().find((l) => l.kind !== "walk") ?? legs[legs.length - 1]!;
    beginRide(
      {
        id: `ride-${Date.now()}`,
        title: `${plan.fromName ?? "Start"} → ${plan.toName ?? finalVehicle.alight}`,
        mode: "journey",
        legs,
        startedAt: Date.now(),
      },
      vehicleLegs.length > 1
        ? `Alerts on. I'll tell you when to get down and change, and before ${finalVehicle.alight}.`
        : `Alerts on. I'll tell you before ${finalVehicle.alight}.`,
    );
  }

  function startRouteAlert(
    route: string,
    towards: string | null,
    stops: { name: string; lat: number | null; lon: number | null }[],
    targetIndex: number,
    kind: "bus" | "metro" = "bus",
    metroLine: string | null = null,
  ) {
    const target = stops[targetIndex];
    if (!target || target.lat === null || target.lon === null) return;
    const path: RideStop[] = stops
      .slice(0, targetIndex + 1)
      .filter((s): s is RideStop => s.lat !== null && s.lon !== null);
    if (path.length === 0 || path[path.length - 1]?.name !== target.name) {
      path.push({ name: target.name, lat: target.lat, lon: target.lon });
    }
    beginRide(
      {
        id: `ride-${Date.now()}`,
        title: `${route}${towards ? ` towards ${towards}` : ""}`,
        mode: "onBus",
        legs: [{
          kind,
          metroLine,
          bus: route,
          towards,
          board: null,
          boardLat: null,
          boardLon: null,
          alight: target.name,
          alightLat: target.lat,
          alightLon: target.lon,
          path,
          alsoRoutes: [],
          nextBus: null,
          nextTowards: null,
        }],
        startedAt: Date.now(),
      },
      `Alerts on. I'll tell you before ${target.name}.`,
    );
  }

  const saved = savedQuery.data?.saved ?? [];
  const recents = savedQuery.data?.recents ?? [];
  const savedQueries = new Set(saved.map((s) => s.query));

  const tabs: { id: Tab; label: string; ariaLabel: string; icon: typeof Bus }[] = [
    { id: "plan", label: "Plan", ariaLabel: "Plan journey", icon: Navigation },
    { id: "nearby", label: "Nearby", ariaLabel: "Nearby stops", icon: MapPin },
    { id: "routes", label: "Routes", ariaLabel: "Bus routes", icon: RouteIcon },
  ];

  const nearbyAll = nearbyQuery.data?.stops ?? [];
  const nearbyShown = nearbyAll.slice(0, 10);
  const nearbyDisplay = shortStopNames(nearbyShown.map((stop) => stop.name));
  // Sub-labels for duplicate names in the shown list ("opposite
  // Indian Oil petrol pump", "Stop A"). The server computes them
  // per full stop name; here the shown (shortened) names decide, so
  // a hint never appears without its twin on screen. Sparse edges
  // past the 120 m landmark gate get no landmark — that blank is
  // fine only because this fallback always distinguishes the
  // duplicates: shortened-name collisions the server could not see,
  // and any server hint that would repeat in the shown group, get
  // Stop A / Stop B tags. Every duplicate card ends up with a
  // distinct, non-blank sub-label.
  const nearbyHints: (string | null)[] = nearbyShown.map(() => null);
  {
    const stopTag = (rank: number) => {
      let n = rank;
      let letters = "";
      do {
        letters = String.fromCharCode(65 + (n % 26)) + letters;
        n = Math.floor(n / 26) - 1;
      } while (n >= 0);
      return `Stop ${letters}`;
    };
    const groups = new Map<string, number[]>();
    nearbyDisplay.forEach((display, i) => {
      if (nearbyShown[i]?.kind === "metro") return;
      const key = (display ?? "").toLowerCase();
      const list = groups.get(key) ?? [];
      list.push(i);
      groups.set(key, list);
    });
    for (const positions of groups.values()) {
      if (positions.length < 2) continue;
      const serverHints = positions.map((i) => nearbyShown[i]?.hint ?? null);
      const used = new Set<string>();
      const needsTag: number[] = [];
      positions.forEach((pos, order) => {
        const hint = serverHints[order];
        if (hint && serverHints.filter((h) => h === hint).length === 1) {
          nearbyHints[pos] = hint;
          used.add(hint);
        } else {
          needsTag.push(pos);
        }
      });
      // Tags in fixed physical order (coordinates, then name), not
      // distance order, so a curb keeps its tag from any approach;
      // skip any tag a kept server hint already uses, so a fallback
      // can never read identically to its twin's label.
      needsTag.sort((a, b) => {
        const sa = nearbyShown[a];
        const sb = nearbyShown[b];
        const aLat = sa?.lat ?? 0;
        const bLat = sb?.lat ?? 0;
        if (aLat !== bLat) return aLat - bLat;
        const aLon = sa?.lon ?? 0;
        const bLon = sb?.lon ?? 0;
        if (aLon !== bLon) return aLon - bLon;
        return (sa?.name ?? "").localeCompare(sb?.name ?? "") || a - b;
      });
      let rank = 0;
      for (const pos of needsTag) {
        while (used.has(stopTag(rank))) rank++;
        nearbyHints[pos] = stopTag(rank);
        used.add(stopTag(rank));
        rank++;
      }
    }
  }

  /* While stop alerts run, the whole screen goes pitch black — the
     navigator card is the only lit thing, anchored at the bottom in
     thumb reach, so an OLED phone sips battery with the screen kept
     awake and a big phone stays usable one-handed. */
  if (ride) {
    return (
      <div className="flex min-h-dvh flex-col justify-end bg-black pb-safe text-white">
        <SafeAreaTopScrim backgroundColor="#000000" />
        <main className="mx-auto w-full max-w-xl px-4 pb-4 pt-4">
          <RideAlertsPanel
            key={ride.id}
            ride={ride}
            initial={rideInitial}
            onClose={() => { setRide(null); setRideInitial(null); }}
          />
        </main>
      </div>
    );
  }

  return (
    <div
      className="min-h-screen text-white"
      style={{
        background:
          "linear-gradient(180deg, #07402e 0%, #06382a 340px, #052e21 100%)",
      }}
    >
      {showSplash && <SplashScreen onDone={dismissSplash} />}
      <SafeAreaTopScrim backgroundColor="#07402e" />
      <main className="mx-auto w-full max-w-3xl px-4 pb-12 pt-5">
        {tab === "plan" && (
          <header className="rise-in pt-1">
            <h1 className="font-display text-4xl font-extrabold tracking-tight">Hello,</h1>
            <p className="mt-1 text-lg text-white/85">Where are we headed today?</p>
          </header>
        )}

        {/* Segmented control, as designed: one pill bar, bright green
            on the active segment. Sticky so it stays in reach. */}
        <div className="sticky top-3 z-30 mt-4">
          <nav
            aria-label="Bus navigator sections"
            className="grid grid-cols-3 gap-1 rounded-full bg-[#0a5a40]/95 p-1.5 ring-1 ring-white/15 backdrop-blur"
          >
            {tabs.map(({ id, label, ariaLabel, icon: Icon }) => (
              <button
                key={id}
                type="button"
                aria-pressed={tab === id}
                aria-label={ariaLabel}
                onClick={() => setTab(id)}
                className={`font-display flex items-center justify-center gap-1.5 rounded-full py-2.5 text-[17px] font-bold transition-colors ${
                  tab === id ? "bg-[var(--accent)] text-white" : "text-white/85 active:text-white"
                }`}
              >
                {label}
                <Icon size={16} strokeWidth={2.5} aria-hidden />
              </button>
            ))}
          </nav>
        </div>

        {tab === "plan" && (
          <div key="plan" className="rise-in">
            <section
              aria-label="Recent trips"
              className="mt-5 rounded-[20px] bg-[#0a4533]/70 p-4 ring-1 ring-[var(--border)]"
            >
              <div className="flex items-baseline justify-between gap-3">
                <h2 className="font-display text-lg font-bold">Recent Trips:</h2>
                {recents.length > 0 && (
                  <button
                    type="button"
                    aria-label="Clear recent journeys"
                    onClick={() => clearRecentsMutation.mutate()}
                    className="text-xs font-bold text-white/55 underline underline-offset-2"
                  >
                    Clear
                  </button>
                )}
              </div>
              {recents.length === 0 ? (
                <>
                  <p className="mt-1 text-sm text-white/60">
                    Trips you plan will show up here for one-tap repeats.
                  </p>
                  <div className="mt-2 h-7 border-b border-dotted border-white/35" aria-hidden />
                  <div className="h-7 border-b border-dotted border-white/35" aria-hidden />
                </>
              ) : (
                <ul>
                  {recents.map((r) => (
                    <li key={r.id} className="border-b border-dotted border-white/35">
                      <button
                        type="button"
                        aria-label={`Plan again: ${r.fromLabel} to ${r.toLabel}`}
                        onClick={() => {
                          const f: Endpoint = { label: r.fromLabel, query: r.fromQuery, lat: null, lon: null };
                          const t: Endpoint = { label: r.toLabel, query: r.toQuery, lat: null, lon: null };
                          setFrom(f); setFromText(f.label);
                          setTo(t); setToText(t.label);
                          findBus(f, t);
                        }}
                        className="flex w-full items-center justify-between gap-3 py-3 text-left font-semibold transition-opacity active:opacity-60"
                      >
                        <span className="min-w-0 truncate" title={`${r.fromLabel} to ${r.toLabel}`}>
                          {shortStopName(r.fromLabel)}
                          <ArrowRight size={14} className="mx-1.5 inline align-[-2px] text-[var(--teal)]" aria-hidden />
                          {shortStopName(r.toLabel)}
                        </span>
                        <ArrowRight size={16} className="shrink-0 text-white/40" aria-hidden />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section
              aria-label="Journey planner"
              className="mt-4 rounded-[20px] bg-[#0a4533]/70 p-4 ring-1 ring-[var(--border)]"
            >
              <PlaceField
                id="from-field"
                label="From:"
                ariaLabel="From — where you are"
                value={fromText}
                placeholder="Add your station or location"
                onChange={(v) => { setFromText(v); if (from && v !== from.label) setFrom(null); }}
                onPick={(p) => { setFrom(p); setFromText(p.label); }}
              />
              <div className="mt-4">
                <PlaceField
                  id="to-field"
                  label="TO:"
                  ariaLabel="To — where you want to go"
                  value={toText}
                  placeholder="Add your station or location"
                  onChange={(v) => { setToText(v); if (to && v !== to.label) setTo(null); }}
                  onPick={(p) => { setTo(p); setToText(p.label); }}
                  />
              </div>

              <div className="mt-4 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  aria-label="Use my current location as start"
                  onClick={() => useMyLocation("from")}
                  disabled={locating}
                  className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-sm font-bold ring-1 ring-white/30 transition-transform active:scale-95 disabled:opacity-60"
                >
                  <LocateFixed size={15} aria-hidden /> {locating ? "Locating…" : "Use my location"}
                </button>
                {from && !savedQueries.has(from.query) && (
                  <button
                    type="button"
                    aria-label={`Save ${from.label} to saved places`}
                    onClick={() => savePlaceMutation.mutate(from)}
                    className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-sm font-bold ring-1 ring-white/30 transition-transform active:scale-95"
                  >
                    <Star size={15} aria-hidden /> Save start
                  </button>
                )}
                {to && !savedQueries.has(to.query) && (
                  <button
                    type="button"
                    aria-label={`Save ${to.label} to saved places`}
                    onClick={() => savePlaceMutation.mutate(to)}
                    className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-sm font-bold ring-1 ring-white/30 transition-transform active:scale-95"
                  >
                    <Star size={15} aria-hidden /> Save destination
                  </button>
                )}
              </div>

              {geoError && <p role="alert" className="mt-3 text-sm font-semibold text-[var(--coral)]">{geoError}</p>}
              {formError && <p role="alert" className="mt-3 text-sm font-semibold text-[var(--coral)]">{formError}</p>}

            </section>

            <div className="mt-6">
              <h2 className="font-display text-lg font-bold">Popular destinations:</h2>
              <div className="mt-3 flex flex-wrap gap-2">
                {(showAllPopular ? POPULAR : POPULAR.slice(0, 8)).map((name) => (
                  <button
                    key={name}
                    type="button"
                    aria-label={`Set destination to ${name}`}
                    aria-pressed={toText === name}
                    onClick={() => { setTo({ label: name, query: name, lat: null, lon: null }); setToText(name); }}
                    className={`rounded-full px-4 py-2 font-semibold ring-1 transition-colors ${
                      toText === name
                        ? "bg-[var(--accent)] text-white ring-[var(--accent)]"
                        : "text-white ring-white/40 active:bg-white/10"
                    }`}
                  >
                    {name}
                  </button>
                ))}
              </div>
              <button
                type="button"
                aria-expanded={showAllPopular}
                aria-label={showAllPopular ? "Show fewer popular destinations" : "Show more popular destinations"}
                onClick={() => setShowAllPopular((v) => !v)}
                className="mt-2 inline-flex items-center gap-1 text-sm font-bold text-[var(--teal)]"
              >
                {showAllPopular ? "Show fewer" : `All ${POPULAR.length} places`}
                <ChevronDown
                  size={15}
                  strokeWidth={2.75}
                  aria-hidden
                  className={`transition-transform duration-300 ${showAllPopular ? "rotate-180" : ""}`}
                />
              </button>
            </div>

            {saved.length > 0 && (
              <div className="mt-5">
                <h2 className="font-display text-lg font-bold">Saved places:</h2>
                <div className="mt-3 flex flex-wrap gap-2">
                  {saved.map((s) => (
                    <span
                      key={s.id}
                      className="inline-flex items-center rounded-full ring-1 ring-white/40"
                    >
                      <button
                        type="button"
                        aria-label={`Set destination to saved place ${s.label}`}
                        onClick={() => { setTo({ label: s.label, query: s.query, lat: s.lat, lon: s.lon }); setToText(s.label); }}
                        title={s.label}
                        className="flex max-w-[70vw] items-center gap-1.5 py-2 pl-4 pr-1 font-semibold"
                      >
                        <Star size={14} className="shrink-0 fill-[var(--signal)] text-[var(--signal)]" aria-hidden />
                        <span className="truncate">{shortStopName(s.label)}</span>
                      </button>
                      <button
                        type="button"
                        aria-label={`Remove saved place ${s.label}`}
                        onClick={() => deleteSavedMutation.mutate(s.id)}
                        className="flex h-9 w-8 items-center justify-center text-white/55"
                      >
                        <Trash2 size={14} aria-hidden />
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            )}

            <button
              type="button"
              aria-label="Find Route"
              onClick={() => findBus()}
              disabled={planMutation.isPending}
              className="font-display mt-7 w-full rounded-[18px] bg-[var(--signal)] py-4 text-xl font-extrabold text-[var(--on-signal)] transition-transform active:scale-[0.99] disabled:opacity-60"
            >
              {planMutation.isPending ? "Finding your route…" : "Find Route"}
            </button>

            {planMutation.isPending && (
              <div className="mt-5">
                <RouteLoading message="Checking direct buses first, then the simplest changes…" />
              </div>
            )}

            {planResult && plannedFor && !planMutation.isPending && (
              <section id="journey-results" aria-label="Journey options" className="mt-8 scroll-mt-24 space-y-3">
                <h2 className="font-display flex flex-wrap items-center gap-x-2 gap-y-1 text-[1.4rem] font-extrabold tracking-tight">
                  <span className="max-w-full truncate" title={planResult.fromName ?? plannedFor.from.label}>
                    {shortStopName(planResult.fromName ?? plannedFor.from.label)}
                  </span>
                  <ArrowRight size={19} strokeWidth={2.75} className="shrink-0 text-[var(--teal)]" aria-hidden />
                  <span className="max-w-full truncate" title={planResult.toName ?? plannedFor.to.label}>
                    {shortStopName(planResult.toName ?? plannedFor.to.label)}
                  </span>
                </h2>
                {planResult.error && planResult.errorKind === "unavailable" && (
                  <div className="rounded-[20px] bg-[var(--surface)] p-5 ring-1 ring-[var(--border)]">
                    <p className="font-display font-extrabold">Bus data unreachable right now.</p>
                    <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                      {planResult.error} Nothing is wrong with the place you typed — try again
                      in a moment.
                    </p>
                    <button
                      type="button"
                      aria-label="Retry finding your bus"
                      onClick={() => findBus(plannedFor.from, plannedFor.to)}
                      className="font-display mt-4 rounded-full bg-[var(--signal)] px-5 py-2.5 font-extrabold text-[var(--on-signal)] transition-transform active:scale-95"
                    >
                      Try again
                    </button>
                  </div>
                )}
                {planResult.error && planResult.errorKind === "not_found" && (
                  <div className="rounded-[20px] bg-[var(--surface)] p-5 ring-1 ring-[var(--border)]">
                    <p className="font-display font-extrabold">Couldn't find that place.</p>
                    <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                      {planResult.error} Pick a stop from the suggestions as you type, or try a
                      nearby area or landmark name.
                    </p>
                  </div>
                )}
                {planResult.error && !planResult.errorKind && planResult.options.length === 0 && (
                  <div className="rounded-[20px] bg-[var(--surface)] p-5 ring-1 ring-[var(--border)]">
                    <p className="font-display font-extrabold">No journey found.</p>
                    <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                      Try a bigger nearby stop like Secunderabad, Koti or Ameerpet.
                    </p>
                  </div>
                )}
                {!planResult.error && planResult.options.length === 0 && (
                  <div className="rounded-[20px] bg-[var(--surface)] p-5 ring-1 ring-[var(--border)]">
                    <p className="font-display font-extrabold">No journey found.</p>
                    <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                      Try a bigger nearby stop like Secunderabad, Koti or Ameerpet.
                    </p>
                  </div>
                )}
                {planResult.options.length > 0 && (() => {
                  // The service-window gate already ranked ended /
                  // not-started options last, and dead-hours
                  // unverified options below even those; none of
                  // them ever lead, and they fold into the
                  // collapsed sections below. A daytime unverified
                  // option stays in the main list, tagged.
                  const mainOptions = planResult.options.filter(
                    (o) => o.serviceState !== "ended" && o.serviceState !== "not-started" &&
                      !o.unknownDemoted,
                  );
                  const hasUnverified = planResult.options.some((o) => o.unknownDemoted);
                  const best = mainOptions[0];
                  const hasDirect = mainOptions.some(
                    (o) => o.changes === 0 && o.legs.some((l) => l.kind === "bus"),
                  );
                  const bestHasMetro = best?.legs.some((l) => l.kind === "metro") ?? false;
                  const hasMetro = mainOptions.some(
                    (o) => o.legs.some((l) => l.kind === "metro"),
                  );
                  const isWalk = best !== undefined && best.legs.every((l) => l.kind === "walk");
                  // The lead option is the simplest, not always the
                  // quickest on paper — say which, honestly.
                  const bestIsQuickest = best !== undefined && mainOptions.every(
                    (o) => (best.totalMin ?? 999) <= (o.totalMin ?? 999),
                  );
                  return (
                    <p className="flex items-start gap-2.5 rounded-[18px] bg-[var(--teal-soft)] px-4 py-3.5 text-sm font-semibold leading-relaxed ring-1 ring-[var(--teal)]/40">
                      <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-white">
                        <Check size={12} strokeWidth={3.5} aria-hidden />
                      </span>
                      {!best
                        ? hasUnverified
                          ? "Nothing is confirmed running for this trip right now — service has ended for today, or hasn't started yet. Unverified options that may not be running are at the bottom."
                          : "Nothing is running for this trip right now — service has ended for today, or hasn't started yet. The options below show when it resumes."
                        : isWalk
                        ? "It's close enough to walk — the options below are there if you'd rather ride."
                        : bestHasMetro && hasDirect
                          ? bestIsQuickest
                            ? "Metro wins on time here — the direct bus is below it for comparison."
                            : "Metro first — fewer changes than the options below, even if one looks quicker on paper."
                          : bestHasMetro
                            ? bestIsQuickest
                              ? "The metro way is quickest here, shown first."
                              : "Simplest way first — fewer vehicle changes, even though another option looks quicker on paper."
                            : hasDirect
                              ? hasMetro
                                ? bestIsQuickest
                                  ? "The direct bus wins here, so no changes — the metro way is below for comparison."
                                  : "Direct bus first — no changes, even though the metro way looks quicker on paper."
                                : "Good news: there's a direct bus, so no changes. The simplest option is first."
                              : `No direct bus for this trip — the simplest way needs ${best?.changes === 1 ? "1 change" : `${best?.changes ?? ""} changes`}, shown first.`}
                    </p>
                  );
                })()}
                {planResult.options
                  .filter((o) => o.serviceState !== "ended" && o.serviceState !== "not-started" &&
                    !o.unknownDemoted)
                  .map((option, i) => (
                    <OptionCard
                      key={i}
                      plan={planResult}
                      option={option}
                      index={i}
                      onStartAlerts={startJourneyAlerts}
                    />
                  ))}
                {(() => {
                  const endedOptions = planResult.options.filter(
                    (o) => o.serviceState === "ended" || o.serviceState === "not-started",
                  );
                  if (endedOptions.length === 0) return null;
                  const heading = endedOptions.every((o) => o.serviceState === "not-started")
                    ? "Not running yet"
                    : "Ended for today";
                  const mainCount = planResult.options.filter(
                    (o) => o.serviceState !== "ended" && o.serviceState !== "not-started" &&
                      !o.unknownDemoted,
                  ).length;
                  return (
                    <details className="rounded-[22px] bg-[var(--surface)]/60 ring-1 ring-[var(--border)]">
                      <summary className="font-display flex cursor-pointer items-center gap-2 px-4 py-3.5 font-extrabold tracking-tight text-[var(--dim)] sm:px-5">
                        <MoonStar size={18} strokeWidth={2.5} aria-hidden className="shrink-0 text-[var(--signal)]" />
                        {heading}
                        <span className="text-sm font-semibold">
                          · {endedOptions.length} {endedOptions.length === 1 ? "option" : "options"} not running now
                        </span>
                      </summary>
                      <div className="flex flex-col gap-4 px-3 pb-3 sm:px-4 sm:pb-4">
                        {endedOptions.map((option, i) => (
                          <OptionCard
                            key={i}
                            plan={planResult}
                            option={option}
                            index={mainCount + i}
                            onStartAlerts={startJourneyAlerts}
                          />
                        ))}
                      </div>
                    </details>
                  );
                })()}
                {(() => {
                  const unverifiedOptions = planResult.options.filter((o) => o.unknownDemoted);
                  if (unverifiedOptions.length === 0) return null;
                  const mainCount = planResult.options.length - unverifiedOptions.length;
                  return (
                    <details className="rounded-[22px] bg-[var(--surface)]/60 ring-1 ring-[var(--border)]">
                      <summary className="font-display flex cursor-pointer items-center gap-2 px-4 py-3.5 font-extrabold tracking-tight text-[var(--dim)] sm:px-5">
                        <Clock size={18} strokeWidth={2.5} aria-hidden className="shrink-0 text-[var(--signal)]" />
                        Unverified timings — may not be running
                        <span className="text-sm font-semibold">
                          · {unverifiedOptions.length} {unverifiedOptions.length === 1 ? "option" : "options"}
                        </span>
                      </summary>
                      <div className="flex flex-col gap-4 px-3 pb-3 sm:px-4 sm:pb-4">
                        {unverifiedOptions.map((option, i) => (
                          <OptionCard
                            key={i}
                            plan={planResult}
                            option={option}
                            index={mainCount + i}
                            onStartAlerts={startJourneyAlerts}
                          />
                        ))}
                      </div>
                    </details>
                  );
                })()}
                {planResult.options.length > 0 && (
                  <p className="px-1 pt-1 text-xs leading-relaxed text-[var(--dim)]">
                    Ride times are estimates from the route distance at typical city speeds —
                    traffic can add to them. How often buses run is from the official TGSRTC
                    weekday timetable; metro times use station spacing and typical headways.
                    Neither has live tracking here, and Sundays/holidays may run fewer buses.
                    Reach your stop a few minutes early.
                  </p>
                )}
              </section>
            )}
          </div>
        )}

        {tab === "nearby" && (
          <section aria-label="Stops near me" className="rise-in">
            <div className="mt-5 rounded-[20px] bg-[#0a4533]/70 p-4 ring-1 ring-[var(--border)]">
              <p className="flex items-baseline gap-2.5">
                <label htmlFor="radius-slider" className="font-display text-lg font-bold">
                  Adjust Search radius
                </label>
                <span className="tnum font-display text-lg font-extrabold text-[var(--signal)]">
                  {radiusKm.toFixed(1)} km
                </span>
              </p>
              <input
                id="radius-slider"
                type="range"
                min={0.2}
                max={3}
                step={0.1}
                value={radiusKm}
                aria-label={`Search radius, ${radiusKm.toFixed(1)} kilometres`}
                onChange={(e) => setRadiusKm(Number(e.target.value))}
                className="radius-slider mt-2"
                style={{ "--radius-fill": String((radiusKm - 0.2) / 2.8) } as CSSProperties}
              />
            </div>

            {!nearbyCoords && (
              <div className="mt-5">
                <button
                  type="button"
                  aria-label="Find bus stops near my location"
                  onClick={() => useMyLocation("nearby")}
                  disabled={locating}
                  className="font-display flex w-full items-center justify-center gap-2 rounded-[18px] bg-[var(--signal)] py-4 text-lg font-extrabold text-[var(--on-signal)] transition-transform active:scale-[0.99] disabled:opacity-60"
                >
                  <LocateFixed size={19} aria-hidden />
                  {locating ? "Locating…" : "Find stops near me"}
                </button>
                {geoError && <p role="alert" className="mt-3 text-sm font-semibold text-[var(--coral)]">{geoError}</p>}
              </div>
            )}

            {nearbyCoords && nearbyQuery.isPending && (
              <p className="mt-6 text-[15px] text-[var(--dim)]">Finding stops within {radiusKm.toFixed(1)} km…</p>
            )}
            {nearbyQuery.isError && (
              <p className="mt-6 text-[15px] text-[var(--dim)]">
                Couldn't load nearby stops.{" "}
                <button
                  type="button"
                  aria-label="Retry loading nearby stops"
                  onClick={() => void nearbyQuery.refetch()}
                  className="font-bold text-[var(--teal)]"
                >
                  Try again
                </button>
              </p>
            )}

            {nearbyCoords && nearbyQuery.data && (
              <div className="mt-6">
                <h2 className="font-display text-[1.7rem] font-extrabold tracking-tight">
                  <span className="tnum text-[var(--signal)]">
                    {nearbyAll.length >= 40 ? "40+" : nearbyAll.length}{" "}
                    {nearbyAll.length === 1 ? "Stop" : "Stops"}
                  </span>{" "}
                  In your area
                </h2>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                  {nearbyQuery.data.landmark && (
                    <p className="text-sm text-[var(--dim)]" title={nearbyQuery.data.landmark}>Near {shortStopName(nearbyQuery.data.landmark)}</p>
                  )}
                  <button
                    type="button"
                    aria-label="Update my location"
                    onClick={() => useMyLocation("nearby")}
                    disabled={locating}
                    className="text-sm font-bold text-[var(--teal)] disabled:opacity-60"
                  >
                    {locating ? "Locating…" : "Update my location"}
                  </button>
                </div>
                {geoError && <p role="alert" className="mt-2 text-sm font-semibold text-[var(--coral)]">{geoError}</p>}
                {nearbyAll.length === 0 && (
                  <p className="mt-4 text-[15px] leading-relaxed text-[var(--dim)]">
                    No bus stops within {radiusKm.toFixed(1)} km. Widen the search
                    radius above — or you may be outside the city bus network.
                  </p>
                )}
                {nearbyAll.length > nearbyShown.length && (
                  <p className="mt-2 text-sm text-[var(--dim)]">
                    Showing the nearest {nearbyShown.length} of{" "}
                    {nearbyAll.length >= 40 ? "40+" : nearbyAll.length} within{" "}
                    {radiusKm.toFixed(1)} km.
                  </p>
                )}

                <ul className="mt-4 space-y-2.5">
                  {nearbyShown.map((s, i) => (
                    <li
                      key={`${s.name}-${i}`}
                      id={`nearby-stop-${i}`}
                      className={`rounded-[20px] bg-[#0a4533]/70 p-4 ring-1 transition-shadow ${
                        nearbySel === i ? "ring-2 ring-[var(--signal)]" : "ring-[var(--border)]"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 items-start gap-2.5">
                          <span
                            className="font-display mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--ink)] text-xs font-black text-[var(--signal)] ring-1 ring-white/20"
                            aria-hidden
                          >
                            {i + 1}
                          </span>
                          <div className="min-w-0">
                            <button
                              type="button"
                              aria-label={`Spot ${s.name}${nearbyHints[i] ? `, ${nearbyHints[i]}` : ""} on the map`}
                              aria-pressed={nearbySel === i}
                              title={s.name}
                              onClick={() => setNearbySel(i)}
                              className="font-display block w-full truncate text-left text-lg font-bold leading-snug"
                            >
                              {nearbyDisplay[i]}
                            </button>
                            {nearbyHints[i] && (
                              <p className="mt-0.5 text-sm font-bold leading-snug text-[var(--signal)]">
                                {nearbyHints[i]}
                              </p>
                            )}
                            <p className="tnum mt-0.5 flex flex-wrap items-center gap-x-1.5 text-sm text-[var(--dim)]">
                              <span>
                                {s.walkM !== null && `${s.walkM >= 1000 ? `${(s.walkM / 1000).toFixed(1)} km` : `${s.walkM} m`} away`}
                                {s.walkMin !== null && ` · ${s.walkMin} min walk`}
                                {s.kind !== "metro" && s.routesCount !== null && ` · ${s.routesCount} routes`}
                              </span>
                              {s.kind === "metro" && (
                                <>
                                  <MetroDots lines={s.metroLines} />
                                  <span className="font-semibold text-white/85">
                                    Metro · {s.metroLines.map((l) => metroLineName(l)).join(" + ")}
                                  </span>
                                </>
                              )}
                            </p>
                          </div>
                        </div>
                        {s.lat !== null && s.lon !== null && (
                          <a
                            href={walkDirectionsUrl(s.lat, s.lon)}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`Walking directions to ${s.name} ${s.kind === "metro" ? "metro station" : "bus stop"}`}
                            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--signal)] px-3.5 py-2 text-sm font-extrabold text-[var(--on-signal)] transition-transform active:scale-95"
                          >
                            <Navigation size={13} aria-hidden /> Walk
                          </a>
                        )}
                      </div>
                      {s.routes.length > 0 && (
                        <div className="mt-3 flex flex-wrap gap-1.5">
                          {s.routes.map((r) => (
                            <button
                              key={r}
                              type="button"
                              aria-label={`See all stops on bus ${r}`}
                              onClick={() => openRoute(r)}
                              className="font-display rounded-lg bg-[var(--signal)] px-2 py-1 text-sm font-extrabold text-[var(--on-signal)] transition-transform active:scale-95"
                            >
                              {r}
                            </button>
                          ))}
                          {s.routesCount !== null && s.routesCount > s.routes.length && (
                            <span className="self-center text-xs text-[var(--dim)]">
                              +{s.routesCount - s.routes.length} more
                            </span>
                          )}
                        </div>
                      )}
                      {s.kind === "metro" ? (
                        <button
                          type="button"
                          aria-label={`See the ${s.metroLines.map((l) => metroLineName(l)).join(" and ")} diagram for ${s.name} station`}
                          onClick={() => openRoute(s.name)}
                          className="mt-3 text-sm font-bold text-[var(--teal)]"
                        >
                          See metro line
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            aria-expanded={nearbyStop === s.name}
                            aria-label={`${nearbyStop === s.name ? "Hide" : "Show"} upcoming buses from ${s.name}`}
                            onClick={() => setNearbyStop(nearbyStop === s.name ? null : s.name)}
                            className="mt-3 text-sm font-bold text-[var(--teal)]"
                          >
                            {nearbyStop === s.name ? "Hide upcoming buses" : "Upcoming buses from here"}
                          </button>
                          {nearbyStop === s.name && (
                            <DeparturesBoard stop={s.name} onRoute={openRoute} />
                          )}
                        </>
                      )}
                    </li>
                  ))}
                </ul>

                {nearbyShown.length > 0 && (
                  <NearbyMap
                    coords={nearbyCoords}
                    stops={nearbyShown}
                    selected={nearbySel}
                    onSelect={(i) => {
                      setNearbySel(i);
                      if (i !== null) {
                        document.getElementById(`nearby-stop-${i}`)
                          ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
                      }
                    }}
                  />
                )}
              </div>
            )}
          </section>
        )}

        {tab === "routes" && (
          <section aria-label="Bus route explorer" className="rise-in">
            <div className="mt-5 rounded-[20px] bg-[#0a4533]/70 p-4 ring-1 ring-[var(--border)]">
              <form
                className="flex gap-2.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  const q = routeInput.trim().toUpperCase();
                  if (q) openRoute(q);
                }}
              >
                <label htmlFor="route-input" className="sr-only">Bus route number or metro station</label>
                <input
                  {...FIELDS.routeStops.route}
                  id="route-input"
                  aria-label="Bus route number or metro station"
                  value={routeInput}
                  onChange={(e) => setRouteInput(e.target.value)}
                  placeholder="Route or Metro Station"
                  autoComplete="off"
                  className="font-display min-h-12 min-w-0 flex-1 rounded-[14px] bg-[var(--field)] px-4 py-3 text-center text-lg font-bold uppercase tracking-tight text-white outline-none ring-1 ring-white/30 transition-shadow placeholder:font-medium placeholder:normal-case placeholder:tracking-normal placeholder:text-white/75 focus:ring-2 focus:ring-[var(--teal)]"
                />
                <button
                  type="submit"
                  aria-label="Search route"
                  className="flex w-14 shrink-0 items-center justify-center rounded-[14px] bg-[var(--accent)] text-[#04382a] transition-transform active:scale-95"
                >
                  <Search size={24} strokeWidth={2.75} aria-hidden />
                </button>
              </form>
              <h2 className="font-display mt-4 text-lg font-bold">
                {recentRoutes.length > 0 ? "Recent Searches:" : "Popular routes:"}
              </h2>
              <div className="mt-2.5 flex flex-wrap gap-2">
                {(recentRoutes.length > 0
                  ? recentRoutes
                  : ["16AK", "8A", "5K", "127K", "218", "40", "10H", "90L"]
                ).map((r) => (
                  <button
                    key={r}
                    type="button"
                    aria-label={`Look up bus ${r}`}
                    aria-pressed={routeQuery === r}
                    onClick={() => openRoute(r)}
                    className={`font-display rounded-full px-4 py-1.5 font-bold ring-1 transition-colors ${
                      routeQuery === r
                        ? "bg-[var(--accent)] text-white ring-[var(--accent)]"
                        : "text-white ring-white/35 active:bg-white/10"
                    }`}
                  >
                    {r}
                  </button>
                ))}
              </div>
            </div>

            <MetroLinesSection
              lines={metroLines}
              selectedLine={metroLineSel}
              selectedStation={metroStationSel}
              reverse={metroReverse}
              onSelectLine={setMetroLineSel}
              onSelectStation={setMetroStationSel}
              onReverse={setMetroReverse}
              onGo={(station) => {
                setTo({ label: station.name, query: station.name, lat: station.lat, lon: station.lon });
                setToText(station.name);
                setTab("plan");
              }}
              onNotify={(line, towards, stops, targetIndex) =>
                startRouteAlert(line.name, towards, stops, targetIndex, "metro", line.id)}
            />

            {routeQuery && routeResult.isPending && (
              <p className="mt-6 text-[15px] text-[var(--dim)]">Loading bus {routeQuery}…</p>
            )}
            {routeResult.isError && (
              <p className="mt-6 text-[15px] text-[var(--dim)]">
                Couldn't load that route.{" "}
                <button
                  type="button"
                  aria-label="Retry loading that route"
                  onClick={() => void routeResult.refetch()}
                  className="font-bold text-[var(--teal)]"
                >
                  Try again
                </button>
              </p>
            )}
            {routeResult.data?.error && (
              <p className="mt-6 text-[15px] leading-relaxed text-[var(--dim)]">
                No city bus numbered “{routeQuery}” in the timetable. Check the number on the
                bus board — suffixes matter (8A is different from 8C).
              </p>
            )}
            {routeResult.data && !routeResult.data.error && routeResult.data.directions.length > 0 && (() => {
              const dirs = routeResult.data.directions;
              const dir = dirs[Math.min(routeDirection, dirs.length - 1)] ?? dirs[0]!;
              const mainDirs = dirs
                .map((d, i) => ({ d, i }))
                .filter(({ d }) => (d.tripsPerDay ?? 0) >= 3)
                .slice(0, 4);
              const pillDirs = mainDirs.length > 0
                ? mainDirs
                : dirs.map((d, i) => ({ d, i })).slice(0, 4);
              const pillDisplay = shortStopNames(pillDirs.map(({ d }) => d.towards));
              const dirDisplay = stopDisplayNames([
                ...dir.stops.map((stop) => stop.name), dir.towards,
              ]);
              const dn = (name: string | null | undefined) =>
                name ? (dirDisplay.get(name) ?? shortStopName(name)) : name;
              return (
                <div className="mt-7">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
                    <RouteBadge route={routeResult.data.route ?? routeQuery} big />
                    <div className="min-w-0">
                      <p className="font-display text-lg font-bold">Towards:</p>
                      {pillDirs.length > 1 ? (
                        <div className="mt-1.5 flex flex-wrap gap-2" role="group" aria-label="Route direction">
                          {pillDirs.map(({ d, i }, pillIdx) => (
                            <button
                              key={i}
                              type="button"
                              aria-pressed={routeDirection === i}
                              aria-label={`Direction towards ${d.towards ?? i + 1}`}
                              title={d.towards ?? undefined}
                              onClick={() => { setRouteDirection(i); setRouteStopSel(null); }}
                              className={`max-w-full truncate rounded-full px-4 py-1.5 font-bold ring-1 transition-colors ${
                                routeDirection === i
                                  ? "bg-[var(--accent)] text-white ring-[var(--accent)]"
                                  : "text-white/90 ring-white/35 active:bg-white/10"
                              }`}
                            >
                              {pillDisplay[pillIdx] || `Direction ${i + 1}`}
                            </button>
                          ))}
                        </div>
                      ) : (
                        <p className="font-display truncate text-lg font-extrabold" title={dir.towards ?? undefined}>{dn(dir.towards) ?? "—"}</p>
                      )}
                    </div>
                  </div>
                  <p className="tnum mt-3 text-sm text-[var(--dim)]">
                    {dir.stops.length} stops
                    {dir.tripsPerDay !== null && ` · ${dir.tripsPerDay} trips a day`}
                    {(dir.firstMin !== null || dir.first) &&
                      ` · first bus ${dir.firstMin !== null ? fmtClockMin(dir.firstMin) : fmtTime(dir.first)}`}
                  </p>
                  <ServiceNotice
                    firstMin={dir.firstMin}
                    lastMin={dir.lastMin}
                    boardLabel={dir.stops[0] ? `from ${dn(dir.stops[0].name)}` : ""}
                  />

                  <ol className="relative mt-5">
                    {/* Line centre = circle centre: rows are px-1 (4px) and
                        every circle sits in a fixed w-6 slot, so its centre
                        is 4 + 12 = 16px; a 3px line centred there starts at
                        14.5px. Keep these three numbers in step. */}
                    <span
                      className="absolute bottom-4 left-[14.5px] top-3 w-[3px] rounded-full bg-white/85"
                      aria-hidden
                    />
                    {dir.stops.map((s, i) => (
                      <li
                        key={`${s.name}-${i}`}
                        id={`route-stop-${i}`}
                        className={`relative flex items-center gap-3.5 rounded-xl px-1 py-2 transition-colors ${
                          routeStopSel === i ? "bg-white/10" : ""
                        }`}
                      >
                        <span className="z-10 flex w-6 shrink-0 items-center justify-center" aria-hidden>
                          <span
                            className={`shrink-0 rounded-full ${
                              routeStopSel === i
                                ? "h-6 w-6 bg-[var(--signal)] ring-[3px] ring-white"
                                : i === 0 || i === dir.stops.length - 1
                                  ? "h-6 w-6 bg-white"
                                  : "h-3.5 w-3.5 bg-[#06382a] ring-[3px] ring-white"
                            }`}
                          />
                        </span>
                        <button
                          type="button"
                          aria-label={`Spot ${s.name} on the map`}
                          aria-pressed={routeStopSel === i}
                          title={s.name}
                          onClick={() => setRouteStopSel(i)}
                          className={`flex min-w-0 flex-1 items-baseline gap-2 text-left text-[17px] ${
                            i === 0 || i === dir.stops.length - 1 ? "font-display font-extrabold" : "font-semibold"
                          }`}
                        >
                          <span className="tnum shrink-0 text-xs font-bold text-white/45">{i + 1}</span>
                          <span className="truncate">{dn(s.name)}</span>
                          {i === 0 && (
                            <span className="shrink-0 text-xs font-bold uppercase tracking-wide text-white/45">starts</span>
                          )}
                          {i === dir.stops.length - 1 && (
                            <span className="shrink-0 text-xs font-bold uppercase tracking-wide text-white/45">ends</span>
                          )}
                        </button>
                        <button
                          type="button"
                          aria-label={`Plan a journey to ${s.name}`}
                          onClick={() => {
                            setTo({ label: s.name, query: s.name, lat: s.lat, lon: s.lon });
                            setToText(s.name);
                            setTab("plan");
                          }}
                          className="flex shrink-0 items-center gap-1 rounded-full px-3 py-1 text-xs font-extrabold text-[var(--teal)] ring-1 ring-[var(--teal)] transition-transform active:scale-95"
                        >
                          Go <ArrowRight size={12} aria-hidden />
                        </button>
                      </li>
                    ))}
                  </ol>
                  <p className="mt-3 text-sm text-[var(--dim)]">
                    Tap a stop to spot it on the map below. Tap Go to set it as
                    your destination in the planner.
                  </p>

                  {routeStopSel !== null && routeStopSel > 0 &&
                    dir.stops[routeStopSel]?.lat !== null &&
                    dir.stops[routeStopSel]?.lon !== null && (
                    <button
                      type="button"
                      aria-label={`Notify me when the ${routeResult.data.route ?? routeQuery} reaches ${dir.stops[routeStopSel]?.name ?? "my stop"}`}
                      onClick={() => startRouteAlert(
                        routeResult.data.route ?? routeQuery,
                        dir.towards,
                        dir.stops,
                        routeStopSel,
                      )}
                      className="mt-4 flex w-full items-center gap-3 rounded-[18px] bg-[var(--accent)] px-4 py-3.5 text-left text-white transition-transform active:scale-[0.99]"
                    >
                      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/20 text-white">
                        <BellRing size={20} strokeWidth={2.5} aria-hidden />
                      </span>
                      <span className="min-w-0">
                        <span className="font-display block truncate font-black leading-tight tracking-tight" title={dir.stops[routeStopSel]?.name}>
                          Notify me at {dn(dir.stops[routeStopSel]?.name)}
                        </span>
                        <span className="mt-0.5 block text-sm leading-snug text-white/85">
                          Already on this bus? Live location alerts one stop
                          before yours —{" "}
                          {supportsVibration(navigator)
                            ? "a ring, a voice, or both — plus vibration, on a pitch-black screen to save battery."
                            : "a ring, a voice, or both, on a pitch-black screen to save battery."}
                        </span>
                      </span>
                    </button>
                  )}

                  <RouteStopsMap
                    route={routeResult.data.route ?? routeQuery}
                    towards={dir.towards}
                    stops={dir.stops}
                    selected={routeStopSel}
                    onSelect={(i) => {
                      setRouteStopSel(i);
                      if (i !== null) {
                        document.getElementById(`route-stop-${i}`)
                          ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
                      }
                    }}
                  />
                </div>
              );
            })()}
          </section>
        )}

      </main>
    </div>
  );
}
