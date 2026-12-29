/* ---------------- Short stop names for display ----------------
   Timetable stop names carry qualifiers that make them wrap into a
   mess on a phone: "Vinayak Nagar X Rd Safilguda",
   "Krupa Complex Bus Stop Hyd_D". For display only, names are
   shortened — trailing "Bus Stop" and depot/zone codes dropped,
   "X Road" -> "X Rd", direction qualifiers ("… Twd Koti") dropped,
   and a trailing locality dropped when the name is already specific
   and long ("Vinayak Nagar X Rd Safilguda" -> "Vinayak Nagar X Rd").
   The underlying name is never changed: search, saved places, ride
   tracking and spoken announcements keep the full timetable name,
   and full names stay in aria-labels and title attributes.

   Shortening is collision-aware within a list: if two different
   stops in the same route/list would shorten to the same display
   name (the two sides of "Alwal Raithu Bazar Twd …", say), those
   keep their qualifier instead of becoming ambiguous duplicates. */

/* Words that carry no identity on their own. A name made only of
   these ("Govt Jr College", "Ladies Hostel") keeps its locality
   qualifier — dropping it would leave a generic label. */
const GENERIC_WORDS = new Set([
  "a", "an", "and", "of", "the", "new", "old", "main",
  "govt", "government", "jr", "junior", "sr", "senior", "degree",
  "polytechnic", "ladies", "gents", "residential",
  "school", "college", "university", "univ", "hostel", "hospital",
  "temple", "market", "bus", "station", "stn", "depot", "stop",
  "checkpost", "police", "office", "gate", "complex", "nagar",
  "colony", "road", "rd", "x", "junction", "circle", "bridge",
  "tank", "park", "garden", "enclave", "township", "kaman",
  "bazar", "bhavan", "quarters", "statue", "theatre", "theater",
  "village", "thanda", "tanda", "hills", "phase", "sector",
  "block", "stage", "extension", "north", "south", "east", "west",
]);

/* Metro station names are never shortened: they are the names on
   the station boards and train destination displays, and bus-stop
   abbreviations mangle them ("MG Bus Station" -> "MG Bus Stn",
   "Road No 5 Jubilee Hills" -> "Rd No 5 Jubilee Hills",
   "RTC Cross Roads" -> "RTC X Rd"). Keep in sync with
   server/src/metro-data.ts (57 stations). */
const METRO_STATION_NAMES = new Set([
  "Ameerpet",
  "Assembly",
  "Balanagar",
  "Begumpet",
  "Bharat Nagar",
  "Chaitanyapuri",
  "Chikkadpally",
  "Dilsukhnagar",
  "Durgam Cheruvu",
  "ESI Hospital",
  "Erragadda",
  "Gandhi Bhavan",
  "Gandhi Hospital",
  "HITEC City",
  "Habsiguda",
  "Irrum Manzil",
  "JBS Parade Ground",
  "JNTU College",
  "Jubilee Hills Check Post",
  "KPHB Colony",
  "Khairatabad",
  "Kukatpally",
  "LB Nagar",
  "Lakdi-ka-pul",
  "MG Bus Station",
  "Madhapur",
  "Madhura Nagar",
  "Malakpet",
  "Mettuguda",
  "Miyapur",
  "Moosapet",
  "Musarambagh",
  "Musheerabad",
  "NGRI",
  "Nagole",
  "Nampally",
  "Narayanguda",
  "New Market",
  "Osmania Medical College",
  "Parade Ground",
  "Paradise",
  "Peddamma Gudi",
  "Prakash Nagar",
  "Punjagutta",
  "RTC Cross Roads",
  "Raidurg",
  "Rasoolpura",
  "Road No 5 Jubilee Hills",
  "SR Nagar",
  "Secunderabad East",
  "Secunderabad West",
  "Stadium",
  "Sultan Bazaar",
  "Tarnaka",
  "Uppal",
  "Victoria Memorial",
  "Yusufguda",
]);

function isMetroStationName(name: string): boolean {
  return METRO_STATION_NAMES.has(name.replace(/\s+/g, " ").trim());
}

function hasProperToken(name: string): boolean {
  return name
    .split(/[^A-Za-z]+/)
    .some((word) => word.length > 0 && !GENERIC_WORDS.has(word.toLowerCase()));
}

/* Tier 1 — tidy only: whitespace, depot/zone codes, trailing
   "Bus Stop", and abbreviations. Qualifiers stay, so this is the
   fallback when the shorter form would collide in a list. */
