/*
 * Checks for shared/src/dayCompare.ts (docs/ITERATION_3.md): what sets each flight apart from the day's
 * other flights, the route summary and "Smoothest for you". Runs on the real measured table
 * (backend/src/lib/routeHistory/route-history.json) over a sweep of US routes and dates, and scans
 * the results page's new copy for the calm-copy rule.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addDays } from "../src/dates";
import {
  compareDay,
  dayScore,
  differenceKinds,
  MAX_SHOWN,
  NEUTRAL_TEXT,
  shownDifferences,
  smoothestForYou,
  smoothRank,
  type DayComparison,
} from "../src/dayCompare";
import { getAirport, POPULAR_AIRPORT_CODES } from "../src/airports";
import { RATING_CATEGORIES, rateFlight, type RatingCategory } from "../src/ratings";
import { contrastWindow, routeHistoryDay, type RouteHistoryTable, type WindowFigure } from "../src/routeHistory";
import { searchFlights } from "../src/search";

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
const PREDICTION = /\bexpect\w*|\bthis flight\b|this week|\bscore\b|\bof 100\b(?! (?:flights|were|had)\b)/i;
const BROKEN = /undefined|NaN|\[object|\bnull\b/;

function checkCopy(tag: string, value: string): void {
  const m = BANNED.exec(value);
  check(!m, `${tag}: banned word "${m?.[0]}": "${value}"`);
  const p = PREDICTION.exec(value);
  check(!p, `${tag}: forecast voice "${p?.[0]}": "${value}"`);
  check(!BROKEN.test(value), `${tag}: broken text: "${value}"`);
  check(!value.includes("!"), `${tag}: exclamation mark: "${value}"`);
  check(!/illustrative/i.test(value), `${tag}: the measured history is not illustrative: "${value}"`);
  check(!/\b100%/.test(value), `${tag}: a 100% share shown as a figure: "${value}"`);
}

// ── contrastWindow: the thresholds ─────────────────────────────────────────

{
  const w = (flights: number, smoothPct: number, window: WindowFigure["window"]): WindowFigure => ({ window, flights, smoothPct });
  const four = (a: WindowFigure, b: WindowFigure) => [w(0, 0, "overnight"), a, b, w(0, 0, "evening")];
  // 4.9 points apart with plenty of flights: about the same.
  const close = contrastWindow(four(w(2000, 80, "morning"), w(2000, 75.1, "afternoon")), 1, [1, 2]);
  check(close?.verdict === 0 && close.same === "close", `4.9 points apart is close: ${JSON.stringify(close)}`);
  // 10 points apart but 49 flights: too few.
  const few = contrastWindow(four(w(49, 90, "morning"), w(500, 80, "afternoon")), 1, [1, 2]);
  check(few?.verdict === 0 && few.same === "few", `49 flights are too few: ${JSON.stringify(few)}`);
  // 6 points apart on 60 flights a side: could be chance.
  const chance = contrastWindow(four(w(60, 70, "morning"), w(60, 64, "afternoon")), 1, [1, 2]);
  check(chance?.verdict === 0 && chance.same === "chance", `6 points on 60 flights is chance: ${JSON.stringify(chance)}`);
  // 10 points apart on 400 a side: clearly smoother, and the other side clearly less so.
  const clear = contrastWindow(four(w(400, 80, "morning"), w(400, 70, "afternoon")), 1, [1, 2]);
  const reverse = contrastWindow(four(w(400, 80, "morning"), w(400, 70, "afternoon")), 2, [1, 2]);
  check(clear?.verdict === 1 && clear.same === null && reverse?.verdict === -1, `10 points on 400 is a difference: ${JSON.stringify(clear)} ${JSON.stringify(reverse)}`);
  // Only one window used today: nothing to compare.
  check(contrastWindow(four(w(400, 80, "morning"), w(400, 70, "afternoon")), 1, [1]) === null, "one window alone has nothing to compare with");
  // Unused windows don't join the pool.
  const pooled = contrastWindow([w(500, 10, "overnight"), w(400, 80, "morning"), w(400, 79, "afternoon"), w(0, 0, "evening")], 1, [1, 2]);
  check(pooled?.verdict === 0 && pooled.rest === 79, `only today's windows are pooled: ${JSON.stringify(pooled)}`);
}

// ── A sweep of real route-days ─────────────────────────────────────────────

const ORDERS: RatingCategory[][] = [
  [...RATING_CATEGORIES],
  ["takeoff_landing", "cruise", "aircraft", "space"],
  ["aircraft", "space", "cruise", "takeoff_landing"],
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

function checkDay(tag: string, cmp: DayComparison, keys: string[], fares: Map<string, number>): void {
  const s = cmp.summary;
  for (const [field, value] of [["title", s.title], ["basis", s.basis], ["today", s.today]] as const) if (value) checkCopy(`${tag} summary.${field}`, value);
  if (s.headline) {
    checkCopy(`${tag} summary.headline`, s.headline);
    check(/^Usually a /.test(s.headline), `${tag}: the headline speaks for the route ("Usually…"): "${s.headline}"`);
  }
  for (const n of s.numbers) checkCopy(`${tag} numbers ${n.label}`, `${n.label} ${n.value}`);
  if (cmp.flights >= 2) {
    check(cmp.allSame === /look about the same/.test(s.today), `${tag}: today line and allSame agree: ${cmp.allSame} "${s.today}"`);
  }
  let anySmoothEdge = false;
  for (const c of cmp.byKey.values()) {
    if (c.edges.cruise !== 0 || c.edges.takeoff_landing !== 0) anySmoothEdge = true;
    for (const d of c.differences) {
      checkCopy(`${tag} ${c.key} ${d.kind}`, d.text);
      check(!/%/.test(d.text), `${tag}: a card line carries no percentage: "${d.text}"`);
      check(d.text.length <= 100, `${tag}: a card line stays short (${d.text.length}): "${d.text}"`);
    }
    for (const line of c.details) checkCopy(`${tag} ${c.key} detail`, line);
    // An advantage line exists exactly when its category's edge is positive.
    for (const cat of RATING_CATEGORIES) {
      const has = c.differences.some((d) => d.category === cat);
      check(has === (c.edges[cat] > 0), `${tag} ${c.key}: ${cat} edge ${c.edges[cat]} vs lines ${c.differences.map((d) => d.kind)}`);
    }
    check(c.edges.aircraft >= 0 && c.edges.space >= 0, `${tag} ${c.key}: aircraft and space never count against a flight`);
    check(c.neutral === (c.edges.cruise < 0 || c.edges.takeoff_landing < 0 ? "no_edge" : "typical"), `${tag} ${c.key}: neutral line`);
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
      const e = cmp.byKey.get(k)!.edges;
      check(e.cruise > 0 || e.takeoff_landing > 0 || e.aircraft > 0, `${tag}: a marked flight has a smoothness or size edge`);
    }
    if (set.size > 0 && set.size < keys.length) check(scores.some((x) => x < best), `${tag}: the marked flights beat at least one other`);
    for (const k of keys) {
      const shown = shownDifferences(cmp.byKey.get(k), order);
      check(shown.length <= MAX_SHOWN, `${tag}: at most ${MAX_SHOWN} lines a card`);
      check(differenceKinds(cmp.byKey.get(k), order) === shown.map((d) => d.kind).join(","), `${tag}: differenceKinds matches the card`);
    }
    // The For you order: score, then the cheaper fare. A marked flight is never below an unmarked one.
    const sorted = [...keys].sort((a, b) => dayScore(cmp.byKey.get(b), order) - dayScore(cmp.byKey.get(a), order) || fares.get(a)! - fares.get(b)!);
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

for (const date of DATES) {
  const today = addDays(date, -20);
  for (const o of US) {
    for (const d of US) {
      if (o === d) continue;
      const { options } = searchFlights({ origin: o, destination: d, date });
      if (options.length === 0) continue;
      const history = routeHistoryDay(table, options.map((x) => [x.flight.origin.code, x.flight.destination.code] as const), date);
      const ratings = new Map(options.map((x) => [x.key, rateFlight({ option: x, today, history })]));
      const cmp = compareDay(options, ratings, history, date);
      days += 1;
      checkDay(`${o}-${d} ${date}`, cmp, options.map((x) => x.key), new Map(options.map((x) => [x.key, x.fare])));
    }
  }
}

// Within 2 days the comparisons still rest on the measured history (the forecast is illustrative): same lines, same voice.
{
  const date = "2026-12-11";
  const { options } = searchFlights({ origin: "JFK", destination: "LAX", date });
  const history = routeHistoryDay(table, options.map((x) => [x.flight.origin.code, x.flight.destination.code] as const), date);
  const weeks = compareDay(options, new Map(options.map((x) => [x.key, rateFlight({ option: x, today: "2026-11-20", history })])), history, date);
  const near = compareDay(options, new Map(options.map((x) => [x.key, rateFlight({ option: x, today: "2026-12-10", history })])), history, date);
  check(
    JSON.stringify([...weeks.byKey.values()]) === JSON.stringify([...near.byKey.values()]) && weeks.summary.today === near.summary.today,
    "the comparisons are the same weeks out and within 2 days",
  );
  checkDay("JFK-LAX within 2 days", near, options.map((x) => x.key), new Map(options.map((x) => [x.key, x.fare])));
}

// No history at all (the browser's illustrative day): nothing measured is claimed, nothing differs on smoothness.
{
  const date = "2027-01-15";
  const { options } = searchFlights({ origin: "JFK", destination: "LAX", date });
  const cmp = compareDay(options, new Map(options.map((x) => [x.key, rateFlight({ option: x, today: "2026-12-01", history: null })])), null, date);
  check(cmp.allSame && cmp.summary.source === null && /No turbulence history/.test(cmp.summary.basis), `no history: ${cmp.summary.basis}`);
  for (const c of cmp.byKey.values()) check(c.edges.cruise === 0 && c.edges.takeoff_landing === 0 && c.details.length === 0, "no history, no time-of-day edges");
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

// The results page's own words (string literals in the new and reworked components).
for (const file of ["frontend/components/d/search/DResultCard.tsx", "frontend/components/d/search/DRouteSummary.tsx", "frontend/components/d/search/DResults.tsx"]) {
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
    `(${labelled} of ${flightsSeen} flights), all about the same on ${Math.round((allSameDays / Math.max(1, multiDays)) * 100)}%`,
);
check(share >= 0.5, `"Smoothest for you" shows on most route-days (${Math.round(share * 100)}%)`);
check(labelled / Math.max(1, flightsSeen) <= 0.2, `…and on few of the flights (${labelled} of ${flightsSeen})`);

if (failures > 0) {
  console.error(`\n${failures} day-compare check(s) failed.`);
  process.exit(1);
}
console.log("day-compare checks passed");
