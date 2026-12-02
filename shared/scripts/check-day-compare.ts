/*
 * Checks for shared/src/dayCompare.ts (docs/ITERATION_3.md): what sets each flight apart from the day's
 * other flights, the route summary and "Smoothest for you". Runs on the real measured table
 * (backend/src/lib/routeHistory/route-history.json) over a sweep of US routes and dates, and scans
 * the results page's copy for the calm-copy rule. The follow-up's rules (2026-12-02):
 *  - no share is printed from fewer than MIN_SAMPLE flights, anywhere (comparisons, summary, rating sheets);
 *  - every figure leads with "no more than light bumps"; "completely smooth" only comes second;
 *  - the same visible reasons always get the same score, place and mark;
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
  differenceKinds,
  MAX_SHOWN,
  NEUTRAL_TEXT,
  shownDifferences,
  smoothestForYou,
  smoothestWhy,
  smoothRank,
  type DayComparison,
} from "../src/dayCompare";
import { getAirport, POPULAR_AIRPORT_CODES } from "../src/airports";
import { RATING_CATEGORIES, aircraftClass, aircraftClassLabel, rateFlight, type Rating, type RatingCategory } from "../src/ratings";
import { MIN_SAMPLE, contrastWindow, routeHistoryDay, type RouteHistoryDay, type RouteHistoryTable, type WindowFigure } from "../src/routeHistory";
import { fareAt, searchFlights, type FlightOption } from "../src/search";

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

/** No share from fewer than MIN_SAMPLE flights; "completely smooth" never before "no more than light bumps". */
function checkFigures(tag: string, value: string): void {
  for (const m of value.matchAll(SHARE_OF)) {
    const n = Number(m[2].replace(/,/g, ""));
    check(n >= MIN_SAMPLE, `${tag}: a share from ${n} flights (under ${MIN_SAMPLE}): "${value}"`);
  }
  check(!/\b0% of\b/.test(value), `${tag}: a 0% share printed: "${value}"`);
  const strict = value.search(/completely smooth/i);
  const calm = value.search(/no more than light bumps/i);
  check(strict === -1 || (calm !== -1 && calm < strict), `${tag}: "completely smooth" before "no more than light bumps": "${value}"`);
  check(!/\bwere smooth\b|\bhad a smooth (?:cruise|climb|descent)\b/i.test(value), `${tag}: a share of "smooth" flights without saying which figure: "${value}"`);
}

function checkCopy(tag: string, value: string): void {
  const m = BANNED.exec(value);
  check(!m, `${tag}: banned word "${m?.[0]}": "${value}"`);
  const p = PREDICTION.exec(value);
  check(!p, `${tag}: forecast voice "${p?.[0]}": "${value}"`);
  check(!BROKEN.test(value), `${tag}: broken text: "${value}"`);
  check(!value.includes("!"), `${tag}: exclamation mark: "${value}"`);
  check(!/illustrative/i.test(value), `${tag}: the measured history is not illustrative: "${value}"`);
  check(!/\b100%/.test(value), `${tag}: a 100% share shown as a figure: "${value}"`);
  checkFigures(tag, value);
}

/** A rating's printed words (the sheet's), checked for the figure rules; its numbers as one text, so their order counts. */
function ratingStrings(r: Rating): string[] {
  return [r.meaning, r.basisText, ...r.factors.map((f) => f.detail), r.numbers.map((n) => `${n.label}: ${n.value}`).join(" | ")];
}

// ── contrastWindow: the thresholds, on no more than light bumps ───────────────

