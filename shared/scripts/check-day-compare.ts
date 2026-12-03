/*
 * Checks for shared/src/dayCompare.ts (docs/ITERATION_3.md): what sets each flight apart from the day's
 * other flights, the route summary and "Smoothest for you". Runs on the real measured table
 * (backend/src/lib/routeHistory/route-history.json) over a sweep of US routes and dates, and scans
 * the results page's copy for the calm-copy rule. The follow-ups' rules (2026-12-02):
 *  - no share is printed from fewer than MIN_SAMPLE flights, anywhere (comparisons, summary, rating sheets);
 *  - two figures, two jobs: the completely smooth share (not a single bump) decides every time-of-day reason, and the
 *    Why? lines lead with it; the summary and the rating sheets lead with "no more than light bumps";
 *  - no card shows a percentage, and no card shows a line against the flight (that goes in its Why? note);
 *  - flights with the same visible reasons and the same Why? note always get the same score, place and mark;
 *  - the aircraft line on a card names the same class as the aircraft rating.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addDays } from "../src/dates";
import {
  compareDay,
  compareForYou,
  dayScore,
  differenceBases,
  differenceKinds,
  MAX_SHOWN,
  NEUTRAL_TEXT,
  shownDifferences,
  smoothestForYou,
  smoothestWhy,
  smoothRank,
  type DayComparison,
  type FlightComparison,
} from "../src/dayCompare";
import { getAirport, POPULAR_AIRPORT_CODES } from "../src/airports";
import { RATING_CATEGORIES, aircraftClass, aircraftClassLabel, rateFlight, type Rating, type RatingCategory } from "../src/ratings";
import {
  DIFF_MIN_PP,
  MIN_SAMPLE,
  WINDOW_WORDS,
  airportHistoryFor,
  contrastWindow,
  routeHistoryDay,
  routeHistoryFor,
  windowOf,
  type RouteHistoryDay,
  type RouteHistoryTable,
  type WindowFigure,
} from "../src/routeHistory";
import { searchFlights, type FlightOption } from "../src/search";

let failures = 0;
function check(ok: boolean, message: string): void {
  if (ok) return;
  failures += 1;
  if (failures <= 40) console.error(`FAIL ${message}`);
}

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const table = JSON.parse(readFileSync(join(root, "backend/src/lib/routeHistory/route-history.json"), "utf8")) as RouteHistoryTable;

/** The calm-copy rule (the same words check-ratings.ts bans), plus "safe" in any form. */
const BANNED =
  /\b(danger\w*|risk\w*|warning\w*|severe\w*|scared|scary|fear\w*|unsafe|safe|safer|safest|safely|safety|crash\w*|emergenc\w*|alarm\w*|worr(?:y|ies|ied|ying))\b/i;
