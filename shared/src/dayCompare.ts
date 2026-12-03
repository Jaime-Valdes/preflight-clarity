/*
 * Version D, iteration 3 (docs/ITERATION_3.md): what sets each flight apart from the day's other flights.
 *
 * Weeks out, the cruise and takeoff & landing ratings come from the route's and the airports' measured
 * history for the month (shared/src/routeHistory.ts), at any time of day, so the flights on a route rate
 * alike and a rating never contradicts a card's reasons. What really differs between them is the time of
 * day, the aircraft and the cabin. compareDay works those out once per route-day:
 *
 *  - Time of day: each flight's window against the pooled other windows today's flights use, at takeoff
 *    from its origin, at cruise along the route (by the time it sets off) and at landing at its
 *    destination, on the completely smooth share (not a single bump). That is the figure that tells flights
 *    apart: the share with no more than light bumps is about the same at almost every time of day, so it
 *    only reassures (the route summary and the rating sheets lead with it, and the Why? panel pairs it with
 *    every comparison). A difference counts only when contrastWindow says so (≥ 5 points apart, ≥ 50
 *    flights on each side, 95% two-proportion test); otherwise the times are "about the same". Takeoff &
 *    landing is an edge when one end is clearly smoother and neither end clearly less so (both ends count
 *    double); one of each is neither.
 *  - Aircraft: the type class (ratings.ts aircraftClass: regional jet, single-aisle jet, wide-body jet),
 *    when it is above the class most of today's flights are. The card's line names the same class as the
 *    rating, so the two never disagree. Never a negative.
 *  - Space & quiet: ≥ 1 inch more legroom or ≥ 0.5 inch more width than most of today's flights, or a
 *    cabin ≥ 2 dB quieter than the day's median, as one line. The typical fullness is a modelled
 *    pattern, not real loads, so it never sets a flight apart.
 *
 * One calculation: a flight's reasons (its advantages, at most one per category and MAX_SHOWN on its card,
 * in the visitor's order) carry points (the category's weight in the visitor's order × the reason's
 * strength), and a time of day clearly less smooth than the day's others takes them away. That one is never
 * a line on the card (anxious flyers fixate on mild negatives): the flight gets no timing reason for it,
 * ranks lower, can't be marked, and its Why? panel says so ("Not marked: landings at BOS are more often
 * completely smooth at other times of day"). The "For you" score is the sum, the sort follows it, and
 * "Smoothest for you" goes to the top score. Flights with the same reasons and the same Why? note always
 * score, sort and mark alike.
 *
 * The copy speaks for flights at these airports at this time of year ("more often"), never for this
 * flight: it rests on the measured history at every lead time, because the 2-day forecast is still
 * illustrative. No percentage on the card; no share printed from fewer than MIN_SAMPLE flights. Calm words
 * only (shared/scripts/check-day-compare.ts checks every line).
 *
 * Pure and deterministic: no clock, no fetch.
 */