function cleanStopName(name: string): string {
  let s = name.replace(/\s+/g, " ").trim();
  // Bracketed codes: "Habsiguda [Pb]" -> "Habsiguda".
  s = s.replace(/\s*\[[^\]]*\]\s*$/, "");
  // Depot/zone suffixes: "Krupa Complex Bus Stop Hyd_D" loses Hyd_D.
  s = s.replace(/\s+\S*_[A-Za-z]+$/, "");
  // Trailing "Bus Stop" (sometimes repeated in the feed).
  while (/\s+Bus Stop$/i.test(s)) s = s.replace(/\s+Bus Stop$/i, "");
  // "Hafiz Baba Nagar Hyd" (after Bus Stop went) -> drop the Hyd.
  if (/\s+Hyd$/i.test(s) && s.split(" ").length > 2) {
    s = s.replace(/\s+Hyd$/i, "");
  }
  // Vowel-less hyphen codes: "Gollagudem-Ygt" -> "Gollagudem".
  s = s.replace(/-([A-Za-z]{2,4})$/, (match, code: string) =>
    /[aeiou]/i.test(code) ? match : "",
  );
  // Abbreviations a bus board would recognise.
  s = s
    .replace(/\bX Roads?\b/gi, "X Rd")
    .replace(/\bRailway Station\b/gi, "Rly Stn")
    .replace(/\bBus Station\b/gi, "Bus Stn")
    .replace(/\bRoads?\b/gi, "Rd")
    .replace(/\bGovernment\b/gi, "Govt")
    .replace(/\bJunior\b/gi, "Jr")
    .replace(/\bApartments\b/gi, "Apts")
    .replace(/\bApartment\b/gi, "Apt")
    .replace(/\bAprts\b/gi, "Apts")
    .replace(/\bUniversity\b/gi, "Univ")
    .replace(/\bInstitute\b/gi, "Inst")
    .replace(/\bEngineering\b/gi, "Engg")
    .replace(/\bTechnology\b/gi, "Tech")
    .replace(/\bCheck Post\b/gi, "Checkpost");
  return s.replace(/[\s\-–—,]+$/, "").trim();
}

/* Endings specific enough that a trailing locality is just a
   qualifier: "Vani Nagar Malkajgiri", "Sairam Theatre Malkajgiri". */
const SPECIFIC_ENDING =
  /^(.*\b(?:X Rd|Nagar|Colony|Theatre|Theater|Complex|Temple|Hospital|Market|Bazar|Park|Enclave|Township|Kaman|Junction|Circle|Bridge|Tank|Bhavan|Quarters|Gate|Statue|Academy|Vidyalaya|Univ|College|School|Depot|Stn|Checkpost|Apts|Apt))\s+(.+)$/i;

/* Trailing words that are part of the name, not a locality:
   directions, phases, and generic suffixes ("Sri Nagar Colony"). */
const KEEP_TRAILING = new Set([
  "north", "south", "east", "west", "new", "old", "main",
  "extension", "ext", "phase", "stage", "block", "sector",
  "no", "number", "colony", "nagar", "road", "rd", "gate",
  "park", "market", "temple", "hospital", "college", "school",
  "depot", "station", "stn", "stop", "village", "hills",
]);

/* Tier 2 — the short display form. Qualifiers drop only when what
   remains is specific; the locality drop also waits until the name
   is long enough to wrap on a phone (>20 chars), so short names
   keep their full identity ("Vayupuri Sainikpuri" stays). */