/** Weeks out (and, until the real forecast, always) the comparisons speak for the route, never predict this flight. */
const PREDICTION = /\bexpect\w*|\bthis flight\b|this week|\bscore\b|\bof 100\b(?! (?:flights|were|had|takeoffs|landings)\b)/i;
const BROKEN = /undefined|NaN|\[object|\bnull\b/;
/** A printed share and the flights behind it: "94% of 1,543", "nearly all of 72". */
const SHARE_OF = /(\d+(?:\.\d+)?%|[Nn]early all) of ([\d,]+)/g;

/**
 * No share from fewer than MIN_SAMPLE flights, and the two figures in the right order. `lead`: "calm" (the summary
 * and the rating sheets reassure first: "no more than light bumps" before "completely smooth" when both are there) or
 * "strict" (a Why? comparison: "not a single bump" first, then "no more than light bumps" beside it).
 */
function checkFigures(tag: string, value: string, lead: "calm" | "strict" = "calm"): void {
  for (const m of value.matchAll(SHARE_OF)) {
    const n = Number(m[2].replace(/,/g, ""));
    check(n >= MIN_SAMPLE, `${tag}: a share from ${n} flights (under ${MIN_SAMPLE}): "${value}"`);
  }
  // A 0% strict share is real (MIA's afternoon landings in April: none of 120 completely smooth) and may show in a Why?
  // line, from MIN_SAMPLE flights up and beside its light-bumps share; nowhere else.
  check(!/\b0% of\b/.test(value) || (lead === "strict" && /no more than light bumps/.test(value)), `${tag}: a 0% share printed: "${value}"`);
  const calm = value.search(/no more than light bumps/i);
  if (lead === "calm") {
    const strict = value.search(/completely smooth|not a single bump/i);
    check(strict === -1 || calm === -1 || calm < strict, `${tag}: "completely smooth" before "no more than light bumps": "${value}"`);
  } else if (/%|nearly all/i.test(value)) {
    const strict = value.search(/not a single bump/i);
    check(strict !== -1 && calm !== -1 && strict < calm, `${tag}: a Why? comparison names both figures, not a single bump first: "${value}"`);
  }
  check(!/\bwere smooth\b|\bhad a smooth (?:cruise|climb|descent)\b/i.test(value), `${tag}: a share of "smooth" flights without saying which figure: "${value}"`);
}

function checkCopy(tag: string, value: string, lead: "calm" | "strict" = "calm"): void {
  const m = BANNED.exec(value);
  check(!m, `${tag}: banned word "${m?.[0]}": "${value}"`);
  const p = PREDICTION.exec(value);
  check(!p, `${tag}: forecast voice "${p?.[0]}": "${value}"`);
  check(!BROKEN.test(value), `${tag}: broken text: "${value}"`);
  check(!value.includes("!"), `${tag}: exclamation mark: "${value}"`);
  check(!/illustrative/i.test(value), `${tag}: the measured history is not illustrative: "${value}"`);
  check(!/\b100%/.test(value), `${tag}: a 100% share shown as a figure: "${value}"`);
  checkFigures(tag, value, lead);
}

/** A rating's printed words (the sheet's), checked for the figure rules; its numbers as one text, so their order counts. */
function ratingStrings(r: Rating): string[] {
  return [r.meaning, r.basisText, ...r.factors.map((f) => f.detail), r.numbers.map((n) => `${n.label}: ${n.value}`).join(" | ")];
}

// ── contrastWindow: the thresholds, on the completely smooth share ──────────────

{
  const w = (flights: number, smoothPct: number, window: WindowFigure["window"], calmPct?: number): WindowFigure => ({ window, flights, smoothPct, calmPct });
  const four = (a: WindowFigure, b: WindowFigure) => [w(0, 0, "overnight", 0), a, b, w(0, 0, "evening", 0)];
  const close = contrastWindow(four(w(2000, 80, "morning", 95), w(2000, 75.1, "afternoon", 95)), 1, [1, 2]);
  check(close?.verdict === 0 && close.same === "close", `4.9 points apart is close: ${JSON.stringify(close)}`);
  const few = contrastWindow(four(w(49, 90, "morning", 95), w(500, 80, "afternoon", 95)), 1, [1, 2]);
  check(few?.verdict === 0 && few.same === "few", `49 flights are too few: ${JSON.stringify(few)}`);
  const chance = contrastWindow(four(w(60, 70, "morning", 95), w(60, 64, "afternoon", 95)), 1, [1, 2]);
  check(chance?.verdict === 0 && chance.same === "chance", `6 points on 60 flights is chance: ${JSON.stringify(chance)}`);
  const clear = contrastWindow(four(w(400, 80, "morning", 94), w(400, 70, "afternoon", 94)), 1, [1, 2]);
  const reverse = contrastWindow(four(w(400, 80, "morning", 94), w(400, 70, "afternoon", 94)), 2, [1, 2]);
  check(clear?.verdict === 1 && clear.same === null && reverse?.verdict === -1, `10 points on 400 is a difference: ${JSON.stringify(clear)} ${JSON.stringify(reverse)}`);
  // The strict figure decides: the same light-bumps share everywhere, a clear strict gap → a difference; the reverse → none.
  check(clear?.calm?.mine === 94 && clear.calm.rest === 94, `the light-bumps pair rides along: ${JSON.stringify(clear?.calm)}`);
  const calmOnly = contrastWindow(four(w(400, 70, "morning", 99), w(400, 70, "afternoon", 80)), 1, [1, 2]);
  check(calmOnly?.verdict === 0, `a gap in no more than light bumps alone decides nothing: ${JSON.stringify(calmOnly)}`);
  check(contrastWindow(four(w(400, 80, "morning"), w(400, 70, "afternoon")), 1, [1]) === null, "one window alone has nothing to compare with");
  const pooled = contrastWindow([w(500, 10, "overnight", 50), w(400, 80, "morning", 95), w(400, 79, "afternoon", 95), w(0, 0, "evening", 0)], 1, [1, 2]);
  check(pooled?.verdict === 0 && pooled.rest === 79, `only today's windows are pooled: ${JSON.stringify(pooled)}`);
  // The cruise's windows carry no light-bumps share: compared on the strict share, with no pair.
  const cruise = contrastWindow([w(400, 90, "overnight"), w(400, 60, "morning"), w(0, 0, "afternoon"), w(0, 0, "evening")], 0, [0, 1]);
  check(cruise?.verdict === 1 && cruise.calm === null, `a cruise window is compared on the strict share alone: ${JSON.stringify(cruise)}`);
}

// ── The minimum sample on a made-up day: a window of 1 flight prints no share ──

{
  const date = "2026-12-11";
  const { options } = searchFlights({ origin: "LGA", destination: "BOS", date });
  const real = routeHistoryDay(table, options.map((x) => [x.flight.origin.code, x.flight.destination.code] as const), date);
  // LGA's departures with almost nothing in the morning and afternoon (1 flight, 0 flights), plenty in the evening.
  const lga = real.airports!.LGA!;
  const thin: RouteHistoryDay = {
    ...real,
    airports: {
      ...real.airports,
      LGA: {
        ...lga,
        departures: {
          ...lga.departures!,
          windows: [
            { window: "overnight", flights: 0, smoothPct: 0, calmPct: 0 },
            { window: "morning", flights: 1, smoothPct: 100, calmPct: 100 },
            { window: "afternoon", flights: 0, smoothPct: 0, calmPct: 0 },
            { window: "evening", flights: 400, smoothPct: 40, calmPct: 85 },
          ],
        },
      },
    },
  };
  const cmp = compareDay(options, new Map(), thin, date);
  let sawWords = false;
  for (const c of cmp.byKey.values()) {
    for (const line of c.details) {
      checkCopy(`thin LGA ${c.key}`, line, "strict");
      if (/Takeoffs from LGA in the (morning|afternoon)/.test(line)) {
        sawWords = true;
        check(!/%/.test(line) && /not enough flights/i.test(line), `a window under ${MIN_SAMPLE} flights is said in words: "${line}"`);
      }
    }
  }
  check(sawWords, "the thin windows were described");
}

// ── A sweep of real route-days ─────────────────────────────────────────────

const ORDERS: RatingCategory[][] = [
  [...RATING_CATEGORIES],
  ["takeoff_landing", "cruise", "aircraft", "space"],
  ["aircraft", "cruise", "takeoff_landing", "space"],
  ["space", "aircraft", "takeoff_landing", "cruise"],
];
const US = POPULAR_AIRPORT_CODES.filter((c) => {
  const a = getAirport(c);
  return a && (a.country === "US" || a.country === "PR");
}).slice(0, 22);
const DATES = ["2026-12-11", "2027-01-15", "2027-04-09", "2027-07-16", "2027-10-08"];

let days = 0;
let multiDays = 0;
let marked = 0;
let allSameDays = 0;
let flightsSeen = 0;
let labelled = 0;
let sameReasonPairs = 0;
let aircraftLines = 0;
let timingFlights = 0;
let timingDays = 0;
let timingChecked = 0;

const TIMING = new Set(["cruise_time", "takeoff_time", "landing_time", "takeoff_landing_time"]);
const hourOf = (hhmm: string) => Number(hhmm.slice(0, 2)) + Number(hhmm.slice(3, 5)) / 60;

/**
 * What a card's face shows (DResultCard): the mark, the reasons in the visitor's order, or the neutral line. The Why?
 * panel (the details, the mark's reason, the note) is not the face.
 */
function cardFace(c: FlightComparison, order: readonly RatingCategory[], isMarked: boolean): string[] {
  const shown = shownDifferences(c, order);
  return [...(isMarked ? ["Smoothest for you"] : []), ...(shown.length ? shown.map((d) => d.text) : [NEUTRAL_TEXT[c.neutral]])];
}

/** The pooled strict share of the other windows today's flights use, worked out here from the raw windows. */
function strictGap(windows: readonly WindowFigure[], mine: number, used: ReadonlySet<number>): number | null {
  let n = 0;
  let s = 0;
  for (const i of used) {
    if (i === mine) continue;
    n += windows[i].flights;
    s += (windows[i].flights * windows[i].smoothPct) / 100;
  }
  return n > 0 ? windows[mine].smoothPct - (100 * s) / n : null;
}

/**
 * A time-of-day reason rests on the completely smooth share: recomputed here from the day's raw windows, the flight's
 * window is at least DIFF_MIN_PP points smoother on that share than the others today's flights use.
 */
function checkTiming(tag: string, o: FlightOption, kind: string, options: readonly FlightOption[], history: RouteHistoryDay): void {
  const f = o.flight;
  const depW = windowOf(hourOf(f.departTime));
  const arrW = windowOf(hourOf(f.arriveTime));
  const usedOf = (pick: (x: FlightOption) => boolean, win: (x: FlightOption) => number) => new Set(options.filter(pick).map(win));
  const ends: Array<{ windows: readonly WindowFigure[] | undefined; mine: number; used: Set<number> }> = [];
  if (kind === "cruise_time") {
    ends.push({
      windows: routeHistoryFor(history, f.origin.code, f.destination.code)?.windows,
      mine: depW,
      used: usedOf((x) => x.flight.origin.code === f.origin.code && x.flight.destination.code === f.destination.code, (x) => windowOf(hourOf(x.flight.departTime))),
    });
  }
  if (kind === "takeoff_time" || kind === "takeoff_landing_time") {
    ends.push({ windows: airportHistoryFor(history, f.origin.code)?.departures?.windows, mine: depW, used: usedOf((x) => x.flight.origin.code === f.origin.code, (x) => windowOf(hourOf(x.flight.departTime))) });
  }
  if (kind === "landing_time" || kind === "takeoff_landing_time") {
    ends.push({ windows: airportHistoryFor(history, f.destination.code)?.arrivals?.windows, mine: arrW, used: usedOf((x) => x.flight.destination.code === f.destination.code, (x) => windowOf(hourOf(x.flight.arriveTime))) });
  }
  for (const e of ends) {
    const gap = e.windows ? strictGap(e.windows, e.mine, e.used) : null;
    timingChecked++;
    check(gap !== null && gap >= DIFF_MIN_PP, `${tag} ${o.key} ${kind}: the reason rests on the completely smooth share (gap ${gap?.toFixed(1)} points)`);
  }
}

function checkDay(
  tag: string,
  cmp: DayComparison,
  options: readonly FlightOption[],
  ratings: ReadonlyMap<string, readonly Rating[]>,
  history: RouteHistoryDay | null,
): void {
  const keys = options.map((o) => o.key);
  const s = cmp.summary;
  for (const [field, value] of [["title", s.title], ["basis", s.basis], ["today", s.today]] as const) if (value) checkCopy(`${tag} summary.${field}`, value);
  if (s.headline) {
    checkCopy(`${tag} summary.headline`, s.headline);
    check(/^Usually a /.test(s.headline), `${tag}: the headline speaks for the route ("Usually…"): "${s.headline}"`);
  }
  for (const n of s.numbers) checkCopy(`${tag} numbers ${n.label}`, `${n.label}: ${n.value}`);
  if (s.numbers.length > 0) check(s.numbers.filter((n) => /^Completely smooth$/.test(n.label)).length === 1, `${tag}: "The numbers" defines completely smooth once`);
  if (cmp.flights >= 2) check(cmp.allSame === /look about the same/.test(s.today), `${tag}: today line and allSame agree: ${cmp.allSame} "${s.today}"`);

  let anySmoothEdge = false;
  let anyTiming = false;
  for (const o of options) {
    const c = cmp.byKey.get(o.key)!;
    if (c.edges.takeoff_landing !== 0 || c.edges.cruise !== 0) anySmoothEdge = true;
    for (const d of c.differences) {
      checkCopy(`${tag} ${c.key} ${d.kind}`, d.text);
      check(d.text.length <= 110, `${tag}: a card line stays short (${d.text.length}): "${d.text}"`);
      if (TIMING.has(d.kind)) {
        anyTiming = true;
        check(d.basis === "completely_smooth" && /completely smooth/.test(d.text), `${tag} ${c.key}: a time-of-day reason is decided by, and says, completely smooth: "${d.text}"`);
        if (history) checkTiming(tag, o, d.kind, options, history);
      }
    }
    for (const line of c.details) checkCopy(`${tag} ${c.key} detail`, line, "strict");
    for (const cat of RATING_CATEGORIES) {
      const has = c.differences.filter((d) => d.category === cat).length;
      check(has === (c.edges[cat] > 0 ? 1 : 0), `${tag} ${c.key}: ${cat} edge ${c.edges[cat]} vs lines ${c.differences.map((d) => d.kind)}`);
    }
    check(c.edges.aircraft >= 0 && c.edges.space >= 0, `${tag} ${c.key}: aircraft and space never count against a flight`);
    const against = c.edges.cruise < 0 || c.edges.takeoff_landing < 0;
    check(c.neutral === (against ? "no_edge" : "typical"), `${tag} ${c.key}: neutral line`);
    check(Boolean(c.whyNote) === against && (c.whyNote === null || /^Not marked: .+ more often completely smooth at other times of day\.$/.test(c.whyNote)), `${tag} ${c.key}: Why? note "${c.whyNote}"`);
    if (c.whyNote) checkCopy(`${tag} ${c.key} why note`, c.whyNote);

    // Aircraft words: the card's line names the class the rating names; nothing calls a regional jet bigger.
    const rating = ratings.get(o.key)?.find((r) => r.category === "aircraft");
    const cls = aircraftClass(o.flight.aircraft);
    check(rating?.label === aircraftClassLabel(cls), `${tag} ${c.key}: the aircraft rating "${rating?.label}" is its class "${aircraftClassLabel(cls)}"`);
    const line = c.differences.find((d) => d.category === "aircraft");
    if (line) {
      aircraftLines++;
      check(line.text.toLowerCase().includes(aircraftClassLabel(cls).toLowerCase()), `${tag} ${c.key}: the card's aircraft line "${line.text}" names its rating "${aircraftClassLabel(cls)}"`);
      check(cls !== "regional", `${tag} ${c.key}: a regional jet called bigger than most`);
    }
    for (const r of ratings.get(o.key) ?? []) if (r.basis === "history" || r.basis === "aircraft") for (const text of ratingStrings(r)) checkFigures(`${tag} ${c.key} ${r.category} sheet`, text);
  }
  check(cmp.allSame === (cmp.flights < 2 || !anySmoothEdge), `${tag}: allSame matches the edges`);

  for (const order of ORDERS) {
    const set = smoothestForYou(keys, cmp, order);
    const scores = keys.map((k) => dayScore(cmp.byKey.get(k), order));
    const best = Math.max(...scores);
    check(set.size <= Math.max(3, Math.floor(keys.length / 3)), `${tag}: at most a third of the list (at least 3) is marked: ${set.size} of ${keys.length}`);
    for (const k of set) {
      check(dayScore(cmp.byKey.get(k), order) === best && best > 0, `${tag}: only the top score is marked`);
      check(smoothRank(k, keys, cmp, order) === 1, `${tag}: a marked flight ranks first`);
      check(shownDifferences(cmp.byKey.get(k), order).some((d) => d.category !== "space"), `${tag}: a marked flight shows a smoothness reason`);
      check(!cmp.byKey.get(k)!.whyNote, `${tag}: a marked flight has no Why? note`);
      const why = smoothestWhy(k, keys, cmp, order, true);
      check(why !== null, `${tag}: a marked flight says why`);
      if (why) checkCopy(`${tag} why`, why);
    }
    const w = new Map(order.map((c, i) => [c, 4 - i]));
    for (let i = 0; i < keys.length; i++) {
      const c = cmp.byKey.get(keys[i])!;
      const shown = shownDifferences(c, order);
      // The card: at most MAX_SHOWN reasons, in the visitor's order, never a percentage, a price or a line against it.
      check(shown.length === Math.min(MAX_SHOWN, c.differences.length), `${tag}: the card shows up to ${MAX_SHOWN} reasons (${shown.length} of ${c.differences.length})`);
      for (let j = 1; j < shown.length; j++) check((w.get(shown[j - 1].category) ?? 1) >= (w.get(shown[j].category) ?? 1), `${tag}: the reasons follow the visitor's order`);
      for (const text of cardFace(c, order, set.has(keys[i]))) {
        check(!/%|\$|\d+ of \d/.test(text), `${tag}: no percentage or price on a card: "${text}"`);
        check(!/other times of day|Not marked/.test(text) && text !== c.whyNote, `${tag}: no line against the flight on its card: "${text}"`);
      }
      check(differenceKinds(c, order) === shown.map((d) => d.kind).join(","), `${tag}: differenceKinds matches the card`);
      check(differenceBases(c, order).split(",").length === differenceKinds(c, order).split(",").length, `${tag}: one basis per kind`);
    }
    // The label rule: the same visible reasons (or neutral line) and the same Why? note → the same score, place and mark.
    const visible = (k: string) => {
      const c = cmp.byKey.get(k)!;
      return [...cardFace(c, order, false), c.whyNote ?? ""].join(" | ");
    };
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        if (visible(keys[i]) !== visible(keys[j])) continue;
        sameReasonPairs++;
        check(scores[i] === scores[j], `${tag}: ${keys[i]} and ${keys[j]} show the same and score ${scores[i]} vs ${scores[j]}`);
        check(set.has(keys[i]) === set.has(keys[j]), `${tag}: ${keys[i]} and ${keys[j]} show the same but only one is marked`);
        check(compareForYou(cmp.byKey.get(keys[i]), cmp.byKey.get(keys[j]), order) === 0, `${tag}: ${keys[i]} and ${keys[j]} show the same but sort apart`);
      }
    }
    // The For you order: a marked flight is never below an unmarked one.
    const sorted = [...keys].sort((a, b) => compareForYou(cmp.byKey.get(a), cmp.byKey.get(b), order));
    let seenUnmarked = false;
    for (const k of sorted) {
      if (!set.has(k)) seenUnmarked = true;
      else check(!seenUnmarked, `${tag}: a marked flight sorts above every unmarked one`);
    }
  }
  const defaultSet = smoothestForYou(keys, cmp, ORDERS[0]);
  if (keys.length >= 2) {
    multiDays += 1;
    if (defaultSet.size > 0) marked += 1;
    if (cmp.allSame) allSameDays += 1;
    if (anyTiming) timingDays += 1;
    flightsSeen += keys.length;
    labelled += defaultSet.size;
    timingFlights += keys.filter((k) => shownDifferences(cmp.byKey.get(k), ORDERS[0]).some((d) => TIMING.has(d.kind))).length;
  }
}