{
  const w = (flights: number, calmPct: number, window: WindowFigure["window"]): WindowFigure => ({ window, flights, smoothPct: 0, calmPct });
  const four = (a: WindowFigure, b: WindowFigure) => [w(0, 0, "overnight"), a, b, w(0, 0, "evening")];
  const close = contrastWindow(four(w(2000, 80, "morning"), w(2000, 75.1, "afternoon")), 1, [1, 2]);
  check(close?.verdict === 0 && close.same === "close", `4.9 points apart is close: ${JSON.stringify(close)}`);
  const few = contrastWindow(four(w(49, 90, "morning"), w(500, 80, "afternoon")), 1, [1, 2]);
  check(few?.verdict === 0 && few.same === "few", `49 flights are too few: ${JSON.stringify(few)}`);
  const chance = contrastWindow(four(w(60, 70, "morning"), w(60, 64, "afternoon")), 1, [1, 2]);
  check(chance?.verdict === 0 && chance.same === "chance", `6 points on 60 flights is chance: ${JSON.stringify(chance)}`);
  const clear = contrastWindow(four(w(400, 80, "morning"), w(400, 70, "afternoon")), 1, [1, 2]);
  const reverse = contrastWindow(four(w(400, 80, "morning"), w(400, 70, "afternoon")), 2, [1, 2]);
  check(clear?.verdict === 1 && clear.same === null && reverse?.verdict === -1, `10 points on 400 is a difference: ${JSON.stringify(clear)} ${JSON.stringify(reverse)}`);
  check(contrastWindow(four(w(400, 80, "morning"), w(400, 70, "afternoon")), 1, [1]) === null, "one window alone has nothing to compare with");
  const pooled = contrastWindow([w(500, 10, "overnight"), w(400, 80, "morning"), w(400, 79, "afternoon"), w(0, 0, "evening")], 1, [1, 2]);
  check(pooled?.verdict === 0 && pooled.rest === 79, `only today's windows are pooled: ${JSON.stringify(pooled)}`);
  // The cruise's windows carry no "no more than light bumps" share: never compared.
  check(contrastWindow([{ window: "overnight", flights: 400, smoothPct: 90 }, { window: "morning", flights: 400, smoothPct: 60 }, { window: "afternoon", flights: 0, smoothPct: 0 }, { window: "evening", flights: 0, smoothPct: 0 }], 0, [0, 1]) === null, "a window without its no-more-than-light-bumps share is never compared");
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
      checkCopy(`thin LGA ${c.key}`, line);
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

function checkDay(tag: string, cmp: DayComparison, options: readonly FlightOption[], ratings: ReadonlyMap<string, readonly Rating[]>, daysUntil: number): void {
  const keys = options.map((o) => o.key);
  const fares = new Map(options.map((o) => [o.key, fareAt(o, daysUntil)]));
  const s = cmp.summary;
  for (const [field, value] of [["title", s.title], ["basis", s.basis], ["today", s.today]] as const) if (value) checkCopy(`${tag} summary.${field}`, value);
  if (s.headline) {
    checkCopy(`${tag} summary.headline`, s.headline);
    check(/^Usually a /.test(s.headline), `${tag}: the headline speaks for the route ("Usually…"): "${s.headline}"`);
  }
  for (const n of s.numbers) checkCopy(`${tag} numbers ${n.label}`, `${n.label}: ${n.value}`);
  if (cmp.flights >= 2) check(cmp.allSame === /look about the same/.test(s.today), `${tag}: today line and allSame agree: ${cmp.allSame} "${s.today}"`);

  let anySmoothEdge = false;
  for (const o of options) {
    const c = cmp.byKey.get(o.key)!;
    if (c.edges.takeoff_landing !== 0) anySmoothEdge = true;
    check(c.edges.cruise === 0, `${tag} ${c.key}: the cruise is never compared by time of day`);
    for (const d of c.differences) {
      checkCopy(`${tag} ${c.key} ${d.kind}`, d.text);
      check(!/%/.test(d.text), `${tag}: a card line carries no percentage: "${d.text}"`);
      check(d.text.length <= 110, `${tag}: a card line stays short (${d.text.length}): "${d.text}"`);
    }
    for (const line of c.details) checkCopy(`${tag} ${c.key} detail`, line);
    for (const cat of RATING_CATEGORIES) {
      const has = c.differences.filter((d) => d.category === cat).length;
      check(has === (c.edges[cat] > 0 ? 1 : 0), `${tag} ${c.key}: ${cat} edge ${c.edges[cat]} vs lines ${c.differences.map((d) => d.kind)}`);
    }
    check(c.edges.aircraft >= 0 && c.edges.space >= 0, `${tag} ${c.key}: aircraft and space never count against a flight`);
    check(c.neutral === (c.edges.takeoff_landing < 0 ? "no_edge" : "typical"), `${tag} ${c.key}: neutral line`);
    check(Boolean(c.caveat) === (c.edges.takeoff_landing < 0) && (c.caveat === null || /are calmer at other times of day$/.test(c.caveat)), `${tag} ${c.key}: caveat "${c.caveat}"`);
    if (c.caveat) checkCopy(`${tag} ${c.key} caveat`, c.caveat);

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
      check(shownDifferences(cmp.byKey.get(k), order).some((d) => d.category === "takeoff_landing" || d.category === "aircraft"), `${tag}: a marked flight shows a takeoff & landing or aircraft reason`);
      check(!cmp.byKey.get(k)!.caveat, `${tag}: a marked flight has no caveat`);
      const why = smoothestWhy(k, keys, cmp, order, true);
      check(why !== null, `${tag}: a marked flight says why`);
      if (why) checkCopy(`${tag} why`, why);
    }
    // One calculation: the score is the visible reasons' points, and the same visible reasons get the same score, place
    // and mark.
    // What the card shows: its reasons, its caveat, or the neutral line.
    const visible = (k: string) => {
      const c = cmp.byKey.get(k)!;
      const shown = shownDifferences(c, order);
      return [...shown.map((d) => d.text), c.caveat ?? "", shown.length || c.caveat ? "" : NEUTRAL_TEXT.typical].join(" | ");
    };
    for (let i = 0; i < keys.length; i++) {
      const shown = shownDifferences(cmp.byKey.get(keys[i]), order);
      check(shown.length <= MAX_SHOWN && shown.length === cmp.byKey.get(keys[i])!.differences.length, `${tag}: every reason shows (${shown.length})`);
      check(differenceKinds(cmp.byKey.get(keys[i]), order) === shown.map((d) => d.kind).join(","), `${tag}: differenceKinds matches the card`);
      for (let j = i + 1; j < keys.length; j++) {
        if (visible(keys[i]) !== visible(keys[j])) continue;
        sameReasonPairs++;
        check(scores[i] === scores[j], `${tag}: ${keys[i]} and ${keys[j]} show the same reasons and score ${scores[i]} vs ${scores[j]}`);
        check(set.has(keys[i]) === set.has(keys[j]), `${tag}: ${keys[i]} and ${keys[j]} show the same reasons but only one is marked`);
        check(compareForYou(cmp.byKey.get(keys[i]), cmp.byKey.get(keys[j]), order) === 0, `${tag}: ${keys[i]} and ${keys[j]} show the same reasons but sort apart before the fare`);
      }
    }
    // The For you order: a marked flight is never below an unmarked one.
    const sorted = [...keys].sort((a, b) => compareForYou(cmp.byKey.get(a), cmp.byKey.get(b), order) || fares.get(a)! - fares.get(b)!);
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
    flightsSeen += keys.length;
    labelled += defaultSet.size;
  }
}

