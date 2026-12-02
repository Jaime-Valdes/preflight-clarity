/*
 * Version D, iteration 3 (docs/ITERATION_3.md): what sets each flight apart from the day's other flights.
 *
 * Weeks out, the cruise and takeoff & landing ratings come from the route's and the airports' measured
 * history for the month (shared/src/routeHistory.ts), so most flights on a route rate alike. What really
 * differs between them is the time of day (the history keeps four windows: overnight, morning,
 * afternoon, evening), the aircraft and the cabin. compareDay works those out once per route-day:
 *
 *  - Time of day: each flight's window against the pooled other windows today's flights use, at cruise
 *    along its route, at takeoff from its origin and at landing at its destination. A difference counts
 *    only when contrastWindow says so (≥ 5 points apart, ≥ 50 flights on each side, 95% two-proportion
 *    test); otherwise the times are "about the same". Takeoff & landing is an edge when one end is
 *    clearly smoother and neither end is clearly less smooth (and the reverse); one of each is neither.
 *  - Aircraft: a wide-body when not every flight today is one, or a single-aisle with at least 1.5×
 *    the day's median seats. Never a negative.
 *  - Space & quiet: ≥ 1 inch more legroom or ≥ 0.5 inch more width than most of today's flights, or a
 *    cabin ≥ 2 dB quieter than the day's median. The typical fullness is a modelled pattern, not real
 *    loads, so it never sets a flight apart.
 *
 * The copy speaks for flights on the route at this time of year ("usually"), never for this flight:
 * it rests on the measured history at every lead time, because the 2-day forecast is still
 * illustrative. Calm words only (shared/scripts/check-day-compare.ts checks every line).
 *
 * Pure and deterministic: no clock, no fetch.
 */
import { monthName } from "./dates";
import { RATING_CATEGORIES, cruiseLabelFor, takeoffLandingLabelFor, type Rating, type RatingCategory } from "./ratings";
import {
  WINDOW_WORDS,
  WHERE_LABELS,
  airportHistoryFor,
  contrastWindow,
  routeHistoryFor,
  routeHistorySource,
  shareText,
  windowOf,
  type EndFigures,
  type RouteHistoryDay,
  type RouteHistoryFigures,
  type WindowContrast,
} from "./routeHistory";
import type { FlightOption } from "./search";

// ── Types ────────────────────────────────────────────────────────────────────

export type DifferenceKind =
  | "cruise_time"
  | "takeoff_time"
  | "landing_time"
  | "takeoff_landing_time"
  | "wide_body"
  | "bigger_jet"
  | "roomier_seat"
  | "quieter";

/** One thing that sets a flight apart, for the better: a line for the card, in the visitor's words. */
export interface Difference {
  kind: DifferenceKind;
  category: RatingCategory;
  text: string;
}

export type Edge = -1 | 0 | 1;

export interface FlightComparison {
  key: string;
  /** Per category: 1 clearly better than the day's other flights, -1 clearly less so, 0 about the same. */
  edges: Record<RatingCategory, Edge>;
  /** Its advantages, in the default category order (shownDifferences orders them for the visitor). */
  differences: Difference[];
  /** For "Why?": how its times of day compare, with the figures. */
  details: string[];
  /** The card's line when it shows no difference: "typical", or "no_edge" when it is clearly less smooth at something. */
  neutral: "typical" | "no_edge";
}

export interface RouteSummary {
  /** "JFK → LAX in December" */
  title: string;
  /** "Usually a moderate cruise, with very smooth takeoffs and landings." */
  headline: string;
  /** "From turbulence readings on 530 real flights along this route, and 2,585 takeoffs and landings at JFK and LAX, December 2025." */
  basis: string;
  /** What sets today's flights apart, or "All 24 flights today look about the same…". */
  today: string;
  /** The figures behind it, for "The numbers". */
  numbers: Array<{ label: string; value: string }>;
  /** Where the readings come from (null with no measured history). */
  source: string | null;
}