function runDay(origin: string, destination: string, date: string, today: string): void {
  const { options } = searchFlights({ origin, destination, date });
  if (options.length === 0) return;
  const history = routeHistoryDay(table, options.map((x) => [x.flight.origin.code, x.flight.destination.code] as const), date);
  const ratings = new Map(options.map((x) => [x.key, rateFlight({ option: x, today, history })]));
  const cmp = compareDay(options, ratings, history, date);
  days += 1;
  checkDay(`${origin}-${destination} ${date}`, cmp, options, ratings, history);
}

for (const date of DATES) for (const o of US) for (const d of US) if (o !== d) runDay(o, d, date, addDays(date, -20));

// Within 2 days the comparisons still rest on the measured history (no real forecast feed yet): same lines, same voice.
{
  const date = "2026-12-11";
  const { options } = searchFlights({ origin: "JFK", destination: "LAX", date });
  const history = routeHistoryDay(table, options.map((x) => [x.flight.origin.code, x.flight.destination.code] as const), date);
  const weeks = compareDay(options, new Map(options.map((x) => [x.key, rateFlight({ option: x, today: "2026-11-20", history })])), history, date);
  const nearRatings = new Map(options.map((x) => [x.key, rateFlight({ option: x, today: "2026-12-10", history })]));
  const near = compareDay(options, nearRatings, history, date);
  check(
    JSON.stringify([...weeks.byKey.values()]) === JSON.stringify([...near.byKey.values()]) && weeks.summary.today === near.summary.today,
    "the comparisons are the same weeks out and within 2 days",
  );
}