function runDay(origin: string, destination: string, date: string, today: string): void {
  const { options } = searchFlights({ origin, destination, date });
  if (options.length === 0) return;
  const history = routeHistoryDay(table, options.map((x) => [x.flight.origin.code, x.flight.destination.code] as const), date);
  const ratings = new Map(options.map((x) => [x.key, rateFlight({ option: x, today, history })]));
  const cmp = compareDay(options, ratings, history, date);
  days += 1;
  checkDay(`${origin}-${destination} ${date}`, cmp, options, ratings, 20);
}

for (const date of DATES) for (const o of US) for (const d of US) if (o !== d) runDay(o, d, date, addDays(date, -20));

// Within 2 days the comparisons still rest on the measured history (the forecast is illustrative): same lines, same voice.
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
  for (const c of cmp.byKey.values()) check(c.edges.takeoff_landing === 0 && c.details.length === 0, "no history, no time-of-day edges");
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

const share = multiDays ? marked / multiDays : 0;
console.log(
  `day-compare: ${days} route-days (${multiDays} with 2+ flights): "Smoothest for you" on ${Math.round(share * 100)}% of them ` +
    `(${labelled} of ${flightsSeen} flights), all about the same on ${Math.round((allSameDays / Math.max(1, multiDays)) * 100)}%; ` +
    `${sameReasonPairs} same-reason pairs, ${aircraftLines} aircraft lines checked`,
);
check(sameReasonPairs > 0 && aircraftLines > 0, "the same-reason and aircraft checks ran");
check(labelled / Math.max(1, flightsSeen) <= 0.2, `"Smoothest for you" marks few of the flights (${labelled} of ${flightsSeen})`);

if (failures > 0) {
  console.error(`\n${failures} day-compare check(s) failed.`);
  process.exit(1);
}
console.log("day-compare checks passed");