export interface DayComparison {
  /** The flights compared (the day's flights still to leave). */
  flights: number;
  /** No flight is clearly smoother or less smooth than another, at cruise or at takeoff & landing (always true below 2 flights). */
  allSame: boolean;
  byKey: ReadonlyMap<string, FlightComparison>;
  summary: RouteSummary;
}

/** The card's line when nothing sets the flight apart. */
export const NEUTRAL_TEXT: Record<FlightComparison["neutral"], string> = {
  typical: "Typical for this route today",
  no_edge: "No smoothness edge today",
};

/** Most differences a card shows. */
export const MAX_SHOWN = 2;

// ── Helpers ──────────────────────────────────────────────────────────────────

const withCommas = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const hourOf = (hhmm: string) => Number(hhmm.slice(0, 2)) + Number(hhmm.slice(3, 5)) / 60;
const joinAnd = (parts: readonly string[]) => (parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** The most common value; a tie goes to the higher value (so fewer flights are called roomier). */
function mode(xs: readonly number[]): number {
  const counts = new Map<number, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
}

function mostCommon(xs: readonly string[]): string | null {
  const counts = new Map<string, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** 4, 3, 2, 1 by the category's place in the visitor's order (categories missing from it weigh 1), as forYouScore. */
function weights(order: readonly RatingCategory[]): Record<RatingCategory, number> {
  const out = {} as Record<RatingCategory, number>;
  let next = 0;
  for (const c of order) if (RATING_CATEGORIES.includes(c) && out[c] === undefined) out[c] = 4 - next++;
  for (const c of RATING_CATEGORIES) if (out[c] === undefined) out[c] = 1;
  return out;
}

type Measure = "cruise" | "dep" | "arr";

interface Contrasts {
  cruise: WindowContrast | null;
  dep: WindowContrast | null;
  arr: WindowContrast | null;
}

const NOUN: Record<Measure, { plural: (code: string) => string; verb: string }> = {
  cruise: { plural: () => "Flights along this route", verb: "leave" },
  dep: { plural: (code) => `Takeoffs from ${code}`, verb: "leave" },
  arr: { plural: (code) => `Landings at ${code}`, verb: "land" },
};

/** "Landings at LAX in the evening: 80% of 509 were smooth in December 2025, against 69% at the other times today's flights land." */
function detailLine(measure: Measure, code: string, c: WindowContrast, period: string): string {
  const what = measure === "cruise" ? "had a smooth cruise" : "were smooth";
  const head = `${NOUN[measure].plural(code)} ${WINDOW_WORDS[c.window]}: ${shareText(c.mine, true)} of ${withCommas(c.flights)} ${what}${period ? ` in ${period}` : ""}, against ${shareText(c.rest, true)} at the other times today’s flights ${NOUN[measure].verb}.`;
  const tail =
    c.verdict !== 0
      ? ""
      : c.same === "close"
        ? " About the same."
        : c.same === "few"
          ? " Too few flights to compare."
          : " Not far enough apart to count on from one month of readings.";
  return head + tail;
}

// ── The day ──────────────────────────────────────────────────────────────────

/**
 * Compare the day's flights (those still to leave). `ratings`: each option's four ratings by key
 * (the summary falls back on them when the day came without measured history).
 */
export function compareDay(
  options: readonly FlightOption[],
  ratings: ReadonlyMap<string, readonly Rating[]>,
  history: RouteHistoryDay | null | undefined,
  date: string,
): DayComparison {
  const day = history ?? null;
  const n = options.length;
  const flights = options.map((o) => o.flight);

  // The windows today's flights use, per measure and place (a flight "from LGA" may leave from JFK).
  const used = new Map<string, Set<number>>();
  const markUsed = (key: string, w: number) => {
    const set = used.get(key) ?? new Set<number>();
    set.add(w);
    used.set(key, set);
  };
  for (const f of flights) {
    markUsed(`cruise:${f.origin.code}-${f.destination.code}`, windowOf(hourOf(f.departTime)));
    markUsed(`dep:${f.origin.code}`, windowOf(hourOf(f.departTime)));
    markUsed(`arr:${f.destination.code}`, windowOf(hourOf(f.arriveTime)));
  }

  const wideCount = flights.filter((f) => f.aircraft.bodyType === "wide").length;
  const seatsMedian = n ? median(flights.map((f) => f.aircraft.typicalSeats)) : 0;
  const pitchMode = n ? mode(flights.map((f) => f.airlineStats.seatPitchIn)) : 0;
  const widthMode = n ? mode(flights.map((f) => f.airlineStats.seatWidthIn)) : 0;
  const noiseMedian = n ? median(flights.map((f) => f.aircraft.cabinNoiseDb)) : 0;

  const byKey = new Map<string, FlightComparison>();
  const contrastsByKey = new Map<string, Contrasts>();
  for (const option of options) {
    const f = option.flight;
    const o = f.origin.code;
    const d = f.destination.code;
    const dw = windowOf(hourOf(f.departTime));
    const aw = windowOf(hourOf(f.arriveTime));
    const route = n > 1 ? routeHistoryFor(day, o, d) ?? null : null;
    const dep = n > 1 ? airportHistoryFor(day, o)?.departures ?? null : null;
    const arr = n > 1 ? airportHistoryFor(day, d)?.arrivals ?? null : null;
    const contrasts: Contrasts = {
      cruise: route ? contrastWindow(route.windows, dw, used.get(`cruise:${o}-${d}`)) : null,
      dep: dep ? contrastWindow(dep.windows, dw, used.get(`dep:${o}`)) : null,
      arr: arr ? contrastWindow(arr.windows, aw, used.get(`arr:${d}`)) : null,
    };
    contrastsByKey.set(option.key, contrasts);
    const v = (c: WindowContrast | null): Edge => (c ? c.verdict : 0);

    const differences: Difference[] = [];
    // Cruise.
    const cruiseEdge = v(contrasts.cruise);
    if (cruiseEdge > 0) {
      differences.push({ kind: "cruise_time", category: "cruise", text: `Leaves ${WINDOW_WORDS[contrasts.cruise!.window]}, when flights along this route usually have a smoother cruise` });
    }
    // Takeoff & landing: an edge only when no end points the other way.
    const ends = [v(contrasts.dep), v(contrasts.arr)];
    const tlEdge: Edge = ends.some((e) => e > 0) && !ends.some((e) => e < 0) ? 1 : ends.some((e) => e < 0) && !ends.some((e) => e > 0) ? -1 : 0;
    if (tlEdge > 0) {
      if (ends[0] > 0 && ends[1] > 0) {
        differences.push({ kind: "takeoff_landing_time", category: "takeoff_landing", text: `Takes off from ${o} and lands at ${d} at times of day when both are usually smoother` });
      } else if (ends[0] > 0) {
        differences.push({ kind: "takeoff_time", category: "takeoff_landing", text: `Takes off from ${o} ${WINDOW_WORDS[contrasts.dep!.window]}, when takeoffs there are usually smoother` });
      } else {
        differences.push({ kind: "landing_time", category: "takeoff_landing", text: `Lands at ${d} ${WINDOW_WORDS[contrasts.arr!.window]}, when landings there are usually smoother` });
      }
    }
    // Aircraft.
    const wide = f.aircraft.bodyType === "wide";
    let aircraftEdge: Edge = 0;
    if (wide && wideCount < n) {
      aircraftEdge = 1;
      differences.push({
        kind: "wide_body",
        category: "aircraft",
        text: wideCount === 1 ? "The only wide-body jet today; big planes feel bumps a little less" : `A wide-body jet, one of ${wideCount} today; big planes feel bumps a little less`,
      });
    } else if (!wide && n > 1 && f.aircraft.typicalSeats >= 1.5 * seatsMedian) {
      aircraftEdge = 1;
      differences.push({
        kind: "bigger_jet",
        category: "aircraft",
        text: `A bigger jet than most today: about ${f.aircraft.typicalSeats} seats, where most have about ${Math.round(seatsMedian)}`,
      });
    }
    // Space & quiet.
    const st = f.airlineStats;
    const legroom = n > 1 && st.seatPitchIn >= pitchMode + 1;
    const width = n > 1 && st.seatWidthIn >= widthMode + 0.5;
    const quieter = n > 1 && f.aircraft.cabinNoiseDb <= noiseMedian - 2;
    if (legroom || width) {
      differences.push({
        kind: "roomier_seat",
        category: "space",
        text: legroom && width ? "More legroom and a wider seat than most of today’s flights" : legroom ? "More legroom than most of today’s flights" : "A wider seat than most of today’s flights",
      });
    }
    if (quieter) differences.push({ kind: "quieter", category: "space", text: "A quieter cabin than most of today’s flights" });
    const spaceEdge: Edge = legroom || width || quieter ? 1 : 0;

    const details: string[] = [];
    if (contrasts.dep) details.push(detailLine("dep", o, contrasts.dep, airportHistoryFor(day, o)?.period ?? ""));
    if (contrasts.arr) details.push(detailLine("arr", d, contrasts.arr, airportHistoryFor(day, d)?.period ?? ""));
    if (contrasts.cruise) details.push(detailLine("cruise", "", contrasts.cruise, route?.period ?? ""));

    byKey.set(option.key, {
      key: option.key,
      edges: { cruise: cruiseEdge, takeoff_landing: tlEdge, aircraft: aircraftEdge, space: spaceEdge },
      differences,
      details,
      neutral: cruiseEdge < 0 || tlEdge < 0 ? "no_edge" : "typical",
    });
  }

  const allSame = n < 2 || [...byKey.values()].every((c) => c.edges.cruise === 0 && c.edges.takeoff_landing === 0);
  return { flights: n, allSame, byKey, summary: summarize(options, ratings, day, date, allSame, contrastsByKey, byKey) };
}

// ── The route summary ────────────────────────────────────────────────────────

function summarize(
  options: readonly FlightOption[],
  ratings: ReadonlyMap<string, readonly Rating[]>,
  day: RouteHistoryDay | null,
  date: string,
  allSame: boolean,
  contrasts: ReadonlyMap<string, Contrasts>,
  byKey: ReadonlyMap<string, FlightComparison>,
): RouteSummary {
  const n = options.length;
  // The day's route: the pair most of its flights fly (a search "from LGA" can include a flight from JFK).
  const pair = mostCommon(options.map((o) => `${o.flight.origin.code}-${o.flight.destination.code}`)) ?? "";
  const [o, d] = pair.split("-");
  const route: RouteHistoryFigures | null = o && d ? routeHistoryFor(day, o, d) ?? null : null;
  const dep: EndFigures | null = o ? airportHistoryFor(day, o)?.departures ?? null : null;
  const arr: EndFigures | null = d ? airportHistoryFor(day, d)?.arrivals ?? null : null;
  const airportPeriod = (o && airportHistoryFor(day, o)?.period) || (d && airportHistoryFor(day, d)?.period) || "";
  const monthWords = route?.monthWords ?? monthName(date);

  // The words: measured where the figures are, else the day's most common booking-time rating (never a forecast's: the
  // summary speaks in "usually").
  const commonLabel = (category: RatingCategory) =>
    mostCommon(options.map((x) => ratings.get(x.key)?.find((r) => r.category === category && r.basis === "history")?.label ?? "").filter(Boolean));
  const cruiseWords = route ? cruiseLabelFor(route.smoothPct) : commonLabel("cruise");
  const tlWords = dep && arr ? takeoffLandingLabelFor((dep.smoothPct * arr.smoothPct) / 100) : commonLabel("takeoff_landing");
  const headline =
    cruiseWords && tlWords
      ? `Usually a ${cruiseWords.toLowerCase()} cruise, with ${tlWords.toLowerCase()} takeoffs and landings.`
      : "";

  const measured: string[] = [];
  if (route) measured.push(`${withCommas(route.flights)} real flights along this route`);
  if (dep && arr) measured.push(`${withCommas(dep.flights + arr.flights)} takeoffs and landings at ${o} and ${d}`);
  else if (dep) measured.push(`${withCommas(dep.flights)} takeoffs from ${o}`);
  else if (arr) measured.push(`${withCommas(arr.flights)} landings at ${d}`);
  const period = route?.period || airportPeriod;
  let basis =
    measured.length > 0
      ? `From turbulence readings on ${measured.join(", and ")}${period ? `, ${period}` : ""}.`
      : day
        ? "Too few turbulence readings for this route yet, so these come from the route itself and the season."
        : "No turbulence history came with this day, so these come from the route itself and the season.";
  if (measured.length > 0 && !route) basis += " Too few readings along the route itself, so the cruise comes from the route and the season.";

  const numbers: RouteSummary["numbers"] = [];
  if (route) {
    numbers.push({ label: "Smooth cruise along this route", value: `${shareText(route.smoothPct)} of ${withCommas(route.flights)} flights · ${shareText(route.calmPct)} no more than light bumps` });
    numbers.push({
      label: "Of them, trips on this route",
      value: `${withCommas(route.ownTrips)} · the others cruised along at least half of its path`,
    });
    if (route.where) numbers.push({ label: "Bumps most often", value: WHERE_LABELS[route.where] });
  }
  if (dep) numbers.push({ label: `Smooth takeoffs from ${o}`, value: `${shareText(dep.smoothPct)} of ${withCommas(dep.flights)} · ${shareText(dep.calmPct)} no more than light bumps` });
  if (arr) numbers.push({ label: `Smooth landings at ${d}`, value: `${shareText(arr.smoothPct)} of ${withCommas(arr.flights)} · ${shareText(arr.calmPct)} no more than light bumps` });
  if (period) numbers.push({ label: "Measured", value: period });

  return {
    title: o && d ? `${o} → ${d} in ${monthWords}` : monthWords,
    headline,
    basis,
    today: todayLine(n, allSame, contrasts, byKey, o, d),
    numbers,
    source: day && (route || dep || arr) ? routeHistorySource(day) : null,
  };
}

/** What sets today's flights apart, in a sentence or two; or that they look about the same. */
function todayLine(
  n: number,
  allSame: boolean,
  contrasts: ReadonlyMap<string, Contrasts>,
  byKey: ReadonlyMap<string, FlightComparison>,
  o: string | undefined,
  d: string | undefined,
): string {
  if (n === 0) return "";
  if (n === 1) return "There is one nonstop flight today, so there is nothing to compare it with.";
  if (allSame) {
    const planes = [...byKey.values()].some((c) => c.edges.aircraft > 0);
    return planes
      ? `All ${n} flights today look about the same for turbulence, so choose on the plane, the time and the price.`
      : `All ${n} flights today look about the same for smoothness, so choose on time and price.`;
  }
  const sentences: string[] = [];
  const verbs: string[] = [];
  const measures: Array<{ m: Measure; code: string | undefined; verb: string }> = [
    { m: "dep", code: o, verb: "take off" },
    { m: "arr", code: d, verb: "land" },
    { m: "cruise", code: undefined, verb: "leave" },
  ];
  for (const { m, code, verb } of measures) {
    const better = new Set<string>();
    const worse = new Set<string>();
    for (const c of contrasts.values()) {
      const x = c[m];
      if (!x || x.verdict === 0) continue;
      (x.verdict > 0 ? better : worse).add(WINDOW_WORDS[x.window]);
    }
    if (better.size === 0 && worse.size === 0) continue;
    verbs.push(verb);
    const subject = m === "cruise" ? "Flights along this route" : m === "dep" ? `Takeoffs from ${code}` : `Landings at ${code}`;
    const smoother = m === "cruise" ? "usually have a smoother cruise" : "are usually smoother";
    if (better.size > 0) {
      sentences.push(`${subject} ${joinAnd([...better])} ${smoother} than ${worse.size > 0 ? joinAnd([...worse]) : "at the other times today’s flights " + verb}.`);
    } else {
      sentences.push(`${subject} are usually smoother at other times of day than ${joinAnd([...worse])}.`);
    }
  }
  const cruiseTested = [...contrasts.values()].some((c) => c.cruise !== null);
  if (cruiseTested && !verbs.includes("leave")) sentences.push("The cruise is about the same all day.");
  return `Today the flights differ mostly in when they ${joinAnd(verbs)}. ${sentences.join(" ")}`;
}

// ── For the visitor ─────────────────────────────────────────────────────────

/** The flight's advantages in the visitor's order, at most MAX_SHOWN. */
export function shownDifferences(c: FlightComparison | undefined, order: readonly RatingCategory[]): Difference[] {
  if (!c) return [];
  const w = weights(order);
  return [...c.differences].sort((a, b) => w[b.category] - w[a.category]).slice(0, MAX_SHOWN);
}

/** The "For you" score: Σ weight × edge (weights 4, 3, 2, 1 by the visitor's order). Higher is better. */
export function dayScore(c: FlightComparison | undefined, order: readonly RatingCategory[]): number {
  if (!c) return 0;
  const w = weights(order);
  let score = 0;
  for (const cat of RATING_CATEGORIES) score += w[cat] * c.edges[cat];
  return score;
}

/** 1 = best for this visitor among `keys` (ties share the rank). */
export function smoothRank(key: string, keys: readonly string[], day: DayComparison, order: readonly RatingCategory[]): number {
  const mine = dayScore(day.byKey.get(key), order);
  let above = 0;
  for (const k of keys) if (dayScore(day.byKey.get(k), order) > mine) above++;
  return above + 1;
}

/** A tie for the top among more flights than this gets no "Smoothest for you" (a third of the list, at least 3). */
function maxMarked(count: number): number {
  return Math.max(3, Math.floor(count / 3));
}

/**
 * The flights among `keys` (those on screen) that are best for this visitor, for "Smoothest for you": the
 * top score, when it is above zero, beats at least one flight, belongs to flights with an edge at cruise,
 * at takeoff & landing or in aircraft size, and is shared by no more than a third of the list (at least 3).
 */
export function smoothestForYou(keys: readonly string[], day: DayComparison, order: readonly RatingCategory[]): ReadonlySet<string> {
  const out = new Set<string>();
  if (keys.length < 2) return out;
  const scores = keys.map((k) => dayScore(day.byKey.get(k), order));
  const best = Math.max(...scores);
  if (best <= 0 || scores.every((s) => s === best)) return out;
  const top = keys.filter((_, i) => scores[i] === best);
  if (top.length > maxMarked(keys.length)) return out;
  const smoothEdge = (k: string) => {
    const e = day.byKey.get(k)?.edges;
    return !!e && (e.cruise > 0 || e.takeoff_landing > 0 || e.aircraft > 0);
  };
  if (!top.every(smoothEdge)) return out;
  for (const k of top) out.add(k);
  return out;
}

/** The card's line(s) for analytics: the kinds shown, comma-separated ("" when the neutral line shows). */
export function differenceKinds(c: FlightComparison | undefined, order: readonly RatingCategory[]): string {
  return shownDifferences(c, order).map((x) => x.kind).join(",");
}