// No history at all (the browser's illustrative day): nothing measured is claimed, nothing differs on smoothness.
{
  const date = "2027-01-15";
  const { options } = searchFlights({ origin: "JFK", destination: "LAX", date });
  const cmp = compareDay(options, new Map(options.map((x) => [x.key, rateFlight({ option: x, today: "2026-12-01", history: null })])), null, date);
  check(cmp.allSame && cmp.summary.source === null && /No turbulence history/.test(cmp.summary.basis), `no history: ${cmp.summary.basis}`);
  for (const c of cmp.byKey.values()) check(c.edges.takeoff_landing === 0 && c.edges.cruise === 0 && c.details.length === 0, "no history, no time-of-day edges");
}

// One flight: nothing to compare.
{
  const date = "2027-01-15";
  const { options } = searchFlights({ origin: "JFK", destination: "LAX", date });
  const one = options.slice(0, 1);
  const history = routeHistoryDay(table, [[one[0].flight.origin.code, one[0].flight.destination.code]], date);
  const cmp = compareDay(one, new Map([[one[0].key, rateFlight({ option: one[0], today: "2026-12-01", history })]]), history, date);
  check(cmp.allSame && cmp.byKey.get(one[0].key)!.differences.length === 0 && smoothestForYou([one[0].key], cmp, RATING_CATEGORIES).size === 0, "one flight: nothing differs, nothing marked");
}