import { monthName } from "./dates";
import {
  RATING_CATEGORIES,
  aircraftClass,
  aircraftClassLabel,
  cruiseLabelFor,
  takeoffLandingLabelFor,
  type Rating,
  type RatingCategory,
  type SizeTier,
} from "./ratings";
import {
  WINDOW_WORDS,
  WHERE_LABELS,
  airportHistoryFor,
  contrastWindow,
  enoughToShow,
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
  | "single_aisle"
  | "roomier_seat"
  | "quieter"
  | "roomier_quieter";

/**
 * What decided a reason, for analytics (docs/ANALYTICS.md `difference_basis`): the completely smooth share by time of
 * day, the aircraft's type class, or the seat and cabin figures.
 */
export type DifferenceBasis = "completely_smooth" | "aircraft_class" | "seat_and_noise";

/** One thing that sets a flight apart, for the better: a line for the card, in the visitor's words. */
export interface Difference {
  kind: DifferenceKind;
  category: RatingCategory;
  text: string;
  /** How much it counts before the visitor's weight: 2 for both ends of the flight, else 1. */
  strength: number;
  basis: DifferenceBasis;
}

export type Edge = -1 | 0 | 1;

export interface FlightComparison {
  key: string;
  /** Per category: 1 clearly better than the day's other flights, -1 clearly less so, 0 about the same. */
  edges: Record<RatingCategory, Edge>;
  /** Its advantages, at most one per category (the card shows up to MAX_SHOWN of them, in the visitor's order). */
  differences: Difference[];
  /** For "Why?": how its times of day compare, with both figures (or words, below MIN_SAMPLE flights). */
  details: string[];
  /** The card's line when it shows no difference: "typical", or "no_edge" when it is clearly less smooth at something. */
  neutral: "typical" | "no_edge";
  /**
   * When a time of day is clearly less smooth than the day's others, the Why? panel's line: "Not marked: landings at
   * BOS are more often completely smooth at other times of day". Never on the card face. Null otherwise.
   */
  whyNote: string | null;
  /** How much the clearly less smooth times count against it before the visitor's weight, per category (0 for none). */
  against: Record<"cruise" | "takeoff_landing", number>;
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
  /** No flight is clearly smoother or less smooth than another by its time of day (always true below 2 flights). */
  allSame: boolean;
  byKey: ReadonlyMap<string, FlightComparison>;
  summary: RouteSummary;
}

/** The card's line when nothing sets the flight apart. */
export const NEUTRAL_TEXT: Record<FlightComparison["neutral"], string> = {
  typical: "Typical for this route today",
  no_edge: "No smoothness edge today",
};

/** Most reasons a card shows, in the visitor's order; the "For you" score counts exactly these. */
export const MAX_SHOWN = 3;

/** The figure that decides every time-of-day comparison. */
export const TIMING_BASIS: DifferenceBasis = "completely_smooth";

// ── Helpers ──────────────────────────────────────────────────────────────────

const withCommas = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const hourOf = (hhmm: string) => Number(hhmm.slice(0, 2)) + Number(hhmm.slice(3, 5)) / 60;
const joinAnd = (parts: readonly string[]) => (parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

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

function mostCommon<T extends string>(xs: readonly T[]): T | null {
  const counts = new Map<T, number>();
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

const CLASS_RANK: Record<SizeTier, number> = { regional: 0, single_aisle: 1, wide_body: 2 };
/** "regional jets" after "where most of today's flights are". */
const CLASS_PLURAL: Record<SizeTier, string> = { regional: "regional jets", single_aisle: "single-aisle jets", wide_body: "wide-body jets" };

type Measure = "dep" | "cruise" | "arr";

type Contrasts = Record<Measure, WindowContrast | null>;

const NOUN: Record<Measure, { subject: (code: string, window: string) => string; verb: string; strict: string; plain: (code: string) => string }> = {
  dep: { subject: (code, w) => `Takeoffs from ${code} ${w}`, verb: "leave", strict: "had not a single bump", plain: (code) => `takeoffs from ${code}` },
  cruise: {
    subject: (_code, w) => `Flights along this route leaving ${w}`,
    verb: "leave",
    strict: "had not a single bump at cruise",
    plain: () => "the cruise on this route",
  },
  arr: { subject: (code, w) => `Landings at ${code} ${w}`, verb: "land", strict: "had not a single bump", plain: (code) => `landings at ${code}` },
};

/**
 * The Why? panel's line: the strict figure first, then the share with no more than light bumps, so a low strict
 * figure never reads as "most were bumpy". "Landings at LAX in the evening: 80% of 509 had not a single bump in
 * December 2025, against 69% at the other times today's flights land. 94% vs 94% had no more than light bumps."
 * No share below MIN_SAMPLE flights: words instead. `routeCalm`: the cruise's share across the day (its windows
 * have no light-bumps share of their own).
 */
function detailLine(measure: Measure, code: string, c: WindowContrast, period: string, routeCalm: { pct: number; flights: number } | null): string {
  const noun = NOUN[measure];
  const subject = noun.subject(code, WINDOW_WORDS[c.window]);
  if (!enoughToShow(c.flights)) return `${subject}: not enough flights at this time of day to compare.`;
  const head = `${subject}: ${shareText(c.mine, true)} of ${withCommas(c.flights)} ${noun.strict}${period ? ` in ${period}` : ""}`;
  const routeLine = routeCalm && enoughToShow(routeCalm.flights) ? ` Across the whole day, ${shareText(routeCalm.pct, true)} of ${withCommas(routeCalm.flights)} had no more than light bumps.` : "";
  if (!enoughToShow(c.restFlights)) {
    const calmMine = c.calm ? ` ${cap(shareText(c.calm.mine, true))} had no more than light bumps.` : routeLine;
    return `${head}. Not enough flights at the other times today’s flights ${noun.verb} to compare.${calmMine}`;
  }
  const tail =
    c.verdict !== 0
      ? ""
      : c.same === "close"
        ? " About the same."
        : c.same === "few"
          ? " Too few flights to tell them apart."
          : " Not far enough apart to count on from one month of readings.";
  const calm = c.calm ? ` ${cap(shareText(c.calm.mine, true))} vs ${shareText(c.calm.rest, true)} had no more than light bumps.` : routeLine;
  return `${head}, against ${shareText(c.rest, true)} at the other times today’s flights ${noun.verb}.${tail}${calm}`;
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

  // The windows today's flights use, per end and airport and per route (a flight "from LGA" may leave from JFK).
  const used = new Map<string, Set<number>>();
  const markUsed = (key: string, w: number) => {
    const set = used.get(key) ?? new Set<number>();
    set.add(w);
    used.set(key, set);
  };
  for (const f of flights) {
    markUsed(`dep:${f.origin.code}`, windowOf(hourOf(f.departTime)));
    markUsed(`cruise:${f.origin.code}-${f.destination.code}`, windowOf(hourOf(f.departTime)));
    markUsed(`arr:${f.destination.code}`, windowOf(hourOf(f.arriveTime)));
  }

  const commonClass = n ? mostCommon(flights.map((f) => aircraftClass(f.aircraft))) : null;
  const classCount = (tier: SizeTier) => flights.filter((f) => aircraftClass(f.aircraft) === tier).length;
  const pitchMode = n ? mode(flights.map((f) => f.airlineStats.seatPitchIn)) : 0;
  const widthMode = n ? mode(flights.map((f) => f.airlineStats.seatWidthIn)) : 0;
  const noiseMedian = n ? median(flights.map((f) => f.aircraft.cabinNoiseDb)) : 0;

  const byKey = new Map<string, FlightComparison>();
  const contrastsByKey = new Map<string, Contrasts>();
  for (const option of options) {
    const f = option.flight;
    const o = f.origin.code;
    const d = f.destination.code;
    const dep = n > 1 ? airportHistoryFor(day, o)?.departures ?? null : null;
    const arr = n > 1 ? airportHistoryFor(day, d)?.arrivals ?? null : null;
    const route = n > 1 ? routeHistoryFor(day, o, d) ?? null : null;
    const departs = windowOf(hourOf(f.departTime));
    const contrasts: Contrasts = {
      dep: dep ? contrastWindow(dep.windows, departs, used.get(`dep:${o}`)) : null,
      cruise: route ? contrastWindow(route.windows, departs, used.get(`cruise:${o}-${d}`)) : null,
      arr: arr ? contrastWindow(arr.windows, windowOf(hourOf(f.arriveTime)), used.get(`arr:${d}`)) : null,
    };
    contrastsByKey.set(option.key, contrasts);
    const v = (c: WindowContrast | null): Edge => (c ? c.verdict : 0);

    const differences: Difference[] = [];
    // Cruise: by the time the flight sets off, along its own route.
    const cruiseEdge = v(contrasts.cruise);
    if (cruiseEdge > 0) {
      differences.push({
        kind: "cruise_time",
        category: "cruise",
        strength: 1,
        basis: TIMING_BASIS,
        text: `Leaves ${WINDOW_WORDS[contrasts.cruise!.window]}, when the cruise on this route is more often completely smooth`,
      });
    }
    // Takeoff & landing: an edge only when no end points the other way; both ends count double.
    const ends = [v(contrasts.dep), v(contrasts.arr)];
    const tlEdge: Edge = ends.some((e) => e > 0) && !ends.some((e) => e < 0) ? 1 : ends.some((e) => e < 0) && !ends.some((e) => e > 0) ? -1 : 0;
    if (tlEdge > 0) {
      if (ends[0] > 0 && ends[1] > 0) {
        differences.push({
          kind: "takeoff_landing_time",
          category: "takeoff_landing",
          strength: 2,
          basis: TIMING_BASIS,
          text: `Takes off from ${o} and lands at ${d} at times when more takeoffs and landings there are completely smooth`,
        });
      } else if (ends[0] > 0) {
        differences.push({
          kind: "takeoff_time",
          category: "takeoff_landing",
          strength: 1,
          basis: TIMING_BASIS,
          text: `Takes off from ${o} ${WINDOW_WORDS[contrasts.dep!.window]}, when takeoffs there are more often completely smooth`,
        });
      } else {
        differences.push({
          kind: "landing_time",
          category: "takeoff_landing",
          strength: 1,
          basis: TIMING_BASIS,
          text: `Lands at ${d} ${WINDOW_WORDS[contrasts.arr!.window]}, when landings there are more often completely smooth`,
        });
      }
    }
    // Aircraft: its class (the rating's own word) above the class most of today's flights are.
    const cls = aircraftClass(f.aircraft);
    let aircraftEdge: Edge = 0;
    if (commonClass && CLASS_RANK[cls] > CLASS_RANK[commonClass]) {
      aircraftEdge = 1;
      const count = classCount(cls);
      const label = aircraftClassLabel(cls);
      differences.push({
        kind: cls === "wide_body" ? "wide_body" : "single_aisle",
        category: "aircraft",
        strength: 1,
        basis: "aircraft_class",
        text:
          cls === "wide_body"
            ? `${count === 1 ? "The only wide-body jet today" : `A wide-body jet, one of ${count} today`}; big planes feel bumps a little less`
            : `A ${label.toLowerCase()}, where most of today’s flights are smaller ${CLASS_PLURAL[commonClass]}`,
      });
    }
    // Space & quiet, as one line.
    const st = f.airlineStats;
    const legroom = n > 1 && st.seatPitchIn >= pitchMode + 1;
    const width = n > 1 && st.seatWidthIn >= widthMode + 0.5;
    const quieter = n > 1 && f.aircraft.cabinNoiseDb <= noiseMedian - 2;
    const seat = legroom && width ? "more legroom and a wider seat" : legroom ? "more legroom" : width ? "a wider seat" : "";
    if (seat || quieter) {
      differences.push({
        kind: seat && quieter ? "roomier_quieter" : seat ? "roomier_seat" : "quieter",
        category: "space",
        strength: 1,
        basis: "seat_and_noise",
        text: seat && quieter ? `${cap(seat)}, and a quieter cabin, than most of today’s flights` : seat ? `${cap(seat)} than most of today’s flights` : "A quieter cabin than most of today’s flights",
      });
    }
    const spaceEdge: Edge = seat || quieter ? 1 : 0;

    // Why?: in the order the flight meets them, takeoff, cruise, landing.
    const details: string[] = [];
    if (contrasts.dep) details.push(detailLine("dep", o, contrasts.dep, airportHistoryFor(day, o)?.period ?? "", null));
    if (contrasts.cruise) details.push(detailLine("cruise", o, contrasts.cruise, route?.period ?? "", route ? { pct: route.calmPct, flights: route.flights } : null));
    if (contrasts.arr) details.push(detailLine("arr", d, contrasts.arr, airportHistoryFor(day, d)?.period ?? "", null));

    // Against it: a time clearly less smooth (at takeoff & landing, only when no end is clearly smoother, as the edge).
    const against = { cruise: cruiseEdge < 0 ? 1 : 0, takeoff_landing: tlEdge < 0 ? ends.filter((e) => e < 0).length : 0 };
    const lessSmooth: string[] = [];
    if (tlEdge < 0 && ends[0] < 0) lessSmooth.push(NOUN.dep.plain(o));
    if (cruiseEdge < 0) lessSmooth.push(NOUN.cruise.plain(o));
    if (tlEdge < 0 && ends[1] < 0) lessSmooth.push(NOUN.arr.plain(d));
    const whyNote =
      lessSmooth.length === 0
        ? null
        : `Not marked: ${joinAnd(lessSmooth)} ${lessSmooth.length === 1 && cruiseEdge < 0 ? "is" : "are"} more often completely smooth at other times of day.`;

    byKey.set(option.key, {
      key: option.key,
      edges: { cruise: cruiseEdge, takeoff_landing: tlEdge, aircraft: aircraftEdge, space: spaceEdge },
      differences,
      details,
      neutral: whyNote ? "no_edge" : "typical",
      whyNote,
      against,
    });
  }

  const allSame = n < 2 || [...byKey.values()].every((c) => c.edges.takeoff_landing === 0 && c.edges.cruise === 0);
  return { flights: n, allSame, byKey, summary: summarize(options, ratings, day, date, allSame, contrastsByKey, byKey) };
}

// ── The route summary ────────────────────────────────────────────────────────

/** "96% of 530 flights · 79% completely smooth": no more than light bumps first, no share below MIN_SAMPLE flights. */
function figureValue(calmPct: number, smoothPct: number, flights: number, noun: string): string {
  if (!enoughToShow(flights)) return `Not enough ${noun} measured to show a figure`;
  return `${shareText(calmPct)} of ${withCommas(flights)} ${noun} · ${shareText(smoothPct)} completely smooth`;
}

/** The two figures, defined once in "The numbers" (the rating sheets carry the same words). */
export const FIGURE_DEFINITIONS: ReadonlyArray<{ label: string; value: string }> = [
  { label: "No more than light bumps", value: "None of the plane’s own turbulence readings reached the level ICAO, the international aviation body, calls moderate" },
  { label: "Completely smooth", value: "Not a single bump: every reading at the level ICAO counts as no turbulence. Used to tell today’s flights apart" },
];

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
    numbers.push({ label: "Cruise along this route, no more than light bumps", value: figureValue(route.calmPct, route.smoothPct, route.flights, "flights") });
    numbers.push({
      label: "Of them, trips on this route",
      value: `${withCommas(route.ownTrips)} · the others cruised along at least half of its path`,
    });
    if (route.where) numbers.push({ label: "Bumps most often", value: WHERE_LABELS[route.where] });
  }
  if (dep) numbers.push({ label: `Takeoffs from ${o}, no more than light bumps`, value: figureValue(dep.calmPct, dep.smoothPct, dep.flights, "takeoffs") });
  if (arr) numbers.push({ label: `Landings at ${d}, no more than light bumps`, value: figureValue(arr.calmPct, arr.smoothPct, arr.flights, "landings") });
  if (period) numbers.push({ label: "Measured", value: period });
  if (route || dep || arr) numbers.push(...FIGURE_DEFINITIONS);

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
      ? `All ${n} flights today look about the same for turbulence, so choose on the plane and the time.`
      : `All ${n} flights today look about the same for smoothness, so choose on the time that suits you.`;
  }
  const sentences: string[] = [];
  const measures: Array<{ m: Measure; subject: string; verb: string }> = [
    { m: "dep", subject: `Takeoffs from ${o}`, verb: "leave" },
    { m: "cruise", subject: "The cruise on this route", verb: "leave" },
    { m: "arr", subject: `Landings at ${d}`, verb: "land" },
  ];
  const differs: Measure[] = [];
  for (const { m, subject, verb } of measures) {
    const better = new Set<string>();
    const worse = new Set<string>();
    for (const c of contrasts.values()) {
      const x = c[m];
      if (!x || x.verdict === 0) continue;
      (x.verdict > 0 ? better : worse).add(WINDOW_WORDS[x.window]);
    }
    if (better.size === 0 && worse.size === 0) continue;
    differs.push(m);
    const is = m === "cruise" ? "is" : "are";
    const lead = m === "cruise" ? `${subject} ${is} more often completely smooth for flights leaving` : `${subject}`;
    if (better.size > 0) {
      sentences.push(
        m === "cruise"
          ? `${lead} ${joinAnd([...better])} than ${worse.size > 0 ? joinAnd([...worse]) : `at the other times today’s flights ${verb}`}.`
          : `${lead} ${joinAnd([...better])} are more often completely smooth than ${worse.size > 0 ? joinAnd([...worse]) : `at the other times today’s flights ${verb}`}.`,
      );
    } else {
      sentences.push(`${subject} ${is} more often completely smooth at other times of day than ${joinAnd([...worse])}.`);
    }
  }
  const when = joinAnd([differs.includes("dep") ? "take off" : differs.includes("cruise") ? "leave" : "", differs.includes("arr") ? "land" : ""].filter(Boolean));
  return `Today the flights differ mostly in when they ${when}. ${sentences.join(" ")}`;
}