function shortenCleaned(cleaned: string): string {
  let s = cleaned;

  // Direction qualifier: "Alwal Raithu Bazar Twd Secunderabad".
  const twd = s.match(/^(.*?)\s+(?:Twd|Twds|Tws|Towards)\s+.+$/i);
  if (twd?.[1] && hasProperToken(twd[1])) s = twd[1];

  // Trailing parenthetical: "Hitech City (Cyber Towers)".
  const paren = s.match(/^(.*?)\s*\([^)]*\)\s*$/);
  if (paren?.[1] && paren[1].length >= 3 && hasProperToken(paren[1])) {
    s = paren[1].trim();
  }

  // Comma qualifier: "Kamla Nagar, As Rao Nagar" -> "Kamla Nagar".
  const comma = s.indexOf(",");
  if (comma > 0) {
    const before = s.slice(0, comma).trim();
    if (hasProperToken(before)) s = before;
  }

  // Spaced-hyphen qualifier: "Kakatiya Nagar - Sainikpuri".
  const spaced = s.match(/^(.*?)\s+-\s+.+$/);
  if (spaced?.[1] && hasProperToken(spaced[1])) s = spaced[1].trim();

  // Slash qualifier on long names: "Rajeev Gandhi Nagar/Sai Nagar".
  if (s.length > 20 && s.includes("/")) {
    const before = s.slice(0, s.indexOf("/")).trim();
    if ((before.split(" ").length >= 2 || before.length >= 10) && hasProperToken(before)) s = before;
  }

  // Hyphen qualifier on long names:
  // "Indra Gandhi Statue-Secunderabad" -> "Indra Gandhi Statue".
  // Short or generic heads keep theirs ("Ladies Hostel-Osmania Univ",
  // "Ms-1 Bommalaramaram …").
  if (s.length > 20) {
    const hyph = s.lastIndexOf("-");
    if (hyph > 0) {
      const before = s.slice(0, hyph).trim();
      const after = s.slice(hyph + 1).trim();
      if (
        (before.split(" ").length >= 2 || before.length >= 10) &&
        hasProperToken(before) &&
        !/^\d/.test(after)
      ) {
        s = before;
      }
    }
  }

  // Trailing locality after a specific ending, on long names:
  // "Vinayak Nagar X Rd Safilguda" -> "Vinayak Nagar X Rd".
  if (s.length > 20) {
    const m = s.match(SPECIFIC_ENDING);
    if (m?.[1] && m[2]) {
      const head = m[1].trim();
      const tailWords = m[2].trim().split(" ");
      const firstTail = (tailWords[0] ?? "").toLowerCase();
      if (
        head.split(" ").length >= 2 &&
        hasProperToken(head) &&
        tailWords.length <= 3 &&
        !KEEP_TRAILING.has(firstTail) &&
        !/^\d/.test(firstTail)
      ) {
        s = head;
      }
    }
  }

  return s;
}

/** Short display form of one stop name (full name stays underneath). */
export function shortStopName(name: string | null | undefined): string {
  if (!name) return "";
  if (isMetroStationName(name)) return name.replace(/\s+/g, " ").trim();
  return shortenCleaned(cleanStopName(name));
}

function displayKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Short display names for a list, aligned by index. If shortening
 * would make two different stops in the list read the same, those
 * fall back to the tidied full name (qualifier kept), and to the
 * original name if even that collides.
 */
export function shortStopNames(
  names: readonly (string | null | undefined)[],
): string[] {
  const originals = names.map((n) => (n ?? "").replace(/\s+/g, " ").trim());
  const tiers = originals.map((original) => {
    if (isMetroStationName(original)) return [original, original, original];
    const cleaned = cleanStopName(original);
    return [shortenCleaned(cleaned), cleaned, original];
  });
  // One tier choice per distinct original name.
  const tierOf = new Map<string, number>();
  for (const original of originals) {
    if (!tierOf.has(original)) tierOf.set(original, 0);
  }
  const displayOf = (original: string): string => {
    const idx = originals.indexOf(original);
    const tier = tierOf.get(original) ?? 0;
    return tiers[idx]?.[tier] ?? original;
  };
  // Bump colliding distinct names to a fuller tier until unique.
  for (let round = 0; round < 3; round += 1) {
    const byKey = new Map<string, string[]>();
    for (const original of tierOf.keys()) {
      if (!original) continue;
      const key = displayKey(displayOf(original));
      const group = byKey.get(key) ?? [];
      group.push(original);
      byKey.set(key, group);
    }
    let bumped = false;
    for (const group of byKey.values()) {
      if (group.length < 2) continue;
      for (const original of group) {
        const tier = tierOf.get(original) ?? 0;
        if (tier < 2) {
          tierOf.set(original, tier + 1);
          bumped = true;
        }
      }
    }
    if (!bumped) break;
  }
  return originals.map((original) =>
    original ? displayOf(original) : "",
  );
}

/** Display-name lookup by full name, collision-aware over the set. */
export function stopDisplayNames(
  names: readonly (string | null | undefined)[],
): Map<string, string> {
  const shorts = shortStopNames(names);
  const map = new Map<string, string>();
  names.forEach((name, i) => {
    if (name) map.set(name, shorts[i] ?? shortStopName(name));
  });
  return map;
}