for (const [k, v] of Object.entries(NEUTRAL_TEXT)) checkCopy(`neutral ${k}`, v);

// The results page's and the home sample's own words (string literals in the components).
for (const file of [
  "frontend/components/d/search/DResultCard.tsx",
  "frontend/components/d/search/DRouteSummary.tsx",
  "frontend/components/d/search/DResults.tsx",
  "frontend/components/d/home/DHomeSearch.tsx",
  "frontend/components/d/flight/DTurbulenceSection.tsx",
  "frontend/components/d/flight/DFlightDetail.tsx",
  "frontend/components/d/compare/DCompareTable.tsx",
  "frontend/components/d/flight/DAirlineSection.tsx",
  "frontend/components/d/flight/DSections.tsx",
  "frontend/components/d/flight/DWeatherSection.tsx",
  "frontend/components/d/flight/DFlightHeader.tsx",
  "frontend/lib/d/fleetAges.ts",
]) {
  let text = "";
  try {
    text = readFileSync(join(root, file), "utf8");
  } catch {
    check(false, `${file} is missing`);
  }
  const literals = text.match(/"[^"\n]{3,}"|`[^`]{3,}`|>[^<>{}\n]{3,}</g) ?? [];
  for (const literal of literals) {
    // The owner's landing-v3 button (2026-11-27), kept as written: "worries" is on our stricter list, not the brief's.
    if (literal.includes("Tune this to what worries you most")) continue;
    const m = BANNED.exec(literal);
    check(!m, `${file}: banned word "${m?.[0]}" in ${literal.slice(0, 80)}`);
  }
}