// ── For the visitor ─────────────────────────────────────────────────────────

/** Each reason's points for this visitor: the category's weight × the reason's strength. */
function pointsOf(d: Difference, w: Record<RatingCategory, number>): number {
  return w[d.category] * d.strength;
}

/** The reasons the card shows: in the visitor's order of priorities, at most MAX_SHOWN. */
export function shownDifferences(c: FlightComparison | undefined, order: readonly RatingCategory[]): Difference[] {
  if (!c) return [];
  const w = weights(order);
  return [...c.differences].sort((a, b) => w[b.category] - w[a.category]).slice(0, MAX_SHOWN);
}

/**
 * The "For you" score: the points of the reasons its card shows, less what its clearly less smooth times take away
 * (each category's weight × how much), and nothing else. Higher is better.
 */
export function dayScore(c: FlightComparison | undefined, order: readonly RatingCategory[]): number {
  if (!c) return 0;
  const w = weights(order);
  const gained = shownDifferences(c, order).reduce((sum, d) => sum + pointsOf(d, w), 0);
  return gained - w.cruise * c.against.cruise - w.takeoff_landing * c.against.takeoff_landing;
}

/** The "For you" order between two flights: the score; the caller breaks ties (the earlier departure). */
export function compareForYou(a: FlightComparison | undefined, b: FlightComparison | undefined, order: readonly RatingCategory[]): number {
  return dayScore(b, order) - dayScore(a, order);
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

/** The categories whose reasons speak to smoothness itself (space & quiet alone never earns the mark). */
const SMOOTH_CATEGORIES: readonly RatingCategory[] = ["cruise", "takeoff_landing", "aircraft"];

/**
 * The flights among `keys` (those on screen) that are best for this visitor, for "Smoothest for you": the top
 * score, when it is above zero, beats at least one flight, includes a reason about smoothness (cruise, takeoff &
 * landing or the aircraft) and no Why? note, and is shared by no more than a third of the list (at least 3). The
 * score is the sum of the card's reasons less its note's times, so flights with the same reasons and the same note
 * are always marked alike.
 */
export function smoothestForYou(keys: readonly string[], day: DayComparison, order: readonly RatingCategory[]): ReadonlySet<string> {
  const out = new Set<string>();
  if (keys.length < 2) return out;
  const scores = keys.map((k) => dayScore(day.byKey.get(k), order));
  const best = Math.max(...scores);
  if (best <= 0 || scores.every((s) => s === best)) return out;
  const top = keys.filter((_, i) => scores[i] === best);
  if (top.length > maxMarked(keys.length)) return out;
  const smoothEdge = (k: string) =>
    !day.byKey.get(k)?.whyNote && shownDifferences(day.byKey.get(k), order).some((d) => SMOOTH_CATEGORIES.includes(d.category));
  if (!top.every(smoothEdge)) return out;
  for (const k of top) out.add(k);
  return out;
}

/**
 * Why a marked flight is first, for its "Why?" panel. `chosen`: the visitor ranked their priorities ("what you ranked
 * highest"), else the usual order.
 */
export function smoothestWhy(key: string, keys: readonly string[], day: DayComparison, order: readonly RatingCategory[], chosen: boolean): string | null {
  const set = smoothestForYou(keys, day, order);
  if (!set.has(key)) return null;
  const others = set.size - 1;
  const reasons = shownDifferences(day.byKey.get(key), order).length;
  const what = chosen ? "what you ranked highest" : "what comes first in the usual order";
  const tie = others > 0 ? `; ${others} other ${others === 1 ? "flight counts" : "flights count"} the same` : "";
  return `Marked because ${reasons === 1 ? "its reason above counts" : `its ${reasons} reasons above count`} for the most of ${what} among today’s flights${tie}.`;
}

/** The card's line(s) for analytics: the kinds shown, comma-separated ("" when the neutral line shows). */
export function differenceKinds(c: FlightComparison | undefined, order: readonly RatingCategory[]): string {
  return shownDifferences(c, order).map((x) => x.kind).join(",");
}

/** What decided each of the card's lines, for analytics, in the same order as differenceKinds. */
export function differenceBases(c: FlightComparison | undefined, order: readonly RatingCategory[]): string {
  return shownDifferences(c, order).map((x) => x.basis).join(",");
}