// The card in the component itself: the Why? note sits inside the "Why?" panel (after its id), never on the face; no
// caveat line and no per-flight fare anywhere on D's results, home sample, flight or compare pages.
{
  const card = readFileSync(join(root, "frontend/components/d/search/DResultCard.tsx"), "utf8");
  const panel = card.indexOf("id={whyId}");
  check(!/\bcaveat\b/.test(card.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")), "DResultCard renders no caveat line");
  check(panel > 0 && [...card.matchAll(/whyNote/g)].every((m) => m.index! > panel), "DResultCard shows the Why? note only inside the Why? panel");
  for (const file of [
    "frontend/components/d/search/DResultCard.tsx",
    "frontend/components/d/search/DResults.tsx",
    "frontend/components/d/home/DHomeSearch.tsx",
    "frontend/components/d/flight/DFlightDetail.tsx",
    "frontend/components/d/compare/DCompareTable.tsx",
    "frontend/components/d/compare/DCompareEmpty.tsx",
    "frontend/lib/d/view.ts",
  ]) {
    const text = readFileSync(join(root, file), "utf8");
    check(!/\bfareAt\(|\bfareFor\(|formatFare\(|vs cheapest|open right now|comfortScore/.test(text), `${file}: no per-flight fare, generated open seat or comfort score`);
  }
}

// Nothing generated near departure (docs/REAL_DATA.md, "Status: what D shows near departure"): D's pages take the
// calendar only through lib/d/feeds.ts (no generated forecast, assigned aircraft or gate), its own section bodies
// replace version C's generated ones, and no D file reads the generator's invented airline figures, fleet ages,
// tail numbers, gates, seat maps or weather.
{
  const feeds = readFileSync(join(root, "frontend/lib/d/feeds.ts"), "utf8");
  check(/D_FEEDS = \{ forecast: false, airframe: false, gate: false \}/.test(feeds), "lib/d/feeds.ts: no per-flight feed is marked connected");
  for (const file of [
    "frontend/components/d/flight/DFlightDetail.tsx",
    "frontend/components/d/flight/DFlightHeader.tsx",
    "frontend/components/d/flight/DTurbulenceSection.tsx",
    "frontend/components/d/flight/DAirlineSection.tsx",
    "frontend/components/d/flight/DSections.tsx",
    "frontend/components/d/flight/DWeatherSection.tsx",
    "frontend/components/d/search/DResults.tsx",
    "frontend/components/d/search/DResultCard.tsx",
    "frontend/components/d/compare/DCompareTable.tsx",
    "frontend/components/d/compare/DCompareEmpty.tsx",
    "frontend/components/d/home/DHomeSearch.tsx",
  ]) {
    const code = readFileSync(join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    check(!/\bavailabilityFor\(|\bavailabilityAt\(/.test(code), `${file}: takes the calendar only through dAvailability (lib/d/feeds.ts)`);
    check(!/\bfeeds:\s*\{/.test(code), `${file}: passes no feeds to rateFlight`);
    const m = /safetyScore|crewRating|seatPitchIn|fleetAvgAgeYears|fleetAgeRange|ageYears|tailNumber|deliveredYear|\.gate\b|seatMap|flight\.weather|\.amenities|availability\.airframe \?/.exec(code);
    // DFlightDetail and DCompareTable keep their airframe branches for when a status feed is connected; dAvailability keeps them shut.
    const allowed = (file.endsWith("DFlightDetail.tsx") && m && /ageYears|tailNumber|deliveredYear|availability\.airframe \?/.test(m[0])) || (file.endsWith("DFlightHeader.tsx") && m?.[0] === ".gate");
    check(!m || allowed, `${file}: reads the generator's "${m?.[0]}"`);
  }
  const detail = readFileSync(join(root, "frontend/components/d/flight/DFlightDetail.tsx"), "utf8");
  for (const section of ["airline:", "turbulence:", "aircraft:", "seat:", "sounds:", "weather:"]) {
    check(new RegExp(`\\b${section} \\{[^}]*Body: D\\w+Section`).test(detail), `DFlightDetail: the ${section.slice(0, -1)} section has D's own body`);
  }
}

// Fleet ages from the airlines' own 10-Ks (frontend/lib/d/fleetAges.ts): every catalogue type an airline has a row for
// finds it, figures are plausible, and spot values are as filed.
{
  const { FLEET_AGES, fleetAgeFor } = await import("../../frontend/lib/d/fleetAges");
  for (const [code, table] of Object.entries(FLEET_AGES)) {
    check(/10-K for 2025$/.test(table.source) && table.url.startsWith("https://www.sec.gov/Archives/edgar/data/"), `${code}: fleet-age source "${table.source}"`);
    for (const r of table.rows) check(r.count > 0 && r.avgYears > 0 && r.avgYears < 35, `${code} ${r.type}: ${r.count} aircraft at ${r.avgYears} years`);
  }
  const age = (airline: string, fullName: string, listedAs?: string) => fleetAgeFor(airline, { fullName, listedAs });
  const expect: Array<[string, string, string | undefined, string | null, number | null]> = [
    ["DL", "Airbus A330-900neo", undefined, "A330-900neo", 3.0],
    ["DL", "Boeing 737-900ER", undefined, "737-900ER", 10.0],
    ["DL", "Airbus A220-300", "Airbus A220-100", "A220-100", 6.0],
    ["DL", "Boeing 737-800", "Boeing 717-200", "717", 24.3],
    ["DL", "Airbus A321neo", undefined, "A321neo", 2.0],
    ["DL", "Airbus A321-200", undefined, "A321", 7.0],
    ["DL", "Airbus A320neo", undefined, null, null],
    ["UA", "Boeing 737 MAX 9", undefined, "737 MAX 9", 2.9],
    ["UA", "Boeing 787-10 Dreamliner", undefined, "787-10", 5.2],
    ["UA", "Boeing 787-8 Dreamliner", undefined, "787-8", 12.5],
    ["AS", "Boeing 737-900ER", undefined, "737-900ER", 9.9],
    ["HA", "Airbus A330-200", undefined, "A330-200", 12.5],
    ["B6", "Airbus A220-300", undefined, "A220", 2],
    ["B6", "Airbus A321neo", undefined, "A321neo", 4],
    ["WN", "Boeing 737 MAX 8", undefined, "737 MAX 8", 3],
    ["WN", "Boeing 737-700", undefined, "737-700", 20],
    ["AA", "Boeing 787-8 Dreamliner", undefined, null, null],
    ["OO", "Embraer E175", undefined, null, null],
  ];
  for (const [airline, fullName, listedAs, type, years] of expect) {
    const a = age(airline, fullName, listedAs);
    check((a?.type ?? null) === type && (a?.avgYears ?? null) === years, `fleet age ${airline} ${listedAs ?? fullName}: ${a?.type} ${a?.avgYears}, expected ${type} ${years}`);
  }
}

const share = multiDays ? marked / multiDays : 0;
console.log(
  `day-compare: ${days} route-days (${multiDays} with 2+ flights): "Smoothest for you" on ${Math.round(share * 100)}% of them ` +
    `(${labelled} of ${flightsSeen} flights), all about the same on ${Math.round((allSameDays / Math.max(1, multiDays)) * 100)}%; ` +
    `${sameReasonPairs} same-reason pairs, ${aircraftLines} aircraft lines checked`,
);
console.log(
  `day-compare: time-of-day reasons on ${Math.round((timingDays / Math.max(1, multiDays)) * 100)}% of route-days and ` +
    `${Math.round((timingFlights / Math.max(1, flightsSeen)) * 100)}% of flights (${timingFlights}); ${timingChecked} checked against the completely smooth share`,
);
check(timingChecked > 0, "the time-of-day reasons were checked against the raw windows");
check(sameReasonPairs > 0 && aircraftLines > 0, "the same-reason and aircraft checks ran");
check(labelled / Math.max(1, flightsSeen) <= 0.2, `"Smoothest for you" marks few of the flights (${labelled} of ${flightsSeen})`);

if (failures > 0) {
  console.error(`\n${failures} day-compare check(s) failed.`);
  process.exit(1);
}
console.log("day-compare checks passed");
