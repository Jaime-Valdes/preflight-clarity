/*
 * Backend tests. Run from the repo root with `npx tsx backend/scripts/test.ts`
 * or `npm run test -w backend`. Exits non-zero on failure.
 *
 * No test runner, just node:assert and a tiny harness, so it works anywhere
 * tsx does. Covers: parseSessionRecord and parseSignup (accept, reject,
 * sanitize), the local file store (upsert, stale writes, ordering, concurrency,
 * sign-ups), the Supabase row mappings (pure), and the HTTP routes through
 * Hono's app.request() against temporary data files. Version D's schedules
 * (docs/REAL_DATA.md, step 1): the query validation, the providers (the
 * generator, the AeroDataBox fixture mapping, the adapter over a fetch double),
 * the route-day cache and GET /flights/day. The airline on-time step (docs/REAL_DATA.md, "Status:
 * airline on-time from BTS"): the precompute's CSV and ZIP reading and its count on a tiny fixture,
 * the bundled table, the lookup a route-day carries, and GET /flights/day's `onTime`. The route history
 * (docs/REAL_DATA.md, "Status: route history from MADIS"): the NetCDF reader and the hourly extract on a
 * tiny file, the flight analysis on made-up tracks, the month checks and the table build, the month
 * planner, the bundled table, the lookup, and GET /flights/day's `routeHistory`. The fares (docs/REAL_DATA.md,
 * "Status: fares"): the ticket-survey count and its percentiles, the band lookup, the Aviasales answer's reading,
 * its cache over a fetch double, the bundled table, and GET /flights/day's `fares`. Never a live Travelpayouts call.
 */
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { CSV_COLUMNS, csvCell, recordToRow as csvRow, recordsToCsv } from "@preflight/shared/csv";
import { addDays, toISODate } from "@preflight/shared/dates";
import {
  MAX_COMPARE_PAIRS,
  MAX_EVENTS,
  MAX_EXPLORED_FLIGHTS,
  MAX_TEXT_CHARS,
  parseSessionRecord,
} from "@preflight/shared/record";
import { generatedSchedule, optionsFromSchedule, type RouteDaySchedule, type ScheduleRow } from "@preflight/shared/schedule";
import { airlineOnTime, isRouteOnTime, onTimePeriod, routeOnTime, type OnTimeTable } from "@preflight/shared/onTime";
import { A, AIRPORT_CELLS, C, CELLS, WEATHER_CELLS, WX, airportFigures, isRouteHistoryDay, routeHistoryDay, type RouteHistoryTable } from "@preflight/shared/routeHistory";
import { SECTION_IDS } from "@preflight/shared/sections";
import {
  emailKey,
  MAX_CONTEXT_CHARS,
  parseSignup,
  SIGNUP_CSV_COLUMNS,
  signupKey,
  signupStats,
  signupsToCsv,
  sortSignupsNewestFirst,
} from "@preflight/shared/signup";
import {
  BOOK_LIKELIHOOD_LABELS,
  BOOK_LIKELIHOODS,
  bookLikelihoodDistribution,
  explorationStats,
  REPLACE_LABELS,
  signupRateBySection,
} from "@preflight/shared/stats";
import type {
  DashboardEvent,
  ExplorationMetrics,
  ExploredFlight,
  FlightSummary,
  SectionId,
  SectionStats,
  SessionRecord,
  Signup,
} from "@preflight/shared/types";
import {
  ARM_PRICE_USD,
  D_FEEDBACK_CSV_COLUMNS,
  dFeedbackToCsv,
  MAX_ANSWER_CHARS,
  parseDFeedback,
  sortDFeedbackNewestFirst,
} from "@preflight/shared/dFeedback";
import type { DFeedback } from "@preflight/shared/types";
import {
  aeroDataBoxConfig,
  createAeroDataBoxProvider,
  fidsHeaders,
  fidsUrls,
  parseAdbTime,
  retryAfterMs,
  scheduleFromFids,
  splitFlightNumber,
  type AdbFids,
  type AdbFlight,
  type AdbMovement,
} from "../src/lib/flights/aerodatabox";
import { MEMORY_CAPACITY, recordOf, RouteDayCache } from "../src/lib/flights/cache";
import { createFixtureProvider, defaultFixtureDir, fixtureFile } from "../src/lib/flights/fixture";
import { createGeneratorProvider } from "../src/lib/flights/generator";
import { currentProvider, providerName, routeDayCache, validateDayQuery } from "../src/lib/flights/index";
import { ProviderError, ROUTE_DAY_MAX_AGE_MS, ROUTE_DAY_TTL_MS, type RouteDayStore, type ScheduleProvider } from "../src/lib/flights/types";
import { ON_TIME_TABLE, onTimeForSchedule } from "../src/lib/onTime/index";
import { ROUTE_HISTORY_TABLE, routeHistoryForSchedule } from "../src/lib/routeHistory/index";
import { AviasalesFares, aviasalesSearchLink, lowestByDay } from "../src/lib/fares/aviasales";
import { FARE_TABLE, faresForSchedule } from "../src/lib/fares/index";
import { clearWeatherCache, isoDurationMs, parseNws, parseOpenMeteo, weatherForAirports } from "../src/lib/weather/index";
import { MAX_AIRPORTS, validateWeatherQuery } from "../src/routes/weather";
import { compassFrom, compassWords, weatherAt, weatherSourceLine, windText, wmoCondition, type WeatherDayResponse } from "@preflight/shared/weather";
import { FareCounter, cellOf } from "./fares/db1c";
import {
  FARE_ROW_LENGTH,
  MIN_TICKETS,
  fareBandFor,
  fareBandSource,
  fareCellIndex,
  fareWindowFor,
  isRouteFares,
  routeFares,
  type FareCell,
  type FareTable,
} from "@preflight/shared/fares";
import { createFileStore, D_FEEDBACK_FILE, ROUTE_DAYS_FILE, SIGNUPS_FILE } from "../src/lib/store/file";
import { aggregateCsv, isOnTime, OnTimeAggregator, parseCsvLine } from "./bts/aggregate";
import { listZip, openZipCsv } from "./bts/zip";
import { analyzeEnds, analyzeMonth, ReadingsBuilder } from "./route-history/analyze";
import { buildTable, checkMonth, tableText } from "./route-history/build";
import { extractHour, routeAirports } from "./route-history/madis-month";
import { planMonths } from "./route-history/months";
import { openNetcdf, readNumbers, readStrings } from "./route-history/netcdf";
import { weatherCounts, weatherUrl } from "./route-history/weather";
import { createMemoryRouteDayStore } from "../src/lib/store/memory";
import { createSupabaseStore, without, withoutNewerSignupColumns as stripSignupColumns } from "../src/lib/store/supabase";
import {
  dFeedbackToRow,
  isMissingColumn,
  NEWER_SIGNUP_COLUMNS,
  recordToRow,
  routeDayToRow,
  rowToDFeedback,
  rowToRecord,
  rowToRouteDay,
  rowToSignup,
  signupToRow,
  withoutNewerColumns,
  withoutNewerSignupColumns,
} from "../src/lib/store/supabase";

// ── Harness ─────────────────────────────────────────────────────────────────

interface Test {
  group: string;
  name: string;
  fn: () => Promise<void> | void;
}

const tests: Test[] = [];
let currentGroup = "";

function group(name: string, define: () => void): void {
  currentGroup = name;
  define();
}

function test(name: string, fn: Test["fn"]): void {
  tests.push({ group: currentGroup, name, fn });
}

async function run(): Promise<number> {
  let failed = 0;
  let lastGroup = "";
  for (const t of tests) {
    if (t.group !== lastGroup) {
      console.log(`\n# ${t.group}`);
      lastGroup = t.group;
    }
    try {
      await t.fn();
      console.log(`ok - ${t.name}`);
    } catch (err) {
      failed += 1;
      console.log(`not ok - ${t.name}`);
      console.error(err instanceof Error ? (err.stack ?? err.message) : err);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  return failed;
}

// ── Fixture: a full, realistic, already-normalized record ───────────────────

const SESSION_ID = "6f1d2c3a-5b4e-4f6a-9c8d-0e1f2a3b4c5d";
const SECTIONS: SectionId[] = [
  "turbulence",
  "pilot",
  "aircraft",
  "airline",
  "weather",
  "seat",
  "sounds",
  "compare",
  "alerts",
];

function summary(id: string, score: number, bodyType: "narrow" | "wide" = "narrow"): FlightSummary {
  return {
    flightId: id,
    flightNumber: "DL 1423",
    airline: "Delta Air Lines",
    route: "JFK → LAX",
    aircraft: bodyType === "wide" ? "Airbus A330-900neo" : "Airbus A321neo",
    bodyType,
    airborneMin: 332,
    smoothnessScore: score,
    maxIntensity: "light",
    daysUntil: 44,
    forecastMode: "history",
  };
}

/** Variant A exploration: own flight + a what-if day + an opened wide-body alternative. */
function explorationFixture(): ExplorationMetrics {
  const flights: ExploredFlight[] = [
    { id: "f3a9c1e2", input: { origin: "JFK", destination: "LAX", date: "2026-11-26" }, prefs: {}, summary: summary("f3a9c1e2", 82), addedVia: "setup", addedAtMs: 0 },
    { id: "b71e04aa", input: { origin: "JFK", destination: "LAX", date: "2026-11-27" }, prefs: {}, summary: summary("b71e04aa", 88), addedVia: "whatif_day", addedAtMs: 61000 },
    {
      id: "c0ffee12",
      input: { origin: "JFK", destination: "LAX", date: "2026-11-26" },
      prefs: { departWindow: "morning", bodyType: "wide", airline: "DL" },
      summary: summary("c0ffee12", 91, "wide"),
      addedVia: "alternative",
      addedAtMs: 120500,
    },
  ];
  return {
    flights,
    switches: 4,
    flightMs: { f3a9c1e2: 150000, b71e04aa: 30000, c0ffee12: 45000 },
    compares: 2,
    compareMs: 26000,
    comparePairs: ["f3a9c1e2|b71e04aa", "f3a9c1e2|c0ffee12"],
    whatIfMs: 9000,
    alternativesOpened: 1,
    whatIfs: 1,
    endedOnFlightId: "c0ffee12",
    preferredFlightId: "c0ffee12",
  };
}

function fixture(): SessionRecord {
  const events: DashboardEvent[] = [
    { t: 0, type: "section_open", section: "turbulence" },
    { t: 41000, type: "section_close", section: "turbulence" },
    { t: 42000, type: "section_open", section: "pilot" },
    { t: 95000, type: "section_open", section: "seat" },
    { t: 101000, type: "seat_selected", section: "seat", detail: "15A" },
    { t: 140000, type: "page_hidden" },
    { t: 152000, type: "page_visible" },
    { t: 200000, type: "section_open", section: "alerts" },
    { t: 204000, type: "alert_toggle", section: "alerts", detail: "on" },
    { t: 278000, type: "dashboard_done" },
  ];
  const sections: Partial<Record<SectionId, SectionStats>> = {};
  SECTIONS.forEach((id, i) => {
    sections[id] = { opens: i % 3 === 2 ? 0 : 1, openMs: i % 3 === 2 ? 0 : 12000 + i * 1000, firstOpenAtMs: i % 3 === 2 ? null : i * 9000 };
  });
  return {
    schemaVersion: 1,
    sessionId: SESSION_ID,
    seq: 7,
    createdAt: "2026-10-13T14:02:11.000Z",
    updatedAt: "2026-10-13T14:09:48.000Z",
    completedAt: "2026-10-13T14:09:30.000Z",
    step: "debrief",
    variant: "A",
    variantSource: "random",
    isTest: false,
    participant: "sarah",
    device: {
      type: "mobile",
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      viewportW: 390,
      viewportH: 844,
      touch: true,
    },
    pre: {
      anxiety: 7,
      control: 3,
      predictability: 4,
      routeOrigin: "JFK",
      routeDestination: "LAX",
      timeframe: "1to4w",
      flightsPerYear: "2to3",
      worriesMost: "turbulence",
      worriesOtherText: "",
      anxietyStarts: "days_before",
    },
    flightInput: { origin: "JFK", destination: "LAX", date: "2026-11-26" },
    flight: {
      flightId: "f3a9c1e2",
      flightNumber: "DL 1423",
      airline: "Delta Air Lines",
      route: "JFK → LAX",
      aircraft: "Airbus A321neo",
      bodyType: "narrow",
      airborneMin: 332,
      smoothnessScore: 82,
      maxIntensity: "light",
      daysUntil: 44,
      forecastMode: "history",
    },
    dashboard: {
      startedAt: "2026-10-13T14:04:02.000Z",
      endedAt: "2026-10-13T14:08:40.000Z",
      totalMs: 278000,
      activeMs: 251000,
      sectionOrder: [...SECTIONS],
      sections,
      alert: { tapped: true, taps: 1, finalOn: true },
      events,
      maxScrollPct: 100,
      resumed: false,
      exploration: explorationFixture(),
    },
    post: {
      anxiety: 5,
      control: 6,
      predictability: 7,
      feltBetter: ["summary", "turbulence", "seat"],
      feltWorse: ["none"],
      feltWorseText: "",
      checkFrequency: "weekly",
      wouldReplace: ["turbulence_apps", "choosing_flights"],
      wouldReplaceText: "Maybe the forecast app I use now.",
      stillScaredOf: "Long stretches of bumps over the ocean, and the feeling of not knowing when they end.",
      travelImpact: ["paid_more", "skipped_trip"],
      travelImpactOtherText: "",
      wouldSwitch: "not_sure",
      bookLikelihood: "more_likely",
    },
    email: "participant@example.com",
    firstName: "Sam",
    waitlist: true,
    interview: true,
  };
}

// ── Fixture: a debrief sign-up for that session ─────────────────────────────

const SIGNUP_ID = "0b3c1d2e-4f5a-4b6c-8d7e-9f0a1b2c3d4e";

function signupFixture(): Signup {
  return {
    schemaVersion: 1,
    id: SIGNUP_ID,
    createdAt: "2026-10-21T15:30:00.000Z",
    source: "study",
    placement: "debrief",
    email: "Sam@Example.com",
    firstName: "Sam",
    waitlist: true,
    interview: true,
    sessionId: SESSION_ID,
    variant: "A",
    isTest: false,
    participant: "sarah",
    context: "JFK → LAX · Nov 26",
    page: "/",
  };
}

/** A fixture as loose JSON so tests can poke invalid values into it. */
type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
function loose(mutate: (r: Loose) => void): unknown {
  const r = JSON.parse(JSON.stringify(fixture())) as Loose;
  mutate(r);
  return r;
}

function expectError(input: unknown, code: string): void {
  const result = parseSessionRecord(input);
  assert.equal(result.ok, false, `expected rejection with ${code}`);
  if (!result.ok) assert.equal(result.error, code);
}

function expectOk(input: unknown): SessionRecord {
  const result = parseSessionRecord(input);
  assert.equal(result.ok, true, `expected acceptance, got ${result.ok ? "" : result.error}`);
  if (!result.ok) throw new Error("unreachable");
  return result.record;
}

// ── parseSessionRecord ──────────────────────────────────────────────────────

group("parseSessionRecord", () => {
  test("accepts a full realistic record unchanged", () => {
    const input = fixture();
    const record = expectOk(input);
    assert.deepEqual(record, fixture());
    assert.notEqual(record, input, "returns a fresh object");
    assert.notEqual(record.dashboard, input.dashboard, "nested objects are rebuilt too");
  });

  test("survives a JSON round trip unchanged", () => {
    const record = expectOk(JSON.parse(JSON.stringify(fixture())));
    assert.deepEqual(record, fixture());
  });

  test("rejects non-objects", () => {
    expectError(null, "not_an_object");
    expectError("hello", "not_an_object");
    expectError([], "not_an_object");
    expectError(42, "not_an_object");
  });

  test("session id must be a UUID and is lower-cased", () => {
    expectError(loose((r) => delete r.sessionId), "missing_session_id");
    expectError(loose((r) => (r.sessionId = "")), "missing_session_id");
    expectError(loose((r) => (r.sessionId = "abc")), "invalid_session_id");
    expectError(loose((r) => (r.sessionId = 123)), "invalid_session_id");
    expectError(loose((r) => (r.sessionId = "6f1d2c3a-5b4e-4f6a-9c8d-0e1f2a3b4c5d; drop table")), "invalid_session_id");
    const upper = expectOk(loose((r) => (r.sessionId = SESSION_ID.toUpperCase())));
    assert.equal(upper.sessionId, SESSION_ID);
  });

  test("schema version and seq are strict", () => {
    expectError(loose((r) => (r.schemaVersion = 2)), "unsupported_schema_version");
    expectError(loose((r) => (r.schemaVersion = "1")), "unsupported_schema_version");
    expectError(loose((r) => (r.seq = -1)), "invalid_seq");
    expectError(loose((r) => (r.seq = 1.5)), "invalid_seq");
    expectError(loose((r) => (r.seq = "3")), "invalid_seq");
    expectError(loose((r) => delete r.seq), "invalid_seq");
    assert.equal(expectOk(loose((r) => (r.seq = 0))).seq, 0);
  });

  test("wrong study-design enums are rejected", () => {
    expectError(loose((r) => (r.variant = "C")), "invalid_variant");
    expectError(loose((r) => (r.variant = "a")), "invalid_variant");
    expectError(loose((r) => (r.variantSource = "guess")), "invalid_variant");
    expectError(loose((r) => (r.step = "finished")), "invalid_step");
    expectError(loose((r) => delete r.step), "invalid_step");
    expectError(loose((r) => (r.device.type = "watch")), "invalid_device");
    expectError(loose((r) => (r.device = "iPhone")), "invalid_device");
  });

  test("timestamps must be ISO 8601 and are normalized to UTC", () => {
    expectError(loose((r) => (r.createdAt = "yesterday")), "invalid_timestamp");
    expectError(loose((r) => (r.createdAt = 1760364131000)), "invalid_timestamp");
    expectError(loose((r) => (r.updatedAt = "2026-10-13")), "invalid_timestamp");
    expectError(loose((r) => (r.completedAt = "soon")), "invalid_timestamp");
    expectError(loose((r) => (r.createdAt = "1999-12-31T23:59:59Z")), "invalid_timestamp");
    const offset = expectOk(loose((r) => (r.createdAt = "2026-10-13T16:02:11+02:00")));
    assert.equal(offset.createdAt, "2026-10-13T14:02:11.000Z");
    const noMillis = expectOk(loose((r) => (r.completedAt = "2026-10-13T14:09:30Z")));
    assert.equal(noMillis.completedAt, "2026-10-13T14:09:30.000Z");
    assert.equal(expectOk(loose((r) => (r.completedAt = null))).completedAt, null);
    assert.equal(expectOk(loose((r) => delete r.completedAt)).completedAt, null);
  });

  test("ratings are integers 0–10 or null", () => {
    expectError(loose((r) => (r.pre.anxiety = 11)), "invalid_rating");
    expectError(loose((r) => (r.pre.control = -1)), "invalid_rating");
    expectError(loose((r) => (r.post.predictability = 7.5)), "invalid_rating");
    expectError(loose((r) => (r.post.anxiety = "7")), "invalid_rating");
    const unanswered = expectOk(loose((r) => { r.pre.anxiety = null; delete r.post.control; }));
    assert.equal(unanswered.pre.anxiety, null);
    assert.equal(unanswered.post.control, null);
    assert.equal(expectOk(loose((r) => (r.pre.predictability = 0))).pre.predictability, 0);
    assert.equal(expectOk(loose((r) => (r.post.anxiety = 10))).post.anxiety, 10);
  });

  test("free text is trimmed, cleaned and capped", () => {
    const long = "x".repeat(MAX_TEXT_CHARS + 500);
    const record = expectOk(
      loose((r) => {
        r.post.stillScaredOf = long;
        r.post.feltWorseText = "  spaced out  \n";
        r.post.wouldReplaceText = "nul\u0000byte\u0007 and tab\tkept";
        r.pre.routeOrigin = " jfk ";
        r.device.userAgent = "ua".repeat(1000);
      }),
    );
    assert.equal(record.post.stillScaredOf.length, MAX_TEXT_CHARS);
    assert.equal(record.post.feltWorseText, "spaced out");
    assert.equal(record.post.wouldReplaceText, "nulbyte and tab\tkept");
    assert.equal(record.pre.routeOrigin, "jfk");
    assert.equal(record.device.userAgent.length, 512);
    assert.equal(expectOk(loose((r) => (r.post.stillScaredOf = 42))).post.stillScaredOf, "");
    assert.equal(expectOk(loose((r) => (r.post.stillScaredOf = ["a"]))).post.stillScaredOf, "");
  });

  test("email is kept only when it looks like one", () => {
    assert.equal(expectOk(loose((r) => (r.email = "not an email"))).email, "");
    assert.equal(expectOk(loose((r) => (r.email = "  Person@Example.org "))).email, "Person@Example.org");
    assert.equal(expectOk(loose((r) => (r.email = `${"a".repeat(250)}@example.com`))).email, "");
    assert.equal(expectOk(loose((r) => (r.email = null))).email, "");
    assert.equal(expectOk(loose((r) => delete r.email)).email, "");
    assert.equal(expectOk(loose((r) => (r.email = "a@b.c"))).email, "");
  });

  test("About-your-flying answers and travel impact are validated; 'no' is exclusive", () => {
    assert.equal(expectOk(loose((r) => (r.pre.worriesMost = "turbulence"))).pre.worriesMost, "turbulence");
    assert.equal(expectOk(loose((r) => (r.pre.worriesMost = "spiders"))).pre.worriesMost, null);
    assert.equal(expectOk(loose((r) => delete r.pre.anxietyStarts)).pre.anxietyStarts, null);
    assert.deepEqual(expectOk(loose((r) => (r.post.travelImpact = ["skipped_trip", "no", "paid_more"]))).post.travelImpact, ["no"]);
    assert.deepEqual(expectOk(loose((r) => (r.post.travelImpact = ["paid_more", "bogus", "paid_more"]))).post.travelImpact, ["paid_more"]);
    assert.deepEqual(expectOk(loose((r) => delete r.post.travelImpact)).post.travelImpact, []);
  });

  test("first name is optional, one line, trimmed and capped", () => {
    assert.equal(expectOk(loose((r) => (r.firstName = "  Sam "))).firstName, "Sam");
    assert.equal(expectOk(loose((r) => (r.firstName = "Sam\n\tLee  Jr"))).firstName, "Sam Lee Jr");
    assert.equal(expectOk(loose((r) => (r.firstName = "x".repeat(80)))).firstName?.length, 60);
    assert.equal(expectOk(loose((r) => (r.firstName = 7))).firstName, "");
    assert.equal(expectOk(loose((r) => delete r.firstName)).firstName, "");
  });

  test("waitlist and interview are booleans; absent or invalid → false", () => {
    const record = expectOk(
      loose((r) => {
        delete r.waitlist;
        r.interview = "yes";
      }),
    );
    assert.equal(record.waitlist, false);
    assert.equal(record.interview, false);
    const signed = expectOk(
      loose((r) => {
        r.waitlist = true;
        r.interview = 1;
      }),
    );
    assert.equal(signed.waitlist, true);
    assert.equal(signed.interview, false);
  });

  test("unknown keys are dropped at every level", () => {
    const record = expectOk(
      loose((r) => {
        r.extra = "top";
        r.__proto__ = { polluted: true };
        r.pre.extra = 1;
        r.post.extra = 1;
        r.device.extra = 1;
        r.flight.extra = 1;
        r.flightInput.extra = 1;
        r.dashboard.extra = 1;
        r.dashboard.alert.extra = 1;
        r.dashboard.sections.turbulence.extra = 1;
        r.dashboard.sections.bogus = { opens: 1, openMs: 1, firstOpenAtMs: 1 };
        r.dashboard.events[0].extra = 1;
      }),
    );
    assert.deepEqual(record, fixture());
    assert.equal(Object.hasOwn(record, "extra"), false);
    assert.equal("polluted" in record, false);
    assert.equal(({} as Loose).polluted, undefined, "no prototype pollution");
  });

  test("optional survey enums fall back to null", () => {
    const record = expectOk(
      loose((r) => {
        r.pre.timeframe = "soon";
        r.pre.flightsPerYear = 99;
        r.post.checkFrequency = "sometimes";
      }),
    );
    assert.equal(record.pre.timeframe, null);
    assert.equal(record.pre.flightsPerYear, null);
    assert.equal(record.post.checkFrequency, null);
  });

  test("multi-select arrays are filtered to known values and de-duplicated", () => {
    const record = expectOk(
      loose((r) => {
        r.post.feltBetter = ["summary", "bogus", "summary", 7, null, "none", "pilot"];
        r.post.feltWorse = "turbulence";
        r.post.wouldReplace = ["medication", "x", "medication", "nothing"];
      }),
    );
    assert.deepEqual(record.post.feltBetter, ["summary", "none", "pilot"]);
    assert.deepEqual(record.post.feltWorse, []);
    assert.deepEqual(record.post.wouldReplace, ["medication", "nothing"]);
  });

  test("flight input and flight summary are strict", () => {
    expectError(loose((r) => (r.flightInput.date = "2026-13-40")), "invalid_flight_input");
    expectError(loose((r) => (r.flightInput.origin = "")), "invalid_flight_input");
    expectError(loose((r) => (r.flightInput = "JFK-LAX")), "invalid_flight_input");
    expectError(loose((r) => (r.flight.bodyType = "huge")), "invalid_flight");
    expectError(loose((r) => (r.flight.maxIntensity = "severe")), "invalid_flight");
    expectError(loose((r) => (r.flight.forecastMode = "guess")), "invalid_flight");
    expectError(loose((r) => (r.flight.airborneMin = "332")), "invalid_flight");
    assert.equal(expectOk(loose((r) => (r.flightInput = null))).flightInput, null);
    assert.equal(expectOk(loose((r) => (r.flight = null))).flight, null);
    const clamped = expectOk(loose((r) => (r.flight.smoothnessScore = 140)));
    assert.equal(clamped.flight?.smoothnessScore, 100);
  });

  test("dashboard metrics must be finite and non-negative; events are capped", () => {
    expectError(loose((r) => (r.dashboard.totalMs = "long")), "invalid_dashboard");
    expectError(loose((r) => (r.dashboard.startedAt = "earlier")), "invalid_dashboard");
    expectError(loose((r) => (r.dashboard.sections.turbulence.opens = "1")), "invalid_dashboard");
    expectError(loose((r) => (r.dashboard.sections = [])), "invalid_dashboard");
    expectError(loose((r) => (r.dashboard = "lots")), "invalid_dashboard");
    const nan = fixture();
    nan.dashboard!.activeMs = Number.NaN;
    expectError(nan, "invalid_dashboard");
    const inf = fixture();
    inf.dashboard!.sections.pilot!.openMs = Number.POSITIVE_INFINITY;
    expectError(inf, "invalid_dashboard");

    const record = expectOk(
      loose((r) => {
        r.dashboard.totalMs = -5;
        r.dashboard.maxScrollPct = 140;
        r.dashboard.sectionOrder = ["turbulence", "bogus", "turbulence", "seat"];
        r.dashboard.events = Array.from({ length: MAX_EVENTS + 100 }, (_, i) => ({
          t: i * 10,
          type: "tick",
          section: i % 2 ? "seat" : "bogus",
          detail: "d".repeat(500),
          extra: true,
        }));
        r.dashboard.events.unshift("junk", { t: "0", type: "bad" }, { t: 1, type: "" });
      }),
    );
    assert.equal(record.dashboard?.totalMs, 0);
    assert.equal(record.dashboard?.maxScrollPct, 100);
    assert.deepEqual(record.dashboard?.sectionOrder, ["turbulence", "seat"]);
    assert.equal(record.dashboard?.events.length, MAX_EVENTS);
    assert.deepEqual(record.dashboard?.events[0], { t: 0, type: "tick", detail: "d".repeat(120) });
    assert.deepEqual(Object.keys(record.dashboard?.events[1] ?? {}), ["t", "type", "section", "detail"]);
    assert.equal(expectOk(loose((r) => (r.dashboard = null))).dashboard, null);
    assert.deepEqual(expectOk(loose((r) => delete r.dashboard.events)).dashboard?.events, []);
  });

  test("booleans only count when they are literally true", () => {
    const record = expectOk(
      loose((r) => {
        r.isTest = "yes";
        r.device.touch = 1;
        r.dashboard.alert.tapped = "true";
        r.dashboard.resumed = null;
      }),
    );
    assert.equal(record.isTest, false);
    assert.equal(record.device.touch, false);
    assert.equal(record.dashboard?.alert.tapped, false);
    assert.equal(record.dashboard?.resumed, false);
    assert.equal(expectOk(loose((r) => (r.isTest = true))).isTest, true);
  });

  test("a minimal record straight after the pre-survey is accepted", () => {
    const minimal = {
      schemaVersion: 1,
      sessionId: SESSION_ID,
      seq: 1,
      createdAt: "2026-10-13T14:02:11.000Z",
      updatedAt: "2026-10-13T14:02:11.000Z",
      completedAt: null,
      step: "pre",
      variant: "B",
      variantSource: "forced",
      isTest: true,
      device: { type: "desktop", userAgent: "", viewportW: 1280, viewportH: 900, touch: false },
      pre: { anxiety: 6, control: null, predictability: null, routeOrigin: "", routeDestination: "", timeframe: null, flightsPerYear: null },
      flightInput: null,
      flight: null,
      dashboard: null,
      post: {
        anxiety: null,
        control: null,
        predictability: null,
        feltBetter: [],
        feltWorse: [],
        feltWorseText: "",
        checkFrequency: null,
        wouldReplace: [],
        wouldReplaceText: "",
        stillScaredOf: "",
      },
      email: "",
      firstName: "",
    };
    // Records from before the participant label / exploration / sign-up / newer survey fields parse with "" / null / [] / false.
    assert.deepEqual(expectOk(minimal), {
      ...minimal,
      participant: "",
      pre: { ...minimal.pre, worriesMost: null, worriesOtherText: "", anxietyStarts: null },
      post: { ...minimal.post, wouldSwitch: null, travelImpact: [], travelImpactOtherText: "", bookLikelihood: null },
      waitlist: false,
      interview: false,
    });
  });

  test("an old record without participant / exploration / wouldSwitch is accepted with defaults", () => {
    const record = expectOk(
      loose((r) => {
        delete r.participant;
        delete r.dashboard.exploration;
        delete r.post.wouldSwitch;
      }),
    );
    assert.equal(record.participant, "");
    assert.equal(record.dashboard?.exploration, null);
    assert.equal(record.post.wouldSwitch, null);
    assert.deepEqual(
      { ...record, participant: "sarah", dashboard: { ...record.dashboard!, exploration: explorationFixture() }, post: { ...record.post, wouldSwitch: "not_sure" } },
      fixture(),
      "nothing else changes",
    );
  });

  test("wouldSwitch is an enum or null", () => {
    for (const v of ["yes", "no", "not_sure", "didnt_look"] as const) {
      assert.equal(expectOk(loose((r) => (r.post.wouldSwitch = v))).post.wouldSwitch, v);
    }
    for (const v of ["maybe", 1, true, {}, null]) {
      assert.equal(expectOk(loose((r) => (r.post.wouldSwitch = v))).post.wouldSwitch, null);
    }
  });

  test("bookLikelihood is an enum or null; a record from before the question parses as null", () => {
    for (const v of ["more_likely", "no_difference", "less_likely", "not_sure"] as const) {
      assert.equal(expectOk(loose((r) => (r.post.bookLikelihood = v))).post.bookLikelihood, v);
    }
    for (const v of ["yes", "More likely", "", 1, true, {}, ["more_likely"], null]) {
      assert.equal(expectOk(loose((r) => (r.post.bookLikelihood = v))).post.bookLikelihood, null);
    }
    const old = expectOk(loose((r) => delete r.post.bookLikelihood));
    assert.equal(old.post.bookLikelihood, null);
    assert.deepEqual({ ...old, post: { ...old.post, bookLikelihood: "more_likely" } }, fixture(), "nothing else changes");
  });

  test("participant label keeps letters, digits, space and - _ . @ only, ≤ 40 chars", () => {
    const label = (v: unknown) => expectOk(loose((r) => (r.participant = v))).participant;
    assert.equal(label("  sarah  "), "sarah");
    assert.equal(label("José M. <script>"), "José M. script");
    assert.equal(label("=cmd|' /C calc'!A0"), "cmd C calcA0");
    assert.equal(label("a@b.co_x-1"), "a@b.co_x-1");
    assert.equal(label("x".repeat(80)), "x".repeat(40));
    assert.equal(label("a\u0000b\nc"), "abc");
    assert.equal(label(42), "");
    assert.equal(label(null), "");
  });

  test("exploration: a non-object or flight-less block becomes null (never rejects)", () => {
    for (const v of ["lots", 5, [], { flights: [] }, { flights: "x" }, {}]) {
      assert.equal(expectOk(loose((r) => (r.dashboard.exploration = v))).dashboard?.exploration, null);
    }
    // A broken reference flight (the first) voids the block: every other figure is relative to it.
    assert.equal(expectOk(loose((r) => (r.dashboard.exploration.flights[0].summary.bodyType = "huge"))).dashboard?.exploration, null);
    assert.equal(expectOk(loose((r) => (r.dashboard.exploration.flights[0].addedVia = "teleport"))).dashboard?.exploration, null);
  });

  test("exploration: implausible or duplicate flights are dropped, prefs sanitized", () => {
    const record = expectOk(
      loose((r) => {
        const x = r.dashboard.exploration;
        x.flights[1].input.date = "2026-02-31";
        x.flights[2].prefs = { departWindow: "midnight", bodyType: "narrow", airline: "  DL  ", extra: 1 };
        x.flights[2].extra = true;
        x.flights.push({ ...x.flights[2] }, "junk", { ...x.flights[2], id: "neg", addedAtMs: -5 }, { ...x.flights[2], id: "nan", addedAtMs: "1" });
      }),
    );
    const x = record.dashboard!.exploration!;
    assert.deepEqual(x.flights.map((f) => f.id), ["f3a9c1e2", "c0ffee12", "neg"]);
    assert.deepEqual(x.flights[1].prefs, { airline: "DL" });
    assert.equal(x.flights[2].addedAtMs, 0, "negative clamps to 0");
    assert.equal(Object.hasOwn(x.flights[1], "extra"), false);
    assert.deepEqual(Object.keys(x.flightMs).sort(), ["c0ffee12", "f3a9c1e2"], "flightMs keys ⊆ surviving flight ids");
  });

  test("exploration: counters clamp, flightMs is filtered, lists are capped", () => {
    const record = expectOk(
      loose((r) => {
        const x = r.dashboard.exploration;
        x.switches = -3;
        x.compares = "2";
        x.compareMs = Number.MAX_SAFE_INTEGER;
        delete x.whatIfs;
        delete x.whatIfMs;
        x.flightMs = { f3a9c1e2: 1000.6, b71e04aa: "30", c0ffee12: -1, stranger: 5, __proto__: { polluted: 1 } };
        x.comparePairs = ["a|b", "", 7, "p".repeat(400), ...Array.from({ length: 100 }, () => "x|y")];
        x.endedOnFlightId = "";
        x.preferredFlightId = 7;
        x.flights = Array.from({ length: 20 }, (_, i) => ({ ...x.flights[0], id: `id${i}` }));
      }),
    );
    const x = record.dashboard!.exploration!;
    assert.equal(x.switches, 0);
    assert.equal(x.compares, 0);
    assert.equal(x.compareMs, 2_147_483_647);
    assert.equal(x.whatIfs, 0);
    assert.equal(x.whatIfMs, 0, "a block from before whatIfMs parses as 0");
    assert.equal(x.flights.length, MAX_EXPLORED_FLIGHTS);
    assert.deepEqual(x.flightMs, {}, "ids no longer match any flight");
    assert.equal(x.comparePairs.length <= MAX_COMPARE_PAIRS, true);
    assert.equal(x.comparePairs[0], "a|b");
    assert.equal(x.comparePairs[1].length, 241);
    assert.equal(x.endedOnFlightId, "id0", "falls back to the reference flight");
    assert.equal(x.preferredFlightId, null);
    assert.equal(({} as Loose).polluted, undefined, "no prototype pollution");

    const ms = expectOk(
      loose((r) => (r.dashboard.exploration.flightMs = { f3a9c1e2: 1000.6, b71e04aa: "30", c0ffee12: -1, stranger: 5 })),
    ).dashboard!.exploration!.flightMs;
    assert.deepEqual(ms, { f3a9c1e2: 1001, c0ffee12: 0 });
  });

  test("exploration survives a JSON round trip through stats and CSV", () => {
    const old = loose((r) => {
      r.sessionId = "00000000-0000-4000-8000-000000000002";
      r.variant = "B";
      delete r.participant;
      r.dashboard.exploration = null;
      delete r.post.wouldSwitch;
      delete r.post.bookLikelihood;
      delete r.waitlist;
      delete r.interview;
    });
    const records = [fixture(), expectOk(old)];
    const stats = explorationStats(records);
    assert.equal(stats.overall.n, 1);
    assert.equal(stats.byVariant.B.n, 0);
    assert.equal(stats.byVariant.B.meanFlights, null);
    assert.equal(stats.byVariant.A.meanFlights, 3);
    assert.equal(stats.byVariant.A.preferredOther, 1);
    assert.equal(stats.byVariant.A.medianReferenceMs, 150000);
    assert.equal(stats.byVariant.A.medianOtherMs, 37500);
    assert.equal(stats.overall.wouldSwitch.n, 1);

    const header = recordsToCsv(records).replace(/^\uFEFF/, "").split("\r\n")[0].split(",");
    assert.deepEqual(header, [...CSV_COLUMNS]);
    const col = (record: SessionRecord, name: string) => csvCell(csvRow(record)[CSV_COLUMNS.indexOf(name)]);
    assert.equal(col(records[0], "participant"), "sarah");
    assert.equal(col(records[0], "flights_explored"), "3");
    assert.equal(col(records[0], "switches"), "4");
    assert.equal(col(records[0], "preferred_flight"), "c0ffee12");
    assert.equal(col(records[0], "ended_on_flight"), "c0ffee12");
    assert.equal(col(records[0], "would_switch"), "not_sure");
    assert.equal(CSV_COLUMNS[CSV_COLUMNS.indexOf("would_switch") + 1], "book_likelihood", "the booking question follows would_switch");
    assert.equal(col(records[0], "book_likelihood"), "more_likely");
    assert.equal(col(records[1], "book_likelihood"), "", "blank when the question was never asked (parsed null)");
    assert.equal(col({ ...records[1], post: { ...records[1].post, bookLikelihood: undefined } }, "book_likelihood"), "", "and when the field is absent");
    assert.equal(col(records[0], "what_if_s"), "9");
    assert.equal(col(records[0], "waitlist"), "true");
    assert.equal(col(records[0], "interview"), "true");
    assert.equal(col(records[1], "waitlist"), "false", "parsed records always carry the sign-up flags");
    assert.equal(col({ ...records[1], waitlist: undefined, interview: undefined }, "interview"), "", "blank when the record predates them");
    for (const name of ["participant", "flights_explored", "switches", "compares", "alternatives_opened", "what_ifs", "what_if_s", "preferred_flight", "ended_on_flight", "would_switch"]) {
      assert.equal(col(records[1], name), "", `${name} is blank without exploration`);
    }
  });
});

// ── Stats: post-survey labels, booking likelihood, sign-ups by section ──────

/** `base` with a dashboard that showed `order` and expanded exactly the sections in `open`. */
function withOpens(base: SessionRecord, open: readonly SectionId[], order: readonly SectionId[] = SECTIONS): SessionRecord {
  const sections: Partial<Record<SectionId, SectionStats>> = {};
  for (const id of order) {
    const opened = open.includes(id);
    sections[id] = { opens: opened ? 2 : 0, openMs: opened ? 5000 : 0, firstOpenAtMs: opened ? 1000 : null };
  }
  return { ...base, dashboard: { ...base.dashboard!, sectionOrder: [...order], sections } };
}

group("stats", () => {
  test("labels: 'researching flights carefully'; the booking-likelihood vocabulary", () => {
    assert.equal(REPLACE_LABELS.choosing_flights, "Researching flights carefully");
    assert.deepEqual(BOOK_LIKELIHOODS, ["more_likely", "no_difference", "less_likely", "not_sure"]);
    assert.deepEqual(Object.keys(BOOK_LIKELIHOOD_LABELS), [...BOOK_LIKELIHOODS]);
    assert.deepEqual(Object.values(BOOK_LIKELIHOOD_LABELS), ["Yes, more likely", "No difference", "Less likely", "Not sure"]);
  });

  test("bookLikelihoodDistribution: share of those who answered; unanswered and older records are left out", () => {
    const answered = (n: number, bookLikelihood: SessionRecord["post"]["bookLikelihood"]): SessionRecord => ({
      ...fixture(),
      sessionId: session(n),
      post: { ...fixture().post, bookLikelihood },
    });
    const old = expectOk(loose((r) => delete r.post.bookLikelihood));
    const d = bookLikelihoodDistribution([fixture(), answered(2, null), answered(3, "not_sure"), answered(4, "more_likely"), old]);
    assert.equal(d.n, 3);
    assert.deepEqual(
      d.buckets.map((b) => [b.value, b.label, b.count]),
      [["more_likely", "Yes, more likely", 2], ["no_difference", "No difference", 0], ["less_likely", "Less likely", 0], ["not_sure", "Not sure", 1]],
    );
    assert.equal(d.buckets[0].pct, 2 / 3);
    assert.equal(d.buckets[1].pct, 0);
    assert.deepEqual(bookLikelihoodDistribution([]), { n: 0, buckets: BOOK_LIKELIHOODS.map((value) => ({ value, label: BOOK_LIKELIHOOD_LABELS[value], count: 0, pct: null })) });
    // An unvalidated local record with a stray value is not an answer.
    const stray = { ...answered(5, null), post: { ...fixture().post, bookLikelihood: "yes" as unknown as "not_sure" } };
    assert.equal(bookLikelihoodDistribution([stray]).n, 0);
  });

  test("signupRateBySection: real completed sessions, split by whether they opened each section", () => {
    const records: SessionRecord[] = [
      withOpens({ ...fixture(), sessionId: session(1), waitlist: true }, ["turbulence", "pilot", "seat"]), // A, signed up
      withOpens({ ...fixture(), sessionId: session(2), waitlist: false }, ["turbulence"]), // A, no sign-up
      withOpens({ ...fixture(), sessionId: session(3), waitlist: false }, []), // A, opened nothing
      withOpens({ ...fixture(), sessionId: session(4), variant: "B", waitlist: true }, [], ["turbulence"]), // B, signed up without opening anything
      withOpens({ ...fixture(), sessionId: session(5), isTest: true, waitlist: true }, ["turbulence", "aircraft"]), // team test: excluded
      withOpens({ ...fixture(), sessionId: session(6), completedAt: null, step: "dashboard", waitlist: true }, ["turbulence"]), // not completed: excluded
      { ...fixture(), sessionId: session(7), dashboard: null, waitlist: true }, // no dashboard: excluded
    ];
    const rates = signupRateBySection(records);
    assert.deepEqual(rates.map((r) => r.section), [...SECTION_IDS], "every section, in dashboard order");
    const by = Object.fromEntries(rates.map((r) => [r.section, r]));
    assert.deepEqual(by.turbulence, {
      section: "turbulence",
      label: "Turbulence forecast",
      opened: { n: 2, signups: 1, pct: 50 },
      notOpened: { n: 2, signups: 1, pct: 50 },
    });
    assert.deepEqual(by.pilot, {
      section: "pilot",
      label: "Who flies your plane",
      opened: { n: 1, signups: 1, pct: 100 },
      notOpened: { n: 2, signups: 0, pct: 0 },
    });
    assert.deepEqual(by.aircraft.opened, { n: 0, signups: 0, pct: null }, "nobody opened it: no rate");
    assert.deepEqual(by.aircraft.notOpened, { n: 3, signups: 1, pct: 33 }, "variant B never showed it");
    assert.deepEqual(by.seat.opened, { n: 1, signups: 1, pct: 100 });
    assert.deepEqual(by.alerts.notOpened, { n: 3, signups: 1, pct: 33 });
    // A record from before the sign-up existed (no waitlist flag) counts as not signed up.
    const legacy = withOpens({ ...fixture(), sessionId: session(8), waitlist: undefined, interview: undefined }, ["turbulence"]);
    assert.deepEqual(signupRateBySection([legacy])[0].opened, { n: 1, signups: 0, pct: 0 });
    // Nothing to count: every cell is empty and no rate is invented.
    for (const r of signupRateBySection([])) {
      assert.deepEqual(r.opened, { n: 0, signups: 0, pct: null });
      assert.deepEqual(r.notOpened, { n: 0, signups: 0, pct: null });
    }
    assert.deepEqual(signupRateBySection([records[4], records[5], records[6]]), signupRateBySection([]), "tests, unfinished and dashboard-less sessions never count");
  });
});

// ── Supabase row mapping (pure) ─────────────────────────────────────────────

group("supabase row mapping", () => {
  test("recordToRow flattens the headline numbers and keeps the full record", () => {
    const record = fixture();
    const row = recordToRow(record);
    assert.equal(row.session_id, SESSION_ID);
    assert.equal(row.seq, 7);
    assert.equal(row.created_at, record.createdAt);
    assert.equal(row.completed_at, record.completedAt);
    assert.equal(row.step, "debrief");
    assert.equal(row.variant, "A");
    assert.equal(row.device_type, "mobile");
    assert.equal(row.pre_anxiety, 7);
    assert.equal(row.post_anxiety, 5);
    assert.equal(row.smoothness_score, 82);
    assert.equal(row.dashboard_active_ms, 251000);
    assert.equal(row.sections_opened, 6);
    assert.equal(row.alert_tapped, true);
    assert.equal(row.check_frequency, "weekly");
    assert.equal(row.worries_most, "turbulence");
    assert.equal(row.anxiety_starts, "days_before");
    assert.equal(row.travel_impact, "paid_more,skipped_trip");
    assert.equal(row.email, "participant@example.com");
    assert.equal(row.record, record);
    assert.equal("updated_at" in row, false, "updated_at is the database's job");
    assert.equal("delta_anxiety" in row, false, "generated columns are never written");
  });

  test("recordToRow uses nulls before the flight and dashboard exist", () => {
    const record = { ...fixture(), flight: null, dashboard: null, email: "" };
    const row = recordToRow(record);
    assert.equal(row.smoothness_score, null);
    assert.equal(row.dashboard_active_ms, null);
    assert.equal(row.sections_opened, null);
    assert.equal(row.alert_tapped, null);
    assert.equal(row.email, null);
    assert.equal(recordToRow({ ...fixture(), post: { ...fixture().post, travelImpact: [] } }).travel_impact, null);
  });

  test("a table without the newer columns gets the row without them (record jsonb keeps everything)", () => {
    const row = recordToRow(fixture());
    const legacy = withoutNewerColumns(row);
    assert.equal("worries_most" in legacy, false);
    assert.equal("anxiety_starts" in legacy, false);
    assert.equal("travel_impact" in legacy, false);
    assert.equal(legacy.record.pre.worriesMost, "turbulence");
    assert.equal(isMissingColumn({ code: "PGRST204", message: "Could not find the 'worries_most' column of 'responses' in the schema cache" }), true);
    assert.equal(isMissingColumn({ code: "42703", message: 'column "travel_impact" of relation "responses" does not exist' }), true);
    assert.equal(isMissingColumn({ code: "23505", message: "duplicate key value violates unique constraint" }), false);
  });

  test("rowToRecord reads the jsonb column (object or string)", () => {
    const record = fixture();
    assert.deepEqual(rowToRecord({ record }), record);
    assert.deepEqual(rowToRecord({ record: JSON.stringify(record) }), record);
    assert.throws(() => rowToRecord({ session_id: SESSION_ID }), /record/);
    assert.throws(() => rowToRecord({ record: 5 }), /record/);
    assert.throws(() => rowToRecord(null), /record/);
  });
});

// ── File store ──────────────────────────────────────────────────────────────

let tempDir = "";

function session(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

group("file store", () => {
  test("creates the parent directory and stores a JSON object keyed by sessionId", async () => {
    const store = createFileStore(join(tempDir, "nested", "deeper", "responses.json"));
    await store.upsert(fixture());
    const raw = JSON.parse(await readFile(store.path, "utf8"));
    assert.deepEqual(Object.keys(raw), [SESSION_ID]);
    assert.deepEqual(raw[SESSION_ID], fixture());
    assert.deepEqual(await store.list(), [fixture()]);
  });

  test("resolves a relative path against the current working directory", () => {
    const store = createFileStore("./data/responses.json");
    assert.equal(store.path, join(process.cwd(), "data", "responses.json"));
  });

  test("lists nothing when the file does not exist yet", async () => {
    const store = createFileStore(join(tempDir, "empty", "responses.json"));
    assert.deepEqual(await store.list(), []);
  });

  test("a higher seq replaces the record but keeps the original createdAt", async () => {
    const store = createFileStore(join(tempDir, "seq", "responses.json"));
    const first = { ...fixture(), seq: 1, step: "pre" as const, createdAt: "2026-10-13T14:02:11.000Z" };
    const later = { ...fixture(), seq: 2, step: "setup" as const, createdAt: "2026-10-13T14:03:00.000Z" };
    await store.upsert(first);
    await store.upsert(later);
    const [stored] = await store.list();
    assert.equal(stored.seq, 2);
    assert.equal(stored.step, "setup");
    assert.equal(stored.createdAt, first.createdAt);
    assert.equal((await store.list()).length, 1);
  });

  test("a stale (lower seq) write is ignored; an equal seq wins as the latest copy", async () => {
    const store = createFileStore(join(tempDir, "stale", "responses.json"));
    await store.upsert({ ...fixture(), seq: 5, step: "post" });
    await store.upsert({ ...fixture(), seq: 3, step: "dashboard" });
    let [stored] = await store.list();
    assert.equal(stored.seq, 5);
    assert.equal(stored.step, "post");
    await store.upsert({ ...fixture(), seq: 5, step: "debrief" });
    [stored] = await store.list();
    assert.equal(stored.step, "debrief");
  });

  test("lists newest first by createdAt", async () => {
    const store = createFileStore(join(tempDir, "order", "responses.json"));
    const times = ["2026-10-11T09:00:00.000Z", "2026-10-13T09:00:00.000Z", "2026-10-12T09:00:00.000Z"];
    for (const [i, createdAt] of times.entries()) {
      await store.upsert({ ...fixture(), sessionId: session(i), createdAt });
    }
    const listed = await store.list();
    assert.deepEqual(
      listed.map((r) => r.createdAt),
      ["2026-10-13T09:00:00.000Z", "2026-10-12T09:00:00.000Z", "2026-10-11T09:00:00.000Z"],
    );
  });

  test("concurrent writes are serialized and never tear the file", async () => {
    const store = createFileStore(join(tempDir, "concurrent", "responses.json"));
    const seqs = Array.from({ length: 30 }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
    const writes = [
      ...seqs.map((seq) => store.upsert({ ...fixture(), seq, step: seq === 30 ? "debrief" : "dashboard" })),
      ...Array.from({ length: 10 }, (_, i) => store.upsert({ ...fixture(), sessionId: session(100 + i), seq: 1 })),
    ];
    const listedWhileWriting = store.list();
    await Promise.all([...writes, listedWhileWriting]);
    const listed = await store.list();
    assert.equal(listed.length, 11);
    const main = listed.find((r) => r.sessionId === SESSION_ID);
    assert.equal(main?.seq, 30);
    assert.equal(main?.step, "debrief");
    const raw = JSON.parse(await readFile(store.path, "utf8"));
    assert.equal(Object.keys(raw).length, 11);
    const leftovers = (await readdir(join(tempDir, "concurrent"))).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "no temp files left behind");
  });

  test("a corrupt data file fails loudly instead of being overwritten", async () => {
    const path = join(tempDir, "corrupt", "responses.json");
    const store = createFileStore(path);
    await store.upsert(fixture());
    await writeFile(path, "{ not json", "utf8");
    await assert.rejects(store.upsert({ ...fixture(), seq: 8 }), /not valid JSON/);
    await assert.rejects(store.list(), /not valid JSON/);
    assert.equal(await readFile(path, "utf8"), "{ not json", "file untouched");
  });
});

// ── parseSignup ─────────────────────────────────────────────────────────────

function looseSignup(mutate: (s: Loose) => void): unknown {
  const s = JSON.parse(JSON.stringify(signupFixture())) as Loose;
  mutate(s);
  return s;
}

function expectSignupError(input: unknown, code: string): void {
  const result = parseSignup(input);
  assert.equal(result.ok, false, `expected rejection with ${code}`);
  if (!result.ok) assert.equal(result.error, code);
}

function expectSignup(input: unknown): Signup {
  const result = parseSignup(input);
  assert.equal(result.ok, true, `expected acceptance, got ${result.ok ? "" : result.error}`);
  if (!result.ok) throw new Error("unreachable");
  return result.signup;
}

group("parseSignup", () => {
  test("accepts a full sign-up unchanged, as a fresh object", () => {
    const input = signupFixture();
    const signup = expectSignup(input);
    assert.deepEqual(signup, signupFixture());
    assert.notEqual(signup, input);
    assert.deepEqual(expectSignup(JSON.parse(JSON.stringify(input))), signupFixture(), "survives a JSON round trip");
  });

  test("rejects non-objects and unknown schema versions", () => {
    expectSignupError(null, "invalid_body");
    expectSignupError("sam@example.com", "invalid_body");
    expectSignupError([], "invalid_body");
    expectSignupError(looseSignup((s) => (s.schemaVersion = 2)), "unsupported_schema_version");
    assert.equal(expectSignup(looseSignup((s) => delete s.schemaVersion)).schemaVersion, 1);
  });

  test("id must be a UUID; it is trimmed and lower-cased", () => {
    expectSignupError(looseSignup((s) => delete s.id), "missing_id");
    expectSignupError(looseSignup((s) => (s.id = "")), "missing_id");
    expectSignupError(looseSignup((s) => (s.id = "abc")), "missing_id");
    expectSignupError(looseSignup((s) => (s.id = 42)), "missing_id");
    assert.equal(expectSignup(looseSignup((s) => (s.id = ` ${SIGNUP_ID.toUpperCase()} `))).id, SIGNUP_ID);
  });

  test("email must look like one (kept as typed, trimmed)", () => {
    expectSignupError(looseSignup((s) => delete s.email), "invalid_email");
    expectSignupError(looseSignup((s) => (s.email = "")), "invalid_email");
    expectSignupError(looseSignup((s) => (s.email = "not an email")), "invalid_email");
    expectSignupError(looseSignup((s) => (s.email = "a@b.c")), "invalid_email");
    expectSignupError(looseSignup((s) => (s.email = "sam@example")), "invalid_email");
    expectSignupError(looseSignup((s) => (s.email = `${"a".repeat(250)}@example.com`)), "invalid_email");
    expectSignupError(looseSignup((s) => (s.email = ["sam@example.com"])), "invalid_email");
    assert.equal(expectSignup(looseSignup((s) => (s.email = "  Person@Example.org "))).email, "Person@Example.org");
  });

  test("source, placement and createdAt are strict", () => {
    expectSignupError(looseSignup((s) => (s.source = "C")), "invalid_source");
    expectSignupError(looseSignup((s) => delete s.source), "invalid_source");
    expectSignupError(looseSignup((s) => (s.placement = "footer")), "invalid_placement");
    expectSignupError(looseSignup((s) => (s.placement = null)), "invalid_placement");
    expectSignupError(looseSignup((s) => delete s.createdAt), "invalid_created_at");
    expectSignupError(looseSignup((s) => (s.createdAt = "yesterday")), "invalid_created_at");
    expectSignupError(looseSignup((s) => (s.createdAt = "2026-10-21")), "invalid_created_at");
    expectSignupError(looseSignup((s) => (s.createdAt = 1760364131000)), "invalid_created_at");
    expectSignupError(looseSignup((s) => (s.createdAt = "1999-12-31T23:59:59Z")), "invalid_created_at");
    assert.equal(expectSignup(looseSignup((s) => (s.createdAt = "2026-10-21T17:30:00+02:00"))).createdAt, "2026-10-21T15:30:00.000Z");
    const c = expectSignup(
      looseSignup((s) => {
        s.source = "c";
        s.placement = "c_compare";
        s.sessionId = null;
        s.variant = null;
        s.page = "/c/compare";
      }),
    );
    assert.equal(c.source, "c");
    assert.equal(c.placement, "c_compare");
    assert.equal(c.sessionId, null);
    assert.equal(c.variant, null);
  });

  test("free text is one line, trimmed, cleaned and capped", () => {
    const signup = expectSignup(
      looseSignup((s) => {
        s.firstName = "  Sam\n\tLee  Jr ";
        s.context = `JFK → LAX\u0000 · Nov 26\n· ${"x".repeat(200)}`;
        s.participant = "José M. <script>";
      }),
    );
    assert.equal(signup.firstName, "Sam Lee Jr");
    assert.equal(signup.context.startsWith("JFK → LAX · Nov 26 · xxx"), true);
    assert.equal(signup.context.length, MAX_CONTEXT_CHARS);
    assert.equal(signup.participant, "José M. script");
    assert.equal(expectSignup(looseSignup((s) => (s.firstName = "x".repeat(80)))).firstName.length, 60);
    assert.equal(expectSignup(looseSignup((s) => (s.firstName = 7))).firstName, "");
    assert.equal(expectSignup(looseSignup((s) => delete s.context)).context, "");
    assert.equal(expectSignup(looseSignup((s) => (s.participant = "x".repeat(80)))).participant.length, 40);
  });

  test("page is reduced to a pathname", () => {
    const page = (v: unknown) => expectSignup(looseSignup((s) => (s.page = v))).page;
    assert.equal(page("/c/compare"), "/c/compare");
    assert.equal(page("/c/compare?key=secret#top"), "/c/compare");
    assert.equal(page("https://preflight.example/c/flight?x=1"), "/c/flight");
    assert.equal(page("c/results"), "/c/results");
    assert.equal(page(""), "");
    assert.equal(page(7), "");
    assert.equal(page("javascript:alert(1)"), "");
    assert.equal(page(`/${"p".repeat(500)}`).length, 200);
  });

  test("booleans, session id and variant fall back safely", () => {
    const signup = expectSignup(
      looseSignup((s) => {
        delete s.waitlist;
        s.interview = "yes";
        s.isTest = 1;
        s.sessionId = "abc";
        s.variant = "C";
      }),
    );
    assert.equal(signup.waitlist, true, "the primary action: true unless explicitly false");
    assert.equal(signup.interview, false);
    assert.equal(signup.isTest, false);
    assert.equal(signup.sessionId, null);
    assert.equal(signup.variant, null);
    const explicit = expectSignup(
      looseSignup((s) => {
        s.waitlist = false;
        s.interview = true;
        s.isTest = true;
        s.sessionId = ` ${SESSION_ID.toUpperCase()} `;
        s.variant = "B";
      }),
    );
    assert.equal(explicit.waitlist, false);
    assert.equal(explicit.interview, true);
    assert.equal(explicit.isTest, true);
    assert.equal(explicit.sessionId, SESSION_ID);
    assert.equal(explicit.variant, "B");
    assert.equal(expectSignup(looseSignup((s) => (s.sessionId = null))).sessionId, null);
  });

  test("unknown keys are dropped", () => {
    const signup = expectSignup(
      looseSignup((s) => {
        s.extra = "top";
        s.__proto__ = { polluted: true };
        s.record = {};
      }),
    );
    assert.deepEqual(signup, signupFixture());
    assert.equal(Object.hasOwn(signup, "extra"), false);
    assert.equal(({} as Loose).polluted, undefined, "no prototype pollution");
  });

  test("dedupe key: lower-cased, trimmed email per source", () => {
    assert.equal(emailKey("  Sam@Example.COM "), "sam@example.com");
    assert.equal(signupKey(signupFixture()), "sam@example.com|study");
    assert.equal(signupKey({ email: "sam@example.com", source: "c" }), "sam@example.com|c");
    const again = expectSignup(
      looseSignup((s) => {
        s.id = session(9);
        s.email = "SAM@example.com";
      }),
    );
    assert.equal(signupKey(again), signupKey(signupFixture()), "same person, same source");
  });
});

// ── Sign-up stats and CSV ───────────────────────────────────────────────────

group("signup stats and CSV", () => {
  test("sorts newest first with id as the tie-break", () => {
    const a = { ...signupFixture(), id: session(1), createdAt: "2026-10-21T10:00:00.000Z" };
    const b = { ...signupFixture(), id: session(2), createdAt: "2026-10-22T10:00:00.000Z" };
    const c = { ...signupFixture(), id: session(3), createdAt: "2026-10-22T10:00:00.000Z" };
    assert.deepEqual(sortSignupsNewestFirst([c, a, b]).map((s) => s.id), [b.id, c.id, a.id]);
  });

  test("CSV: BOM, header, formula-safe cells, blanks for nulls", () => {
    const csv = signupsToCsv([
      signupFixture(),
      { ...signupFixture(), id: session(2), source: "c", placement: "c_home", firstName: "=cmd", sessionId: null, variant: null, context: "JFK → LAX, Nov 26", page: "/c" },
    ]);
    assert.equal(csv.startsWith("﻿"), true);
    const lines = csv.slice(1).split("\r\n");
    assert.deepEqual(lines[0].split(","), [...SIGNUP_CSV_COLUMNS]);
    // The Flight Day Pack's eight columns (offer_version last, 2026-11-19) come last and stay blank for every other sign-up.
    assert.equal(lines[1], `${SIGNUP_ID},2026-10-21T15:30:00.000Z,study,debrief,Sam,Sam@Example.com,true,true,${SESSION_ID},A,false,sarah,JFK → LAX · Nov 26,/,,,,,,,,`);
    assert.equal(lines[2], `${session(2)},2026-10-21T15:30:00.000Z,c,c_home,'=cmd,Sam@Example.com,true,true,,,false,sarah,"JFK → LAX, Nov 26",/c,,,,,,,,`);
    assert.deepEqual(lines.slice(3), [""], "ends with CRLF");
  });

  test("stats: totals, unique emails, by source and placement", () => {
    const signups: Signup[] = [
      signupFixture(),
      { ...signupFixture(), id: session(2), email: "SAM@example.com", source: "c", placement: "c_compare", sessionId: null, variant: null, interview: false },
      { ...signupFixture(), id: session(3), email: "kim@example.com", source: "c", placement: "c_compare", sessionId: null, variant: null, interview: false },
    ];
    const stats = signupStats(signups, []);
    assert.equal(stats.total, 3);
    assert.equal(stats.uniqueEmails, 2);
    assert.equal(stats.interview, 1);
    assert.deepEqual(stats.bySource, { study: 1, c: 2, d: 0 });
    assert.deepEqual(stats.byPlacement, { debrief: 1, c_compare: 2 });
    assert.deepEqual(stats.study.all, { signups: 1, sawForm: 1, pct: 100 }, "a signed-up session reached the debrief even without its record");
  });

  test("stats: the study rate per variant counts real sessions once and never passes 100%", () => {
    const records: SessionRecord[] = [
      fixture(), // A, debrief, signed up (the fixture's record says waitlist: true, like the debrief save does)
      { ...fixture(), sessionId: session(2), variant: "A", step: "post", completedAt: null, waitlist: false }, // A, stopped after the briefing: saw its card
      { ...fixture(), sessionId: session(3), variant: "B", step: "debrief", waitlist: false }, // B, no sign-up
      { ...fixture(), sessionId: session(4), variant: "B", step: "post", completedAt: null, waitlist: false }, // B, signed up but the debrief save never landed
      { ...fixture(), sessionId: session(5), variant: "B", step: "debrief", isTest: true }, // team test
    ];
    const signups: Signup[] = [
      signupFixture(),
      { ...signupFixture(), id: session(11), email: "again@example.com" }, // the same session twice: one sign-up
      { ...signupFixture(), id: session(12), sessionId: session(4), variant: "A", email: "b@example.com" }, // the record says B: trust the record
      { ...signupFixture(), id: session(13), sessionId: session(5), variant: "B", email: "t@example.com" }, // test session: excluded
      { ...signupFixture(), id: session(14), sessionId: null, variant: "B", isTest: true, email: "t2@example.com" },
      { ...signupFixture(), id: session(15), sessionId: null, variant: null, email: "nov@example.com" }, // no variant known: not counted
      { ...signupFixture(), id: session(16), source: "c", placement: "c_home", sessionId: null, variant: null, email: "c@example.com" },
    ];
    const stats = signupStats(signups, records);
    assert.deepEqual(stats.study.A, { signups: 1, sawForm: 2, pct: 50 });
    assert.deepEqual(stats.study.B, { signups: 1, sawForm: 2, pct: 50 });
    assert.deepEqual(stats.study.all, { signups: 2, sawForm: 4, pct: 50 });
    assert.deepEqual(signupStats([], records).study.A, { signups: 1, sawForm: 2, pct: 50 }, "no rows: the fixture's record still says waitlist");
    const declined = records.map((r) => ({ ...r, waitlist: false }));
    assert.deepEqual(signupStats([], declined).study.A, { signups: 0, sawForm: 2, pct: 0 });
    assert.equal(signupStats([], []).study.all.pct, null);
  });

  test("stats: the briefing's sign-up card counts dropouts who saw it, signed up or not", () => {
    const records: SessionRecord[] = [
      { ...fixture(), sessionId: session(1), waitlist: true }, // debrief, signed up
      { ...fixture(), sessionId: session(2), waitlist: false }, // debrief, declined
      { ...fixture(), sessionId: session(3), step: "dashboard", completedAt: null, waitlist: true }, // signed up on the card, then stopped
      { ...fixture(), sessionId: session(4), step: "dashboard", completedAt: null, waitlist: false }, // saw the card, no sign-up, stopped
      { ...fixture(), sessionId: session(5), step: "setup", completedAt: null, waitlist: false }, // never saw a form
      { ...fixture(), sessionId: session(6), step: "pre", completedAt: null, waitlist: false },
      { ...fixture(), sessionId: session(7), step: "dashboard", completedAt: null, waitlist: true, isTest: true }, // team test
    ];
    assert.deepEqual(signupStats([], records).study.A, { signups: 2, sawForm: 4, pct: 50 });
    const row: Signup = { ...signupFixture(), id: session(13), sessionId: session(3), placement: "dashboard", email: "card@example.com" };
    assert.deepEqual(signupStats([row], records).study.A, { signups: 2, sawForm: 4, pct: 50 }, "the card's row is the same session: counted once");
    assert.deepEqual(signupStats([], [records[4], records[5]]).study.A, { signups: 0, sawForm: 0, pct: null }, "nobody saw a form yet");
  });

  test("stats: a session whose record says waitlist counts even without a sign-up row", () => {
    // Two real B sessions signed up with the same email: the store keeps one row (the later session's).
    const records: SessionRecord[] = [
      { ...fixture(), sessionId: session(1), variant: "B", waitlist: true, interview: false },
      { ...fixture(), sessionId: session(2), variant: "B", waitlist: true, interview: true },
      { ...fixture(), sessionId: session(3), variant: "B", step: "post", completedAt: null, waitlist: true }, // POST /signups lost, debrief save landed
      { ...fixture(), sessionId: session(4), variant: "A", waitlist: false }, // declined
      { ...fixture(), sessionId: session(5), variant: "A", waitlist: true, isTest: true }, // team test
    ];
    const oneRow: Signup[] = [{ ...signupFixture(), id: session(12), sessionId: session(2), variant: "B", email: "two@example.com" }];
    assert.deepEqual(signupStats(oneRow, records).study.B, { signups: 3, sawForm: 3, pct: 100 });
    assert.deepEqual(signupStats(oneRow, records).study.A, { signups: 0, sawForm: 1, pct: 0 });
    assert.deepEqual(signupStats([], records).study.B, { signups: 3, sawForm: 3, pct: 100 }, "no rows at all: the records carry the fact");
    assert.equal(signupStats(oneRow, records).total, 1, "the totals still count rows");
  });
});

// ── Supabase row mapping: sign-ups (pure) ───────────────────────────────────

group("supabase row mapping: sign-ups", () => {
  test("signupToRow flattens the columns and keeps the full sign-up", () => {
    const signup = signupFixture();
    const row = signupToRow(signup);
    assert.deepEqual(row, {
      id: SIGNUP_ID,
      created_at: "2026-10-21T15:30:00.000Z",
      source: "study",
      placement: "debrief",
      email: "Sam@Example.com",
      first_name: "Sam",
      waitlist: true,
      interview: true,
      session_id: SESSION_ID,
      variant: "A",
      is_test: false,
      participant: "sarah",
      context: "JFK → LAX · Nov 26",
      page: "/",
      record: signup,
    });
    assert.equal(row.record, signup);
    assert.equal("email_key" in row, false, "email_key is generated by the database");
    assert.equal("updated_at" in row, false, "updated_at is the database's job");
  });

  test("signupToRow uses nulls for empty optional text", () => {
    const row = signupToRow({ ...signupFixture(), source: "c", placement: "c_home", firstName: "", sessionId: null, variant: null, participant: "", context: "", page: "" });
    assert.equal(row.first_name, null);
    assert.equal(row.session_id, null);
    assert.equal(row.variant, null);
    assert.equal(row.participant, null);
    assert.equal(row.context, null);
    assert.equal(row.page, null);
  });

  test("rowToSignup reads the jsonb column (object or string)", () => {
    const signup = signupFixture();
    assert.deepEqual(rowToSignup({ record: signup }), signup);
    assert.deepEqual(rowToSignup({ record: JSON.stringify(signup) }), signup);
    assert.throws(() => rowToSignup({ id: SIGNUP_ID }), /record/);
    assert.throws(() => rowToSignup({ record: "[]" }), /record/);
  });
});

// ── File store: sign-ups ────────────────────────────────────────────────────

group("file store: sign-ups", () => {
  test("writes signups.json next to the responses file, keyed by email_key|source", async () => {
    const store = createFileStore(join(tempDir, "signups", "responses.json"));
    assert.equal(store.signupsPath, join(tempDir, "signups", SIGNUPS_FILE));
    await store.upsertSignup(signupFixture());
    const raw = JSON.parse(await readFile(store.signupsPath, "utf8"));
    assert.deepEqual(Object.keys(raw), ["sam@example.com|study"]);
    assert.deepEqual(raw["sam@example.com|study"], signupFixture());
    assert.deepEqual(await store.listSignups(), [signupFixture()]);
    assert.deepEqual(await store.list(), [], "the responses file is separate");
    await store.upsert(fixture());
    assert.deepEqual(await store.listSignups(), [signupFixture()], "and a session save leaves sign-ups alone");
    assert.deepEqual((await readdir(join(tempDir, "signups"))).sort(), ["responses.json", SIGNUPS_FILE]);
  });

  test("lists nothing when the file does not exist yet", async () => {
    const store = createFileStore(join(tempDir, "signups-empty", "responses.json"));
    assert.deepEqual(await store.listSignups(), []);
  });

  test("the same email from the same source updates the entry but keeps the original createdAt", async () => {
    const store = createFileStore(join(tempDir, "signups-dupe", "responses.json"));
    await store.upsertSignup(signupFixture());
    const again = { ...signupFixture(), id: session(2), createdAt: "2026-10-22T09:00:00.000Z", email: "SAM@example.com", firstName: "Samuel", interview: false };
    await store.upsertSignup(again);
    const listed = await store.listSignups();
    assert.equal(listed.length, 1);
    // The new name wins; the earlier interview opt-in survives an unticked box (see the next test).
    assert.deepEqual(listed[0], { ...again, createdAt: signupFixture().createdAt, interview: true });
    // Another source is another entry.
    await store.upsertSignup({ ...signupFixture(), id: session(3), source: "c", placement: "c_home", sessionId: null, variant: null });
    assert.equal((await store.listSignups()).length, 2);
  });

  test("a repeat with a blank name and an unticked interview box keeps the earlier name and opt-in", async () => {
    const store = createFileStore(join(tempDir, "signups-merge", "responses.json"));
    const first: Signup = { ...signupFixture(), source: "c", placement: "c_compare", sessionId: null, variant: null, firstName: "Cee", interview: true, context: "JFK → LAX · 2 flights in compare" };
    await store.upsertSignup(first);
    const repeat: Signup = { ...first, id: session(4), createdAt: "2026-10-22T09:00:00.000Z", placement: "c_flight", firstName: "", interview: false, context: "", page: "/c/flight/abc" };
    await store.upsertSignup(repeat);
    const listed = await store.listSignups();
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0], { ...repeat, createdAt: first.createdAt, firstName: "Cee", interview: true });
    // The first sign-up blank, the repeat filled in: the repeat's values are kept as they are.
    const store2 = createFileStore(join(tempDir, "signups-merge-2", "responses.json"));
    await store2.upsertSignup({ ...first, firstName: "", interview: false });
    await store2.upsertSignup({ ...repeat, firstName: "C.", interview: true });
    assert.deepEqual((await store2.listSignups())[0], { ...repeat, createdAt: first.createdAt, firstName: "C.", interview: true });
  });

  test("an id that already belongs to another email is refused, like the database's primary key", async () => {
    const store = createFileStore(join(tempDir, "signups-id", "responses.json"));
    await store.upsertSignup(signupFixture());
    await assert.rejects(store.upsertSignup({ ...signupFixture(), email: "other@example.com" }), /already belongs/);
    assert.equal((await store.listSignups()).length, 1, "file untouched");
    // The same id with the same email is just a repeat.
    await store.upsertSignup({ ...signupFixture(), firstName: "Sammy" });
    assert.equal((await store.listSignups())[0].firstName, "Sammy");
  });

  test("lists newest first", async () => {
    const store = createFileStore(join(tempDir, "signups-order", "responses.json"));
    const times = ["2026-10-11T09:00:00.000Z", "2026-10-13T09:00:00.000Z", "2026-10-12T09:00:00.000Z"];
    for (const [i, createdAt] of times.entries()) {
      await store.upsertSignup({ ...signupFixture(), id: session(20 + i), email: `p${i}@example.com`, createdAt });
    }
    assert.deepEqual(
      (await store.listSignups()).map((s) => s.createdAt),
      ["2026-10-13T09:00:00.000Z", "2026-10-12T09:00:00.000Z", "2026-10-11T09:00:00.000Z"],
    );
  });

  test("a corrupt sign-up file fails loudly instead of being overwritten", async () => {
    const store = createFileStore(join(tempDir, "signups-corrupt", "responses.json"));
    await store.upsertSignup(signupFixture());
    await writeFile(store.signupsPath, "[]", "utf8");
    await assert.rejects(store.upsertSignup(signupFixture()), /keyed by email_key\|source/);
    await assert.rejects(store.listSignups(), /keyed by/);
    assert.equal(await readFile(store.signupsPath, "utf8"), "[]", "file untouched");
  });
});

// ── Flight Day Pack (version D, docs/FLIGHT_DAY_PACK.md) ────────────────────

const D_SESSION = "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";

/** A d_addon sign-up: the version D fields on top of an ordinary D sign-up. */
function addonSignupFixture(): Signup {
  return {
    ...signupFixture(),
    id: session(61),
    source: "d",
    placement: "d_addon",
    sessionId: null,
    variant: null,
    participant: "",
    context: "Flight Day Pack · $4.99 per trip",
    page: "/d/flight",
    priceArm: "p499",
    offerPlacement: "after_pick",
    flightDate: "2026-12-20",
    utmSource: "x",
    utmMedium: "y",
    utmCampaign: "z",
  };
}

function feedbackFixture(n = 1): Extract<DFeedback, { kind: "addon_join" }> {
  return {
    schemaVersion: 1,
    id: session(70 + n),
    createdAt: `2026-11-18T1${n}:00:00.000Z`,
    sessionId: D_SESSION,
    priceArm: "p1499",
    armForced: false,
    placement: "results",
    kind: "addon_join",
    answers: { items: ["walkthrough", "landed_text"], worthIt: "If it covered my airport." },
    utmSource: "x",
    utmMedium: "y",
    utmCampaign: "z",
    isTest: false,
  };
}

function looseFeedback(mutate: (r: Loose) => void): unknown {
  const r = JSON.parse(JSON.stringify(feedbackFixture())) as Loose;
  mutate(r);
  return r;
}

function expectFeedbackError(input: unknown, code: string): void {
  const result = parseDFeedback(input);
  assert.equal(result.ok, false, `expected rejection with ${code}`);
  if (!result.ok) assert.equal(result.error, code);
}

function expectFeedback(input: unknown): DFeedback {
  const result = parseDFeedback(input);
  assert.equal(result.ok, true, `expected acceptance, got ${result.ok ? "" : result.error}`);
  if (!result.ok) throw new Error("unreachable");
  return result.feedback;
}

group("flight day pack: sign-up fields", () => {
  test("the waitlist dialog's placement d_popup is accepted, and an unknown one still refused", () => {
    const popup = expectSignup({ ...signupFixture(), source: "d", placement: "d_popup", sessionId: null, variant: null });
    assert.equal(popup.placement, "d_popup");
    expectSignupError({ ...signupFixture(), placement: "d_modal" }, "invalid_placement");
  });

  test("the items use the iteration-2 keys (forecast_alerts replaces airline)", () => {
    const ok = parseDFeedback({ ...feedbackFixture(), answers: { items: ["forecast_alerts"], worthIt: "" } });
    assert.equal(ok.ok, true);
    const old = parseDFeedback({ ...feedbackFixture(), answers: { items: ["airline"], worthIt: "" } });
    assert.equal(old.ok, false);
  });

  test("a sign-up without the new fields parses exactly as before (no new keys)", () => {
    const parsed = expectSignup(signupFixture());
    assert.deepEqual(parsed, signupFixture());
    for (const key of ["priceArm", "armForced", "offerPlacement", "flightDate", "utmSource", "utmMedium", "utmCampaign"]) {
      assert.equal(key in parsed, false, `${key} absent`);
    }
  });

  test("a d_addon sign-up keeps its arm, offer placement, flight date and campaign tags", () => {
    assert.deepEqual(expectSignup(addonSignupFixture()), addonSignupFixture());
    const forced = expectSignup({ ...addonSignupFixture(), armForced: true });
    assert.equal(forced.armForced, true);
  });

  test("invalid new fields are dropped, never fatal", () => {
    const parsed = expectSignup({
      ...addonSignupFixture(),
      priceArm: "p999",
      armForced: "yes",
      offerPlacement: "popup",
      flightDate: "2026-02-30",
      utmSource: "  ",
      utmMedium: "m".repeat(500),
      utmCampaign: 42,
    });
    assert.equal("priceArm" in parsed, false);
    assert.equal("armForced" in parsed, false);
    assert.equal("offerPlacement" in parsed, false);
    assert.equal("flightDate" in parsed, false);
    assert.equal("utmSource" in parsed, false);
    assert.equal(parsed.utmMedium, "m".repeat(200), "cut at 200 characters");
    assert.equal("utmCampaign" in parsed, false);
  });

  test("signupToRow adds the new columns only when the sign-up has them", () => {
    const plain = signupToRow(signupFixture());
    for (const column of NEWER_SIGNUP_COLUMNS) assert.equal(column in plain, false, `${column} not written for a plain sign-up`);
    const row = signupToRow({ ...addonSignupFixture(), armForced: true });
    assert.equal(row.placement, "d_addon");
    assert.equal(row.price_arm, "p499");
    assert.equal(row.arm_forced, true);
    assert.equal(row.offer_placement, "after_pick");
    assert.equal(row.flight_date, "2026-12-20");
    assert.equal(row.utm_source, "x");
    assert.equal(row.utm_medium, "y");
    assert.equal(row.utm_campaign, "z");
    const without = withoutNewerSignupColumns(row);
    for (const column of NEWER_SIGNUP_COLUMNS) assert.equal(column in without, false);
    assert.deepEqual(without.record, row.record, "the jsonb record still has them");
  });

  test("the sign-ups CSV fills the new columns for a d_addon row", () => {
    const csv = signupsToCsv([{ ...addonSignupFixture(), armForced: true }]);
    const [header, line] = csv.slice(1).split("\r\n");
    const cols = header.split(",");
    const cells = line.split(",");
    const at = (name: string) => cells[cols.indexOf(name)];
    assert.equal(at("placement"), "d_addon");
    assert.equal(at("price_arm"), "p499");
    assert.equal(at("arm_forced"), "true");
    assert.equal(at("offer_placement"), "after_pick");
    assert.equal(at("flight_date"), "2026-12-20");
    assert.equal(at("utm_campaign"), "z");
  });

  test("file store: a later plain sign-up from the same email keeps the d_addon fields", async () => {
    const store = createFileStore(join(tempDir, "addon-signups", "responses.json"));
    await store.upsertSignup(addonSignupFixture());
    const later = { ...addonSignupFixture(), id: session(62), placement: "d_flight" as const, context: "JFK → LAX · Nov 26" };
    for (const key of ["priceArm", "offerPlacement", "flightDate", "utmSource", "utmMedium", "utmCampaign"] as const) delete later[key];
    await store.upsertSignup(later);
    const [stored] = await store.listSignups();
    assert.equal(stored.placement, "d_flight", "the latest placement, as before");
    assert.equal(stored.priceArm, "p499");
    assert.equal(stored.flightDate, "2026-12-20");
    assert.equal(stored.utmSource, "x");
  });
});

group("flight day pack: parseDFeedback", () => {
  test("accepts each kind with its own answers", () => {
    assert.deepEqual(expectFeedback(feedbackFixture()), feedbackFixture());
    const dismiss = expectFeedback(looseFeedback((r) => {
      r.kind = "addon_dismiss";
      r.placement = "after_pick";
      r.answers = { reason: "too_expensive", anythingElse: "" };
    }));
    assert.deepEqual(dismiss.answers, { reason: "too_expensive", anythingElse: "" });
    const pricing = expectFeedback(looseFeedback((r) => {
      r.kind = "pricing";
      r.answers = { tooCheap: 1, bargain: 4.995, gettingExpensive: 12, tooExpensive: null, plan: "yearly" };
    }));
    assert.deepEqual(pricing.answers, { tooCheap: 1, bargain: 5, gettingExpensive: 12, tooExpensive: null, plan: "yearly" });
    const general = expectFeedback(looseFeedback((r) => {
      r.kind = "general";
      r.placement = "compare";
      r.answers = { easier: "a_little" };
    }));
    assert.deepEqual(general.answers, { easier: "a_little", moreUseful: "" });
  });

  test("normalizes ids, keeps items in the form's order, cuts text at 1,000 characters", () => {
    const parsed = expectFeedback(looseFeedback((r) => {
      r.id = r.id.toUpperCase();
      r.sessionId = r.sessionId.toUpperCase();
      r.answers = { items: ["landed_text", "walkthrough", "landed_text"], worthIt: `  ${"w".repeat(1500)}\u0000 ` };
      r.armForced = "yes";
      r.utmSource = "u".repeat(300);
    }));
    assert.equal(parsed.id, feedbackFixture().id);
    assert.equal(parsed.sessionId, D_SESSION);
    assert.deepEqual((parsed.answers as { items: string[] }).items, ["walkthrough", "landed_text"]);
    assert.equal((parsed.answers as { worthIt: string }).worthIt.length, MAX_ANSWER_CHARS);
    assert.equal(parsed.armForced, false, "only true counts");
    assert.equal(parsed.utmSource.length, 200);
  });

  test("rejects unknown kinds, placements, arms, keys and values", () => {
    expectFeedbackError(null, "invalid_body");
    expectFeedbackError(looseFeedback((r) => delete r.id), "missing_id");
    expectFeedbackError(looseFeedback((r) => (r.createdAt = "yesterday")), "invalid_created_at");
    expectFeedbackError(looseFeedback((r) => (r.sessionId = "abc")), "missing_session_id");
    expectFeedbackError(looseFeedback((r) => (r.kind = "survey")), "invalid_kind");
    expectFeedbackError(looseFeedback((r) => (r.placement = "home")), "invalid_placement");
    expectFeedbackError(looseFeedback((r) => (r.placement = "flight")), "invalid_placement");
    expectFeedbackError(looseFeedback((r) => (r.priceArm = "p999")), "invalid_price_arm");
    expectFeedbackError(looseFeedback((r) => (r.answers = [])), "invalid_answers");
    expectFeedbackError(looseFeedback((r) => (r.answers.email = "a@b.co")), "invalid_answers");
    expectFeedbackError(looseFeedback((r) => (r.answers.items = ["lounge"])), "invalid_answers");
    expectFeedbackError(looseFeedback((r) => (r.answers.items = ["none", "forecast_alerts"])), "invalid_answers");
    expectFeedbackError(looseFeedback((r) => (r.answers.items = "walkthrough")), "invalid_answers");
    expectFeedbackError(looseFeedback((r) => (r.answers.worthIt = 5)), "invalid_answers");
    expectFeedbackError(looseFeedback((r) => {
      r.kind = "addon_dismiss";
      r.answers = { reason: "because" };
    }), "invalid_answers");
    for (const bad of [-1, 500.01, Number.NaN, "5", Infinity]) {
      expectFeedbackError(looseFeedback((r) => {
        r.kind = "pricing";
        r.answers = { tooCheap: bad };
      }), "invalid_price");
    }
    expectFeedbackError(looseFeedback((r) => {
      r.kind = "pricing";
      r.answers = { plan: "monthly" };
    }), "invalid_answers");
  });

  test("rejects a row that answers nothing", () => {
    expectFeedbackError(looseFeedback((r) => (r.answers = { items: [], worthIt: "   " })), "empty_answers");
    expectFeedbackError(looseFeedback((r) => {
      r.kind = "pricing";
      r.answers = {};
    }), "empty_answers");
  });

  test("CSV: one row per answer, answers flattened, formula-safe", () => {
    const rows: DFeedback[] = [
      feedbackFixture(1),
      { ...feedbackFixture(2), kind: "addon_dismiss", placement: "after_pick", priceArm: "p499", answers: { reason: "not_sure", anythingElse: "=sum" } },
      { ...feedbackFixture(3), kind: "pricing", answers: { tooCheap: 1, bargain: 4.5, gettingExpensive: null, tooExpensive: 30, plan: "not_sure" } },
      { ...feedbackFixture(4), kind: "general", placement: "flight", armForced: true, isTest: true, answers: { easier: "yes", moreUseful: "Seat maps please" } },
    ];
    const csv = dFeedbackToCsv(sortDFeedbackNewestFirst(rows));
    assert.equal(csv.startsWith("﻿"), true);
    const lines = csv.slice(1).split("\r\n");
    assert.deepEqual(lines[0].split(","), [...D_FEEDBACK_CSV_COLUMNS]);
    assert.equal(lines.length, 6, "header, four rows, final CRLF");
    const byKind = (kind: string) => lines.find((l) => l.split(",")[3] === kind)!.split(",");
    const col = (name: string) => D_FEEDBACK_CSV_COLUMNS.indexOf(name as (typeof D_FEEDBACK_CSV_COLUMNS)[number]);
    const join = byKind("addon_join");
    assert.equal(join[col("item_walkthrough")], "true");
    assert.equal(join[col("item_forecast_alerts")], "false");
    assert.equal(join[col("item_landed_text")], "true");
    assert.equal(join[col("price_usd")], String(ARM_PRICE_USD.p1499));
    assert.equal(join[col("dismiss_reason")], "");
    const dismiss = byKind("addon_dismiss");
    assert.equal(dismiss[col("dismiss_reason")], "not_sure");
    assert.equal(dismiss[col("anything_else")], "'=sum");
    assert.equal(dismiss[col("price_usd")], "4.99");
    const pricing = byKind("pricing");
    assert.deepEqual(
      ["price_too_cheap", "price_bargain", "price_getting_expensive", "price_too_expensive", "plan"].map((n) => pricing[col(n)]),
      ["1", "4.5", "", "30", "not_sure"],
    );
    const general = byKind("general");
    assert.equal(general[col("easier")], "yes");
    assert.equal(general[col("more_useful")], "Seat maps please");
    assert.equal(general[col("arm_forced")], "true");
    assert.equal(general[col("is_test")], "true");
  });
});

group("flight day pack: stores", () => {
  test("dFeedbackToRow flattens the columns; rowToDFeedback reads the record", () => {
    const fb = feedbackFixture();
    const row = dFeedbackToRow(fb);
    assert.deepEqual(row, {
      id: fb.id,
      created_at: fb.createdAt,
      session_id: D_SESSION,
      price_arm: "p1499",
      arm_forced: false,
      placement: "results",
      kind: "addon_join",
      answers: fb.answers,
      utm_source: "x",
      utm_medium: "y",
      utm_campaign: "z",
      is_test: false,
      record: fb,
    });
    assert.equal(dFeedbackToRow({ ...fb, utmSource: "", utmMedium: "", utmCampaign: "" }).utm_source, null);
    assert.deepEqual(rowToDFeedback({ record: JSON.stringify(fb) }), fb);
  });

  test("file store: d_feedback.json next to the responses file, upsert by id keeps createdAt, newest first", async () => {
    const store = createFileStore(join(tempDir, "dfeedback", "responses.json"));
    assert.equal(store.dFeedbackPath, join(tempDir, "dfeedback", D_FEEDBACK_FILE));
    assert.deepEqual(await store.listDFeedback(), []);
    await store.upsertDFeedback(feedbackFixture(1));
    await store.upsertDFeedback(feedbackFixture(2));
    await store.upsertDFeedback({ ...feedbackFixture(1), createdAt: "2026-11-18T19:00:00.000Z", answers: { items: ["none"], worthIt: "" } });
    const list = await store.listDFeedback();
    assert.deepEqual(list.map((r) => r.id), [feedbackFixture(2).id, feedbackFixture(1).id]);
    assert.equal(list[1].createdAt, feedbackFixture(1).createdAt, "original createdAt kept");
    assert.deepEqual((list[1].answers as { items: string[] }).items, ["none"]);
    assert.deepEqual(await store.listSignups(), [], "sign-ups are separate");
    assert.deepEqual((await readdir(join(tempDir, "dfeedback"))).sort(), [D_FEEDBACK_FILE]);
  });
});

// ── Flights: validation (docs/REAL_DATA.md, step 1) ─────────────────────────

/** A fixed server day for the validation tests: local noon, so the calendar day is unambiguous. */
const SERVER_TODAY = new Date(2026, 10, 4, 12, 0, 0);
const TODAY_ISO = toISODate(SERVER_TODAY);

group("flights: validation", () => {
  test("accepts catalogue codes with a date from yesterday to a day past 330 days ahead", () => {
    // One day either side of the window: a traveller west of the server is still on yesterday, one east is already on tomorrow.
    for (const date of [addDays(TODAY_ISO, -1), TODAY_ISO, addDays(TODAY_ISO, 330), addDays(TODAY_ISO, 331)]) {
      assert.deepEqual(validateDayQuery({ from: "JFK", to: "LAX", date }, SERVER_TODAY), { ok: true, query: { from: "JFK", to: "LAX", date } });
    }
  });

  test("rejects a date outside that window", () => {
    for (const date of [addDays(TODAY_ISO, -2), addDays(TODAY_ISO, 332), "2020-01-01"]) {
      assert.deepEqual(validateDayQuery({ from: "JFK", to: "LAX", date }, SERVER_TODAY), { ok: false, error: "date_out_of_range" });
    }
  });

  test("rejects malformed or unknown airports and dates with one short code each", () => {
    const expect = (raw: { from?: string; to?: string; date?: string }, error: string) =>
      assert.deepEqual(validateDayQuery(raw, SERVER_TODAY), { ok: false, error }, JSON.stringify(raw));
    expect({ to: "LAX", date: TODAY_ISO }, "invalid_from");
    expect({ from: "jfk", to: "LAX", date: TODAY_ISO }, "invalid_from");
    expect({ from: "JFKX", to: "LAX", date: TODAY_ISO }, "invalid_from");
    expect({ from: "ZZZ", to: "LAX", date: TODAY_ISO }, "unknown_from");
    expect({ from: "JFK", date: TODAY_ISO }, "invalid_to");
    expect({ from: "JFK", to: "LAX ", date: TODAY_ISO }, "invalid_to");
    expect({ from: "JFK", to: "QQQ", date: TODAY_ISO }, "unknown_to");
    expect({ from: "JFK", to: "JFK", date: TODAY_ISO }, "same_airport");
    expect({ from: "JFK", to: "LAX" }, "invalid_date");
    expect({ from: "JFK", to: "LAX", date: "2026-2-3" }, "invalid_date");
    expect({ from: "JFK", to: "LAX", date: "2026-02-30" }, "invalid_date");
    expect({ from: "JFK", to: "LAX", date: "26/11/2026" }, "invalid_date");
  });
});

// ── Flights: providers ──────────────────────────────────────────────────────

const FETCHED_MS = Date.UTC(2026, 10, 4, 12, 0, 0);
const FETCHED_AT = new Date(FETCHED_MS).toISOString();
const FIXTURE_DAY = "2026-11-26";
const JFK_LAX = { from: "JFK", to: "LAX", date: FIXTURE_DAY };
const clockAt = (ms: number) => () => ms;

/** JFK → LAX on the fixture day, as the mapping should read backend/fixtures/aerodatabox/JFK-2026-11-26.json. */
function fixtureRows(): ScheduleRow[] {
  const base = { origin: "JFK", destination: "LAX", date: FIXTURE_DAY, arriveDayOffset: 0 };
  return [
    { ...base, airline: "DL", airlineName: "Delta Air Lines", number: "423", departTime: "06:00", arriveTime: "09:25", blockMin: 385, aircraft: { name: "Boeing 767-300(ER)" }, terminal: "4" },
    { ...base, airline: "B6", airlineName: "JetBlue Airways", number: "23", departTime: "07:00", arriveTime: "10:28", blockMin: 388, aircraft: { name: "Airbus A321-231" }, terminal: "5" },
    { ...base, airline: "AA", airlineName: "American Airlines", number: "1", departTime: "08:00", arriveTime: "11:30", blockMin: 390, aircraft: { name: "Airbus A321" }, terminal: "8" },
    { ...base, airline: "YX", airlineName: "Republic Airways", number: "4512", departTime: "10:15", arriveTime: "13:52", blockMin: 397, aircraft: { name: "Embraer 175" } },
    { ...base, airline: "UA", airlineName: "United Airlines", number: "1455", departTime: "21:10", arriveTime: "00:35", arriveDayOffset: 1, blockMin: 385, aircraft: { name: "Boeing 757-200" }, terminal: "7" },
  ];
}

function fixtureDay(): RouteDaySchedule {
  return { origin: "JFK", destination: "LAX", date: FIXTURE_DAY, provider: "aerodatabox", fetchedAt: FETCHED_AT, rows: fixtureRows(), served: true };
}

/** The fixture's departures, as the file lists them. */
async function fixtureDepartures(): Promise<AdbFlight[]> {
  const fids = JSON.parse(await readFile(fixtureFile(defaultFixtureDir(), "JFK", FIXTURE_DAY), "utf8")) as AdbFids;
  return fids.departures ?? [];
}

/** A listed departure at noon to LAX (the minute both windows share), with the parts a test may swap. */
function noonFlight(number: string, overrides: Partial<AdbFlight> = {}): AdbFlight {
  const departure: AdbMovement = { scheduledTime: { utc: `${FIXTURE_DAY} 17:00Z`, local: `${FIXTURE_DAY} 12:00-05:00` }, terminal: "8", quality: ["Basic"] };
  const arrival: AdbMovement = { airport: { iata: "LAX" }, scheduledTime: { utc: `${FIXTURE_DAY} 23:30Z`, local: `${FIXTURE_DAY} 15:30-08:00` }, quality: ["Basic"] };
  return {
    number,
    status: "Expected",
    codeshareStatus: "IsOperator",
    isCargo: false,
    departure,
    arrival,
    aircraft: { model: "Airbus A321" },
    airline: { name: "American Airlines", iata: "AA", icao: "AAL" },
    ...overrides,
  };
}

group("flights: providers", () => {
  test("providerName follows FLIGHT_PROVIDER, the generator by default and for anything unknown", () => {
    assert.equal(providerName({}), "generator");
    assert.equal(providerName({ FLIGHT_PROVIDER: "aerodatabox" }), "aerodatabox");
    assert.equal(providerName({ FLIGHT_PROVIDER: " Fixture " }), "fixture");
    assert.equal(providerName({ FLIGHT_PROVIDER: "nope" }), "generator");
  });

  test("currentProvider: each name; AeroDataBox without a key fails as a provider rather than falling back", async () => {
    assert.equal(currentProvider({}).name, "generator");
    assert.equal(currentProvider({ FLIGHT_PROVIDER: "fixture" }).name, "fixture");
    assert.equal(currentProvider({ FLIGHT_PROVIDER: "aerodatabox", AERODATABOX_API_KEY: "k" }).name, "aerodatabox");
    const keyless = currentProvider({ FLIGHT_PROVIDER: "aerodatabox" });
    assert.equal(keyless.name, "aerodatabox");
    await assert.rejects(keyless.fetchDay("JFK", "LAX", FIXTURE_DAY), (err: unknown) => err instanceof ProviderError && /AERODATABOX_API_KEY/.test(err.message));
  });

  test("the generator provider is generatedSchedule with the clock as fetchedAt", async () => {
    const schedule = await createGeneratorProvider(clockAt(FETCHED_MS)).fetchDay("JFK", "LAX", FIXTURE_DAY);
    assert.deepEqual(schedule, generatedSchedule({ origin: "JFK", destination: "LAX", date: FIXTURE_DAY }, FETCHED_AT));
    assert.equal(schedule.provider, "generator");
    assert.equal(schedule.served, true);
    assert.ok(schedule.rows.length > 0);
  });

  test("the fixture provider maps JFK → LAX: local times, the overnight offset, block minutes, terminals; the codeshare, the cargo flight and the other destination left out", async () => {
    const provider = createFixtureProvider(defaultFixtureDir(), clockAt(FETCHED_MS));
    assert.equal(provider.name, "fixture");
    const schedule = await provider.fetchDay("JFK", "LAX", FIXTURE_DAY);
    assert.deepEqual(schedule, fixtureDay());
    const numbers = schedule.rows.map((r) => `${r.airline} ${r.number}`);
    for (const left of ["VS 4423", "5Y 741", "B6 615"]) assert.equal(numbers.includes(left), false, `${left} is not shown`);
    assert.equal((await fixtureDepartures()).length, 8, "the fixture lists eight departures");
  });

  test("the fixture's other destination is its own day; a destination nobody flies has no rows and an unknown served", async () => {
    const provider = createFixtureProvider(defaultFixtureDir(), clockAt(FETCHED_MS));
    const sfo = await provider.fetchDay("JFK", "SFO", FIXTURE_DAY);
    assert.deepEqual(sfo.rows, [
      { airline: "B6", airlineName: "JetBlue Airways", number: "615", origin: "JFK", destination: "SFO", date: FIXTURE_DAY, departTime: "08:40", arriveTime: "12:17", arriveDayOffset: 0, blockMin: 397, aircraft: { name: "Airbus A321-231" }, terminal: "5" },
    ]);
    assert.equal(sfo.served, true);
    const bos = await provider.fetchDay("JFK", "BOS", FIXTURE_DAY);
    assert.deepEqual(bos, { origin: "JFK", destination: "BOS", date: FIXTURE_DAY, provider: "aerodatabox", fetchedAt: FETCHED_AT, rows: [], served: null });
  });

  test("a day without a fixture is a provider failure", async () => {
    const provider = createFixtureProvider(defaultFixtureDir());
    await assert.rejects(provider.fetchDay("JFK", "LAX", "2026-11-27"), (err: unknown) => err instanceof ProviderError && /no fixture for JFK on 2026-11-27/.test(err.message));
    await assert.rejects(createFixtureProvider(join(tempDir, "nowhere")).fetchDay("JFK", "LAX", FIXTURE_DAY), ProviderError);
  });

  test("the mapped day builds version D's options through the shared path, the regional carrier on its fallback profile", () => {
    const results = optionsFromSchedule(fixtureDay());
    assert.deepEqual(results.options.map((o) => o.key), ["DL423", "B623", "AA1", "YX4512", "UA1455"]);
    const regional = results.options[3].flight;
    assert.equal(regional.airline.name, "Republic Airways");
    assert.equal(regional.flightNumber, "YX 4512");
    const overnight = results.options[4].flight;
    assert.equal(overnight.departTime, "21:10");
    assert.equal(overnight.arriveTime, "00:35");
    assert.equal(overnight.arriveDayOffset, 1);
    assert.equal(overnight.blockMin, 385);
    assert.equal(overnight.terminal, "7");
  });

  test("parseAdbTime reads AeroDataBox's forms and the ISO one; the instant follows the offset", () => {
    assert.deepEqual(parseAdbTime("2026-11-26 06:00-05:00"), { date: "2026-11-26", time: "06:00", ms: Date.UTC(2026, 10, 26, 11, 0) });
    assert.deepEqual(parseAdbTime("2026-11-26 11:00Z"), { date: "2026-11-26", time: "11:00", ms: Date.UTC(2026, 10, 26, 11, 0) });
    assert.deepEqual(parseAdbTime("2026-11-27T00:35:00+05:30"), { date: "2026-11-27", time: "00:35", ms: Date.UTC(2026, 10, 26, 19, 5) });
    assert.deepEqual(parseAdbTime(" 2026-11-26 06:00 "), { date: "2026-11-26", time: "06:00", ms: null });
    for (const bad of [undefined, null, "", "06:00", "2026-11-26", "2026-11-26 25:00Z", "yesterday"]) assert.equal(parseAdbTime(bad), null, String(bad));
  });

  test("splitFlightNumber: the airline's IATA code wins; the digits as published", () => {
    assert.deepEqual(splitFlightNumber("DL 423", "DL"), { airline: "DL", number: "423" });
    assert.deepEqual(splitFlightNumber("DL1423"), { airline: "DL", number: "1423" });
    assert.deepEqual(splitFlightNumber("5Y 741", "5Y"), { airline: "5Y", number: "741" });
    assert.deepEqual(splitFlightNumber("5y741", null), { airline: "5Y", number: "741" });
    assert.deepEqual(splitFlightNumber("GTI 741", "5Y"), { airline: "5Y", number: "741" });
    assert.deepEqual(splitFlightNumber("GTI 741"), { airline: "GTI", number: "741" });
    assert.deepEqual(splitFlightNumber("423", "DL"), { airline: "DL", number: "423" });
    assert.deepEqual(splitFlightNumber("423"), { airline: "", number: "423" });
    assert.deepEqual(splitFlightNumber("???"), { airline: "", number: "" });
  });

  test("scheduleFromFids: pages merge, a flight on the shared minute is listed once, a 204 page is empty, listings missing what a row needs are left out", async () => {
    const all = await fixtureDepartures();
    const morning = all.filter((f) => (f.departure?.scheduledTime?.local ?? "") < `${FIXTURE_DAY} 12:00`);
    const evening = all.filter((f) => !morning.includes(f));
    const pages = [{ departures: [...morning, noonFlight("AA 171")] }, { departures: [noonFlight("AA 171"), ...evening] }];
    const expected = fixtureRows();
    expected.splice(4, 0, {
      airline: "AA", airlineName: "American Airlines", number: "171", origin: "JFK", destination: "LAX", date: FIXTURE_DAY,
      departTime: "12:00", arriveTime: "15:30", arriveDayOffset: 0, blockMin: 390, aircraft: { name: "Airbus A321" }, terminal: "8",
    });
    assert.deepEqual(scheduleFromFids("JFK", "LAX", FIXTURE_DAY, pages, FETCHED_AT).rows, expected);
    assert.deepEqual(scheduleFromFids("JFK", "LAX", FIXTURE_DAY, [null, null], FETCHED_AT), {
      origin: "JFK", destination: "LAX", date: FIXTURE_DAY, provider: "aerodatabox", fetchedAt: FETCHED_AT, rows: [], served: null,
    });
    const base = noonFlight("AA 172");
    const unusable: AdbFlight[] = [
      noonFlight("AA 172", { departure: { ...base.departure, scheduledTime: null } }),
      noonFlight("AA 173", { arrival: { ...base.arrival, scheduledTime: { local: `${FIXTURE_DAY} 15:30` } } }),
      noonFlight("AA 174", { departure: undefined, arrival: undefined, movement: base.arrival }),
      noonFlight("AA 175", { departure: { ...base.departure, scheduledTime: { utc: "2026-11-27 17:00Z", local: "2026-11-27 12:00-05:00" } } }),
      noonFlight("AA 176", { arrival: { ...base.arrival, scheduledTime: { utc: `${FIXTURE_DAY} 16:00Z`, local: `${FIXTURE_DAY} 08:00-08:00` } } }),
      noonFlight("AA 177", { arrival: { ...base.arrival, airport: { iata: "SFO" } } }),
      noonFlight("", { airline: null }),
      noonFlight("AA 178", { codeshareStatus: "IsCodeshared" }),
      noonFlight("AA 179", { isCargo: true }),
    ];
    assert.deepEqual(scheduleFromFids("JFK", "LAX", FIXTURE_DAY, [{ departures: unusable }], FETCHED_AT).rows, []);
    const noModel = scheduleFromFids("JFK", "LAX", FIXTURE_DAY, [{ departures: [noonFlight("AA 180", { aircraft: null, departure: { ...base.departure, terminal: null } })] }], FETCHED_AT);
    assert.deepEqual(noModel.rows[0].aircraft, {});
    assert.equal("terminal" in noModel.rows[0], false);
  });
});

// ── Flights: AeroDataBox adapter (no network: a fetch double) ───────────────

const API_KEY = "test-key-0123456789abcdef";

interface FetchCall {
  url: string;
  headers: Record<string, string>;
}

/** A fetch double answering from a queue in the order asked, recording each request. */
function fetchDouble(answers: Array<() => Response>) {
  const calls: FetchCall[] = [];
  const queue = [...answers];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), headers: { ...((init?.headers as Record<string, string> | undefined) ?? {}) } });
    const next = queue.shift();
    if (!next) throw new Error("fetch double: nothing left to answer");
    return next();
  };
  return { calls, fetchImpl };
}

const answer = (status: number, body?: unknown, headers?: Record<string, string>) => () =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers });

/** The fixture split into the two windows the adapter asks for. */
async function fixturePages(): Promise<[AdbFids, AdbFids]> {
  const all = await fixtureDepartures();
  const morning = all.filter((f) => (f.departure?.scheduledTime?.local ?? "") < `${FIXTURE_DAY} 12:00`);
  return [{ departures: morning }, { departures: all.filter((f) => !morning.includes(f)) }];
}

/** A provider over the double, with a sleep spy instead of waiting. */
function adapter(answers: Array<() => Response>, host: "rapidapi" | "direct" = "rapidapi") {
  const { calls, fetchImpl } = fetchDouble(answers);
  const sleeps: number[] = [];
  const provider = createAeroDataBoxProvider(
    { apiKey: API_KEY, host },
    {
      fetch: fetchImpl,
      now: clockAt(FETCHED_MS),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
  return { provider, calls, sleeps };
}

group("flights: aerodatabox adapter", () => {
  test("fidsUrls: the two windows of the local day, departures with their leg, operators and passengers only", () => {
    const query = "direction=Departure&withLeg=true&withCodeshared=false&withCargo=false&withPrivate=false&withCancelled=false";
    assert.deepEqual(fidsUrls("rapidapi", "JFK", FIXTURE_DAY), [
      `https://aerodatabox.p.rapidapi.com/flights/airports/iata/JFK/2026-11-26T00:00/2026-11-26T12:00?${query}`,
      `https://aerodatabox.p.rapidapi.com/flights/airports/iata/JFK/2026-11-26T12:00/2026-11-26T23:59?${query}`,
    ]);
    assert.equal(fidsUrls("direct", "JFK", FIXTURE_DAY)[0].startsWith("https://api.aerodatabox.com/flights/airports/iata/JFK/"), true);
  });

  test("fidsHeaders and aeroDataBoxConfig: the key goes where each host expects it, rapidapi by default", () => {
    assert.deepEqual(fidsHeaders({ apiKey: API_KEY, host: "rapidapi" }), { Accept: "application/json", "x-rapidapi-key": API_KEY, "x-rapidapi-host": "aerodatabox.p.rapidapi.com" });
    assert.deepEqual(fidsHeaders({ apiKey: API_KEY, host: "direct" }), { Accept: "application/json", "X-Api-Key": API_KEY });
    assert.equal(aeroDataBoxConfig({}), null);
    assert.equal(aeroDataBoxConfig({ AERODATABOX_API_KEY: "  " }), null);
    assert.deepEqual(aeroDataBoxConfig({ AERODATABOX_API_KEY: ` ${API_KEY} ` }), { apiKey: API_KEY, host: "rapidapi" });
    assert.deepEqual(aeroDataBoxConfig({ AERODATABOX_API_KEY: API_KEY, AERODATABOX_HOST: "Direct" }), { apiKey: API_KEY, host: "direct" });
    assert.deepEqual(aeroDataBoxConfig({ AERODATABOX_API_KEY: API_KEY, AERODATABOX_HOST: "other" }), { apiKey: API_KEY, host: "rapidapi" });
  });

  test("a day: both windows fetched with the key in the headers only, the pages mapped like the fixture", async () => {
    const [morning, evening] = await fixturePages();
    const { provider, calls, sleeps } = adapter([answer(200, morning), answer(200, evening)]);
    assert.equal(provider.name, "aerodatabox");
    assert.deepEqual(await provider.fetchDay("JFK", "LAX", FIXTURE_DAY), fixtureDay());
    assert.deepEqual(calls.map((c) => c.url), fidsUrls("rapidapi", "JFK", FIXTURE_DAY));
    for (const call of calls) {
      assert.equal(call.headers["x-rapidapi-key"], API_KEY);
      assert.equal(call.headers["x-rapidapi-host"], "aerodatabox.p.rapidapi.com");
      assert.equal(call.url.includes(API_KEY), false, "the key is never in the URL");
    }
    assert.deepEqual(sleeps, []);
  });

  test("the direct gateway: X-Api-Key, no RapidAPI headers", async () => {
    const { provider, calls } = adapter([answer(204), answer(204)], "direct");
    await provider.fetchDay("JFK", "LAX", FIXTURE_DAY);
    assert.deepEqual(calls.map((c) => c.headers), [{ Accept: "application/json", "X-Api-Key": API_KEY }, { Accept: "application/json", "X-Api-Key": API_KEY }]);
    assert.equal(calls[0].url.startsWith("https://api.aerodatabox.com/"), true);
  });

  test("204 on both windows is a day with no rows", async () => {
    const { provider } = adapter([answer(204), answer(204)]);
    assert.deepEqual(await provider.fetchDay("JFK", "LAX", FIXTURE_DAY), {
      origin: "JFK", destination: "LAX", date: FIXTURE_DAY, provider: "aerodatabox", fetchedAt: FETCHED_AT, rows: [], served: null,
    });
  });

  test("a 429 is retried once after Retry-After: capped at 5 s, 1 s when it says nothing", async () => {
    const [morning, evening] = await fixturePages();
    // The windows are asked together: the first answer is the first window's 429, the second the other window's page, the third the retry.
    let run = adapter([answer(429, undefined, { "retry-after": "2" }), answer(200, evening), answer(200, morning)]);
    assert.deepEqual(await run.provider.fetchDay("JFK", "LAX", FIXTURE_DAY), fixtureDay());
    assert.deepEqual(run.sleeps, [2000]);
    assert.equal(run.calls.length, 3);
    assert.equal(run.calls[2].url, run.calls[0].url, "the same window again");
    run = adapter([answer(429, undefined, { "retry-after": "30" }), answer(204), answer(204)]);
    await run.provider.fetchDay("JFK", "LAX", FIXTURE_DAY);
    assert.deepEqual(run.sleeps, [5000]);
    run = adapter([answer(429), answer(204), answer(204)]);
    await run.provider.fetchDay("JFK", "LAX", FIXTURE_DAY);
    assert.deepEqual(run.sleeps, [1000]);
  });

  test("retryAfterMs: seconds, an HTTP date, nothing, nonsense", () => {
    assert.equal(retryAfterMs(null, FETCHED_MS), 1000);
    assert.equal(retryAfterMs("", FETCHED_MS), 1000);
    assert.equal(retryAfterMs("3", FETCHED_MS), 3000);
    assert.equal(retryAfterMs("0", FETCHED_MS), 0);
    assert.equal(retryAfterMs("120", FETCHED_MS), 5000);
    assert.equal(retryAfterMs(new Date(FETCHED_MS + 2500).toUTCString(), FETCHED_MS), 2000);
    assert.equal(retryAfterMs(new Date(FETCHED_MS - 60_000).toUTCString(), FETCHED_MS), 0);
    assert.equal(retryAfterMs("soon", FETCHED_MS), 1000);
  });

  test("a second 429 is a provider failure", async () => {
    const { provider, sleeps } = adapter([answer(429, undefined, { "retry-after": "1" }), answer(204), answer(429)]);
    await assert.rejects(provider.fetchDay("JFK", "LAX", FIXTURE_DAY), (err: unknown) => err instanceof ProviderError && err.status === 429);
    assert.deepEqual(sleeps, [1000]);
  });

  test("a status other than 200 or 204 is a provider failure whose message never shows the key", async () => {
    const { provider } = adapter([answer(401, { message: `Invalid key ${API_KEY}` }), answer(204)]);
    await assert.rejects(provider.fetchDay("JFK", "LAX", FIXTURE_DAY), (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.status, 401);
      assert.match(err.message, /^AeroDataBox answered 401: Invalid key \[redacted\]$/);
      assert.equal(err.message.includes(API_KEY), false);
      return true;
    });
    const empty = adapter([answer(200), answer(204)]);
    await assert.rejects(empty.provider.fetchDay("JFK", "LAX", FIXTURE_DAY), /not JSON/);
  });

  test("a network error, or no answer within the timeout, is a provider failure", async () => {
    const down = adapter([
      () => {
        throw new Error("ECONNRESET");
      },
      answer(204),
    ]);
    await assert.rejects(down.provider.fetchDay("JFK", "LAX", FIXTURE_DAY), (err: unknown) => err instanceof ProviderError && /ECONNRESET/.test(err.message));
    const sleeps: number[] = [];
    const silent = createAeroDataBoxProvider(
      { apiKey: API_KEY, host: "rapidapi" },
      {
        timeoutMs: 20,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        fetch: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
          }),
      },
    );
    await assert.rejects(silent.fetchDay("JFK", "LAX", FIXTURE_DAY), (err: unknown) => err instanceof ProviderError && /no answer within 0.02 s/.test(err.message));
    assert.deepEqual(sleeps, []);
  });
});

// ── Flights: cache ──────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/** A provider double answering the day asked for (or failing), counting calls. */
function providerDouble(answer: (to: string) => RouteDaySchedule | Error): ScheduleProvider & { calls: number } {
  const double = {
    name: "generator" as const,
    calls: 0,
    async fetchDay(_from: string, to: string) {
      double.calls += 1;
      const out = answer(to);
      if (out instanceof Error) throw out;
      return out;
    },
  };
  return double;
}

/** The generator's day from JFK, fetched at `ms`. */
const dayAt = (ms: number, to = "LAX") => generatedSchedule({ origin: "JFK", destination: to, date: FIXTURE_DAY }, new Date(ms).toISOString());

/** A cache over a memory store, a movable clock and a provider that answers the day at the clock (or fails on request). */
function cacheRig(options: { durable?: boolean; capacity?: number } = {}) {
  const state = { clock: FETCHED_MS, failing: false };
  const store = createMemoryRouteDayStore();
  const warnings: string[] = [];
  const provider = providerDouble((to) => (state.failing ? new ProviderError("the provider is away") : dayAt(state.clock, to)));
  const cache = new RouteDayCache({
    store: options.durable === false ? undefined : () => store,
    now: () => state.clock,
    capacity: options.capacity,
    warn: (message) => warnings.push(message),
  });
  return { state, store, warnings, provider, cache };
}

group("flights: cache", () => {
  test("a miss asks the provider and keeps the day in memory and in the store; a hit asks nobody", async () => {
    const { state, store, warnings, provider, cache } = cacheRig();
    const first = await cache.get(JFK_LAX, provider);
    assert.equal(first.cached, false);
    assert.equal(provider.calls, 1);
    assert.deepEqual(first.schedule, dayAt(FETCHED_MS));
    assert.deepEqual(await store.getRouteDay("JFK-LAX", FIXTURE_DAY, "generator"), {
      route: "JFK-LAX",
      date: FIXTURE_DAY,
      provider: "generator",
      fetchedAt: FETCHED_AT,
      expiresAt: new Date(FETCHED_MS + ROUTE_DAY_TTL_MS).toISOString(),
      payload: first.schedule,
    });
    assert.equal(cache.size, 1);
    state.clock += 60_000;
    const second = await cache.get(JFK_LAX, provider);
    assert.equal(second.cached, true);
    assert.deepEqual(second.schedule, first.schedule);
    assert.equal(provider.calls, 1);
    // Another process over the same store: a hit from the durable layer.
    const other = new RouteDayCache({ store: () => store, now: () => state.clock, warn: (m) => warnings.push(m) });
    const third = await other.get(JFK_LAX, provider);
    assert.equal(third.cached, true);
    assert.deepEqual(third.schedule, first.schedule);
    assert.equal(provider.calls, 1);
    assert.equal(other.size, 1);
    assert.deepEqual(warnings, []);
  });

  test("a paid provider is asked at most budgetPerHour times an hour; past it a stale day stands in, else the request fails with reason budget", async () => {
    const { state, store, warnings } = cacheRig();
    const paid = { name: "aerodatabox" as const, calls: 0, fetchDay: async (_from: string, to: string) => { paid.calls += 1; return dayAt(state.clock, to); } };
    const cache = new RouteDayCache({ store: () => store, now: () => state.clock, warn: (m) => warnings.push(m), budgetPerHour: () => 2 });
    // A day fetched 25 hours ago: past its TTL, well inside the 7-day ceiling.
    const staleAt = state.clock - ROUTE_DAY_TTL_MS - 60 * 60 * 1000;
    await store.putRouteDay(recordOf("JFK-BOS", FIXTURE_DAY, "aerodatabox", dayAt(staleAt, "BOS"), staleAt));
    await cache.get(JFK_LAX, paid);
    await cache.get({ ...JFK_LAX, to: "SFO" }, paid);
    assert.equal(paid.calls, 2);
    await assert.rejects(cache.get({ ...JFK_LAX, to: "MIA" }, paid), (err: unknown) => err instanceof ProviderError && err.reason === "budget");
    const stale = await cache.get({ ...JFK_LAX, to: "BOS" }, paid);
    assert.equal(stale.cached, true);
    assert.equal(stale.schedule.destination, "BOS");
    assert.equal(paid.calls, 2);
    assert.ok(warnings.some((m) => m.includes("budget")));
    assert.equal((await cache.get(JFK_LAX, paid)).cached, true, "a fresh day keeps answering");
    // The hour rolls on and the provider may be asked again.
    state.clock += 60 * 60 * 1000 + 1;
    await cache.get({ ...JFK_LAX, to: "MIA" }, paid);
    assert.equal(paid.calls, 3);
    // The generator is never counted.
    const { provider: free, cache: freeCache } = cacheRig();
    for (const to of ["SFO", "BOS", "MIA"]) await freeCache.get({ ...JFK_LAX, to }, free);
    assert.equal(free.calls, 3);
  });

  test("the key is the route, the date and the provider", async () => {
    const { provider, cache } = cacheRig();
    await cache.get(JFK_LAX, provider);
    await cache.get({ ...JFK_LAX, to: "SFO" }, provider);
    await cache.get({ ...JFK_LAX, date: addDays(FIXTURE_DAY, 1) }, provider);
    await cache.get(JFK_LAX, { ...provider, name: "fixture" });
    assert.equal(provider.calls, 4);
    assert.equal((await cache.get(JFK_LAX, provider)).cached, true);
    assert.equal(provider.calls, 4);
  });

  test("after 24 hours the provider is asked again and the record overwritten", async () => {
    const { state, store, provider, cache } = cacheRig();
    await cache.get(JFK_LAX, provider);
    state.clock = FETCHED_MS + ROUTE_DAY_TTL_MS - 1000;
    assert.equal((await cache.get(JFK_LAX, provider)).cached, true, "just inside the TTL");
    state.clock = FETCHED_MS + ROUTE_DAY_TTL_MS + 1000;
    const refreshed = await cache.get(JFK_LAX, provider);
    assert.equal(refreshed.cached, false);
    assert.equal(provider.calls, 2);
    assert.equal(refreshed.schedule.fetchedAt, new Date(state.clock).toISOString());
    const stored = await store.getRouteDay("JFK-LAX", FIXTURE_DAY, "generator");
    assert.equal(stored?.fetchedAt, refreshed.schedule.fetchedAt);
    assert.equal(stored?.expiresAt, new Date(state.clock + ROUTE_DAY_TTL_MS).toISOString());
    assert.equal(store.size, 1);
  });

  test("a stale day within 7 days stands in when the provider fails, from memory or from the store", async () => {
    const { state, store, warnings, provider, cache } = cacheRig();
    const first = await cache.get(JFK_LAX, provider);
    state.clock = FETCHED_MS + 2 * DAY_MS;
    state.failing = true;
    const stale = await cache.get(JFK_LAX, provider);
    assert.equal(stale.cached, true);
    assert.deepEqual(stale.schedule, first.schedule);
    assert.equal(provider.calls, 2, "the provider was asked first");
    assert.deepEqual(warnings, [`route-day cache: generator failed (the provider is away); JFK-LAX ${FIXTURE_DAY} served as fetched ${FETCHED_AT}`]);
    const other = new RouteDayCache({ store: () => store, now: () => state.clock, warn: (m) => warnings.push(m) });
    const fromStore = await other.get(JFK_LAX, provider);
    assert.equal(fromStore.cached, true);
    assert.deepEqual(fromStore.schedule, first.schedule);
    assert.equal(provider.calls, 3);
  });

  test("nothing older than 7 days is served, even when the provider fails; it is replaced once the provider answers", async () => {
    const { state, store, provider, cache } = cacheRig();
    await cache.get(JFK_LAX, provider);
    state.clock = FETCHED_MS + ROUTE_DAY_MAX_AGE_MS + 1000;
    state.failing = true;
    await assert.rejects(cache.get(JFK_LAX, provider), (err: unknown) => err instanceof ProviderError && err.message === "the provider is away");
    assert.equal(cache.size, 0, "the old day is gone from memory");
    const other = new RouteDayCache({ store: () => store, now: () => state.clock, warn: () => undefined });
    await assert.rejects(other.get(JFK_LAX, provider), ProviderError);
    state.failing = false;
    const fresh = await cache.get(JFK_LAX, provider);
    assert.equal(fresh.cached, false);
    assert.equal(fresh.schedule.fetchedAt, new Date(state.clock).toISOString());
    assert.equal((await store.getRouteDay("JFK-LAX", FIXTURE_DAY, "generator"))?.fetchedAt, fresh.schedule.fetchedAt);
  });

  test("a storage failure is noted and the provider asked; the answer still comes", async () => {
    const warnings: string[] = [];
    const broken: RouteDayStore = {
      getRouteDay: async () => {
        throw new Error("db away");
      },
      putRouteDay: async () => {
        throw new Error("db away");
      },
    };
    const provider = providerDouble(() => dayAt(FETCHED_MS));
    const cache = new RouteDayCache({ store: () => broken, now: clockAt(FETCHED_MS), warn: (m) => warnings.push(m) });
    const result = await cache.get(JFK_LAX, provider);
    assert.equal(result.cached, false);
    assert.equal(provider.calls, 1);
    assert.deepEqual(warnings, ["route-day cache: read failed, asking the provider (db away)", "route-day cache: write failed (db away)"]);
    assert.equal((await cache.get(JFK_LAX, provider)).cached, true, "memory still answers");
    assert.equal(provider.calls, 1);
  });

  test("requests for one route-day in flight share a fetch", async () => {
    const { provider, cache } = cacheRig();
    const [a, b, c] = await Promise.all([cache.get(JFK_LAX, provider), cache.get(JFK_LAX, provider), cache.get({ ...JFK_LAX, to: "SFO" }, provider)]);
    assert.equal(provider.calls, 2);
    assert.equal(a.schedule, b.schedule);
    assert.equal(c.schedule.destination, "SFO");
  });

  test("memory keeps the most recently used route-days (256 of them); without storage it works alone", async () => {
    assert.equal(MEMORY_CAPACITY, 256);
    const { provider, cache } = cacheRig({ durable: false, capacity: 2 });
    const [a, b, c] = [JFK_LAX, { ...JFK_LAX, to: "SFO" }, { ...JFK_LAX, to: "BOS" }];
    await cache.get(a, provider);
    await cache.get(b, provider);
    await cache.get(a, provider); // a is the most recently used now
    await cache.get(c, provider); // so b goes
    assert.equal(provider.calls, 3);
    assert.equal(cache.size, 2);
    assert.equal((await cache.get(a, provider)).cached, true);
    assert.equal((await cache.get(c, provider)).cached, true);
    assert.equal((await cache.get(b, provider)).cached, false);
    assert.equal(provider.calls, 4);
  });
});

// ── Supabase row mapping: route days (pure) ─────────────────────────────────

group("supabase row mapping: route days", () => {
  test("routeDayToRow / rowToRouteDay round-trip; Postgres timestamps and a JSON-string payload come back as the record", () => {
    const record = recordOf("JFK-LAX", FIXTURE_DAY, "aerodatabox", fixtureDay(), FETCHED_MS);
    const row = routeDayToRow(record);
    assert.deepEqual(row, {
      route: "JFK-LAX",
      date: FIXTURE_DAY,
      provider: "aerodatabox",
      fetched_at: FETCHED_AT,
      expires_at: new Date(FETCHED_MS + ROUTE_DAY_TTL_MS).toISOString(),
      payload: fixtureDay(),
    });
    assert.deepEqual(rowToRouteDay(row), record);
    assert.deepEqual(rowToRouteDay({ ...row, fetched_at: "2026-11-04T12:00:00+00:00", expires_at: "2026-11-05T07:00:00-05:00", payload: JSON.stringify(row.payload) }), record);
    assert.throws(() => rowToRouteDay({ ...row, payload: null }), /payload/);
    assert.throws(() => rowToRouteDay({ ...row, route: 5 }), /route/);
    assert.throws(() => rowToRouteDay(null), /not an object/);
  });
});

// ── File store: route days ──────────────────────────────────────────────────

group("file store: route days", () => {
  test("keeps route-days in route_days.json next to the data file; anything fetched over 7 days ago is dropped on sight", async () => {
    const store = createFileStore(join(tempDir, "days", "responses.json"));
    assert.equal(store.routeDaysPath, join(tempDir, "days", ROUTE_DAYS_FILE));
    assert.equal(await store.getRouteDay("JFK-LAX", FIXTURE_DAY, "generator"), null);
    const now = Date.now();
    const old = recordOf("JFK-SFO", FIXTURE_DAY, "generator", dayAt(now - ROUTE_DAY_MAX_AGE_MS - 60_000, "SFO"), now);
    const fresh = recordOf("JFK-LAX", FIXTURE_DAY, "generator", dayAt(now), now);
    await store.putRouteDay(old);
    assert.equal(await store.getRouteDay("JFK-SFO", FIXTURE_DAY, "generator"), null, "over the ceiling: dropped on sight");
    assert.deepEqual(Object.keys(JSON.parse(await readFile(store.routeDaysPath, "utf8"))), [], "and gone from the file");
    await store.putRouteDay(old);
    await store.putRouteDay(fresh);
    assert.deepEqual(await store.getRouteDay("JFK-LAX", FIXTURE_DAY, "generator"), fresh);
    assert.equal(await store.getRouteDay("JFK-SFO", FIXTURE_DAY, "generator"), null, "dropped by the next write too");
    assert.equal(await store.getRouteDay("JFK-LAX", FIXTURE_DAY, "fixture"), null, "another provider is another key");
    const raw = JSON.parse(await readFile(store.routeDaysPath, "utf8"));
    assert.deepEqual(Object.keys(raw), [`JFK-LAX|${FIXTURE_DAY}|generator`]);
    assert.deepEqual(await store.list(), [], "the responses file is separate");
  });
});

// ── Routes ──────────────────────────────────────────────────────────────────

type App = typeof import("../src/app").app;
let app: App;
const ADMIN_KEY = "test-admin-key-123";
/** Lower than the default so the test stays quick; set through the environment like a host would. */
const RATE_LIMIT = 30;

async function post(body: string, headers: Record<string, string> = {}) {
  return app.request("/responses", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

async function json(res: Response): Promise<Loose> {
  return (await res.json()) as Loose;
}

group("routes", () => {
  test("GET /health reports file storage", async () => {
    const res = await app.request("/health");
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { ok: true, storage: "file" });
  });

  test("POST a valid record → 200 with storage file and no-store caching", async () => {
    const res = await post(JSON.stringify(fixture()));
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { ok: true, storage: "file" });
    assert.equal(res.headers.get("cache-control"), "no-store");
  });

  test("POST as text/plain (sendBeacon) → 200", async () => {
    const res = await post(JSON.stringify({ ...fixture(), seq: 8 }), { "content-type": "text/plain" });
    assert.equal(res.status, 200);
  });

  test("POST garbage → 400 with a short error code", async () => {
    let res = await post("{not json");
    assert.equal(res.status, 400);
    assert.equal((await json(res)).error, "invalid_json");
    res = await post("");
    assert.equal(res.status, 400);
    res = await post(JSON.stringify({ foo: 1 }));
    assert.equal(res.status, 400);
    assert.equal((await json(res)).error, "missing_session_id");
    res = await post(JSON.stringify([1, 2, 3]));
    assert.equal(res.status, 400);
    assert.equal((await json(res)).error, "not_an_object");
    res = await post(JSON.stringify({ ...fixture(), variant: "C" }));
    assert.equal(res.status, 400);
    assert.deepEqual(await json(res), { ok: false, storage: "file", error: "invalid_variant" });
  });

  test("POST too large → 413 (declared Content-Length, and a streamed body with no Content-Length)", async () => {
    const declared = await post("{}", { "content-length": "200000" });
    assert.equal(declared.status, 413);
    assert.equal((await json(declared)).error, "too_large");
    const big = { ...fixture(), post: { ...fixture().post, stillScaredOf: "x".repeat(150_000) } };
    const actual = await post(JSON.stringify(big));
    assert.equal(actual.status, 413);
    assert.equal((await json(actual)).error, "too_large");
  });

  test("GET without a key → 401", async () => {
    let res = await app.request("/responses");
    assert.equal(res.status, 401);
    assert.deepEqual(await json(res), { ok: false, storage: "file", responses: [], error: "unauthorized" });
    res = await app.request("/responses?key=wrong");
    assert.equal(res.status, 401);
    res = await app.request("/responses", { headers: { "x-admin-key": "" } });
    assert.equal(res.status, 401);
  });

  test("GET with ?key= and with x-admin-key → 200 with the stored record", async () => {
    const byQuery = await app.request(`/responses?key=${ADMIN_KEY}`);
    assert.equal(byQuery.status, 200);
    const body = await json(byQuery);
    assert.equal(body.ok, true);
    assert.equal(body.storage, "file");
    assert.equal(body.responses.length, 1);
    assert.deepEqual(body.responses[0], { ...fixture(), seq: 8 });

    const byHeader = await app.request("/responses", { headers: { "x-admin-key": ADMIN_KEY } });
    assert.equal(byHeader.status, 200);
    assert.deepEqual(await json(byHeader), body);
  });

  test("a stale save through the API does not overwrite a newer one", async () => {
    const res = await post(JSON.stringify({ ...fixture(), seq: 2, step: "setup" }));
    assert.equal(res.status, 200);
    const body = await json(await app.request("/responses", { headers: { "x-admin-key": ADMIN_KEY } }));
    assert.equal(body.responses[0].seq, 8);
    assert.equal(body.responses[0].step, "debrief");
  });

  test("POST is rate limited per IP → 429 with Retry-After", async () => {
    const headers = { "x-forwarded-for": "203.0.113.9, 10.0.0.1" };
    for (let i = 0; i < RATE_LIMIT; i += 1) {
      const allowed = await post("{not json", headers);
      assert.equal(allowed.status, 400, `request ${i + 1} is still allowed`);
    }
    const limited = await post(JSON.stringify(fixture()), headers);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.deepEqual(await json(limited), { ok: false, storage: "file", error: "rate_limited" });
    const other = await post("{not json", { "x-forwarded-for": "198.51.100.7" });
    assert.equal(other.status, 400, "another IP is unaffected");
  });

});

// ── Routes: sign-ups ────────────────────────────────────────────────────────

/** A client address of its own, so these tests never share a rate-limit bucket with the ones above. */
const SIGNUP_IP = { "x-forwarded-for": "203.0.113.50" };

async function postSignup(body: string, headers: Record<string, string> = {}) {
  return app.request("/signups", {
    method: "POST",
    headers: { "content-type": "application/json", ...SIGNUP_IP, ...headers },
    body,
  });
}

group("routes: sign-ups", () => {
  test("POST a valid sign-up → 200, then GET lists it (parsed)", async () => {
    const res = await postSignup(JSON.stringify({ ...signupFixture(), id: SIGNUP_ID.toUpperCase(), email: " Sam@Example.com ", extra: 1 }));
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { ok: true, storage: "file" });
    assert.equal(res.headers.get("cache-control"), "no-store");

    const list = await app.request(`/signups?key=${ADMIN_KEY}`);
    assert.equal(list.status, 200);
    const body = await json(list);
    assert.equal(body.ok, true);
    assert.equal(body.storage, "file");
    assert.deepEqual(body.signups, [signupFixture()]);
    const byHeader = await app.request("/signups", { headers: { "x-admin-key": ADMIN_KEY } });
    assert.deepEqual(await json(byHeader), body);
  });

  test("POST as text/plain → 200; a repeat from the same email keeps the first createdAt", async () => {
    const repeat = { ...signupFixture(), id: session(31), createdAt: "2026-10-22T08:00:00.000Z", firstName: "Samuel", interview: false };
    const res = await postSignup(JSON.stringify(repeat), { "content-type": "text/plain" });
    assert.equal(res.status, 200);
    const body = await json(await app.request("/signups", { headers: { "x-admin-key": ADMIN_KEY } }));
    assert.equal(body.signups.length, 1);
    assert.deepEqual(body.signups[0], { ...repeat, createdAt: signupFixture().createdAt, interview: true }, "and the earlier interview opt-in");
  });

  test("POST invalid → 400 with a short error code, nothing stored", async () => {
    let res = await postSignup("{not json");
    assert.equal(res.status, 400);
    assert.equal((await json(res)).error, "invalid_json");
    res = await postSignup(JSON.stringify([1]));
    assert.equal(res.status, 400);
    assert.equal((await json(res)).error, "invalid_body");
    res = await postSignup(JSON.stringify({ ...signupFixture(), email: "not an email" }));
    assert.equal(res.status, 400);
    assert.deepEqual(await json(res), { ok: false, storage: "file", error: "invalid_email" });
    res = await postSignup(JSON.stringify({ ...signupFixture(), source: "newsletter" }));
    assert.equal(res.status, 400);
    assert.equal((await json(res)).error, "invalid_source");
    const body = await json(await app.request("/signups", { headers: { "x-admin-key": ADMIN_KEY } }));
    assert.equal(body.signups.length, 1);
  });

  test("POST too large → 413 (declared Content-Length, and a streamed body)", async () => {
    const declared = await postSignup("{}", { "content-length": "20000" });
    assert.equal(declared.status, 413);
    assert.equal((await json(declared)).error, "too_large");
    const actual = await postSignup(JSON.stringify({ ...signupFixture(), context: "x".repeat(12_000) }));
    assert.equal(actual.status, 413);
    assert.equal((await json(actual)).error, "too_large");
  });

  test("GET without a key → 401", async () => {
    let res = await app.request("/signups");
    assert.equal(res.status, 401);
    assert.deepEqual(await json(res), { ok: false, storage: "file", signups: [], error: "unauthorized" });
    res = await app.request("/signups?key=wrong");
    assert.equal(res.status, 401);
  });

  test("the rate limit is shared with /responses", async () => {
    // 203.0.113.9 used up its minute in the /responses tests above.
    const limited = await postSignup(JSON.stringify(signupFixture()), { "x-forwarded-for": "203.0.113.9" });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.deepEqual(await json(limited), { ok: false, storage: "file", error: "rate_limited" });
  });
});

// ── Routes: Flight Day Pack ─────────────────────────────────────────────────

/** Its own client address again, so its rate-limit bucket is separate. */
const FEEDBACK_IP = { "x-forwarded-for": "203.0.113.70" };

async function postFeedback(body: string, headers: Record<string, string> = {}) {
  return app.request("/d-feedback", {
    method: "POST",
    headers: { "content-type": "application/json", ...FEEDBACK_IP, ...headers },
    body,
  });
}

group("routes: flight day pack", () => {
  test("POST /signups without the new fields behaves as before; with them, they are stored", async () => {
    const plain = { ...signupFixture(), id: session(81), email: "plain@example.com", source: "d", placement: "d_flight", sessionId: null, variant: null };
    let res = await postSignup(JSON.stringify(plain), FEEDBACK_IP);
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { ok: true, storage: "file" });
    res = await postSignup(JSON.stringify({ ...addonSignupFixture(), email: "pack@example.com" }), FEEDBACK_IP);
    assert.equal(res.status, 200);
    const body = await json(await app.request("/signups", { headers: { "x-admin-key": ADMIN_KEY } }));
    const stored = body.signups.find((s: Signup) => s.email === "plain@example.com");
    assert.deepEqual(stored, plain, "exactly the sign-up sent, no new keys");
    const pack = body.signups.find((s: Signup) => s.email === "pack@example.com");
    assert.equal(pack.placement, "d_addon");
    assert.equal(pack.priceArm, "p499");
    assert.equal(pack.offerPlacement, "after_pick");
    assert.equal(pack.flightDate, "2026-12-20");
    assert.equal(pack.utmSource, "x");
  });

  test("POST /d-feedback a valid row → 200 (text/plain too), GET lists it with the key", async () => {
    let res = await postFeedback(JSON.stringify(feedbackFixture(1)));
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { ok: true, storage: "file" });
    assert.equal(res.headers.get("cache-control"), "no-store");
    res = await postFeedback(JSON.stringify(feedbackFixture(2)), { "content-type": "text/plain" });
    assert.equal(res.status, 200);
    const list = await app.request(`/d-feedback?key=${ADMIN_KEY}`);
    assert.equal(list.status, 200);
    const body = await json(list);
    assert.equal(body.ok, true);
    assert.equal(body.storage, "file");
    assert.deepEqual(body.feedback, [feedbackFixture(2), feedbackFixture(1)]);
    const byHeader = await app.request("/d-feedback", { headers: { "x-admin-key": ADMIN_KEY } });
    assert.deepEqual(await json(byHeader), body);
  });

  test("POST /d-feedback invalid → 400 with a short code, nothing stored", async () => {
    let res = await postFeedback("{nope");
    assert.equal(res.status, 400);
    assert.equal((await json(res)).error, "invalid_json");
    res = await postFeedback(JSON.stringify(looseFeedback((r) => (r.kind = "rating"))));
    assert.equal(res.status, 400);
    assert.deepEqual(await json(res), { ok: false, storage: "file", error: "invalid_kind" });
    res = await postFeedback(JSON.stringify(looseFeedback((r) => (r.answers.name = "Sam"))));
    assert.equal((await json(res)).error, "invalid_answers");
    res = await postFeedback(JSON.stringify(looseFeedback((r) => {
      r.id = session(90);
      r.kind = "pricing";
      r.answers = { bargain: 9999 };
    })));
    assert.equal((await json(res)).error, "invalid_price");
    const body = await json(await app.request("/d-feedback", { headers: { "x-admin-key": ADMIN_KEY } }));
    assert.equal(body.feedback.length, 2);
  });

  test("POST /d-feedback too large → 413", async () => {
    const declared = await postFeedback("{}", { "content-length": "20000" });
    assert.equal(declared.status, 413);
    assert.equal((await json(declared)).error, "too_large");
    const actual = await postFeedback(JSON.stringify({ ...feedbackFixture(), padding: "x".repeat(12_000) }));
    assert.equal(actual.status, 413);
  });

  test("GET /d-feedback without the key → 401", async () => {
    let res = await app.request("/d-feedback");
    assert.equal(res.status, 401);
    assert.deepEqual(await json(res), { ok: false, storage: "file", feedback: [], error: "unauthorized" });
    res = await app.request("/d-feedback?key=wrong");
    assert.equal(res.status, 401);
  });

  test("the rate limit is shared with /responses and /signups", async () => {
    const limited = await postFeedback(JSON.stringify(feedbackFixture()), { "x-forwarded-for": "203.0.113.9" });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.deepEqual(await json(limited), { ok: false, storage: "file", error: "rate_limited" });
  });
});

// ── Flight Day Pack tracking, 2026-11-19: offer_version and iteration 1's "airline" ─────────────────────

/** A fake Supabase client: refuses any upsert that carries one of `missing` (as PostgREST does), records the rest. */
function fakeSupabase(missing: readonly string[]) {
  const writes: Array<{ table: string; row: Record<string, unknown> }> = [];
  const client = {
    from(table: string) {
      return {
        async upsert(row: Record<string, unknown>) {
          const absent = missing.find((c) => c in row);
          if (absent) return { error: { code: "PGRST204", message: `Could not find the '${absent}' column of '${table}' in the schema cache` } };
          writes.push({ table, row });
          return { error: null };
        },
      };
    },
  };
  return { client, writes };
}

group("flight day pack: offer_version and legacy items", () => {
  test("the validator accepts forecast_alerts, and POST-time parsing refuses airline", () => {
    assert.equal(parseDFeedback({ ...feedbackFixture(), answers: { items: ["forecast_alerts"], worthIt: "" } }).ok, true);
    const old = parseDFeedback({ ...feedbackFixture(), answers: { items: ["airline"], worthIt: "" } });
    assert.deepEqual(old, { ok: false, error: "invalid_answers" });
  });

  test("a stored row with airline reads (stored mode) and exports in its own v1 column", () => {
    const stored = { ...feedbackFixture(5), answers: { items: ["walkthrough", "airline"], worthIt: "" } };
    const read = parseDFeedback(stored, { stored: true });
    assert.equal(read.ok, true);
    if (!read.ok) return;
    assert.deepEqual((read.feedback.answers as { items: string[] }).items, ["walkthrough", "airline"], "never folded into forecast_alerts");
    const csv = dFeedbackToCsv([read.feedback]);
    const [header, line] = csv.slice(1).split("\r\n");
    const cols = header.split(",");
    const cells = line.split(",");
    assert.equal(cells[cols.indexOf("item_airline_v1")], "true");
    assert.equal(cells[cols.indexOf("item_forecast_alerts")], "false");
    assert.equal(cells[cols.indexOf("offer_version")], "", "no version = v1");
    assert.equal(cols.at(-1), "offer_version");
  });

  test("offer_version: v2 is stored, a missing one means v1, anything else is refused", () => {
    const v2 = expectFeedback({ ...feedbackFixture(), offerVersion: "v2" });
    assert.equal(v2.offerVersion, "v2");
    assert.equal(dFeedbackToRow(v2).offer_version, "v2");
    const v1 = expectFeedback(feedbackFixture());
    assert.equal("offerVersion" in v1, false);
    assert.equal("offer_version" in dFeedbackToRow(v1), false);
    expectFeedbackError({ ...feedbackFixture(), offerVersion: "v3" }, "invalid_offer_version");
    expectFeedbackError({ ...feedbackFixture(), offerVersion: 2 }, "invalid_offer_version");
    const csv = dFeedbackToCsv([v2]).slice(1).split("\r\n");
    assert.equal(csv[1].split(",").at(-1), "v2");
  });

  test("a d_addon sign-up stores offerVersion (column offer_version) and keeps it across a plain repeat", async () => {
    const parsed = expectSignup({ ...addonSignupFixture(), offerVersion: "v2" });
    assert.equal(parsed.offerVersion, "v2");
    assert.equal(signupToRow(parsed).offer_version, "v2");
    assert.equal("offerVersion" in expectSignup({ ...addonSignupFixture(), offerVersion: "v9" }), false, "an unknown version is dropped, the lead kept");
    const store = createFileStore(join(tempDir, "offer-version", "responses.json"));
    await store.upsertSignup(parsed);
    const repeat = { ...addonSignupFixture(), id: session(64), placement: "d_flight" as const };
    for (const key of ["priceArm", "offerPlacement", "flightDate", "utmSource", "utmMedium", "utmCampaign"] as const) delete repeat[key];
    await store.upsertSignup(repeat);
    const [stored] = await store.listSignups();
    assert.equal(stored.offerVersion, "v2");
    assert.equal(stored.priceArm, "p499");
  });

  test("POST /d-feedback: offer_version stored; airline refused; GET reads an old airline row", async () => {
    const res = await postFeedback(JSON.stringify({ ...feedbackFixture(8), offerVersion: "v2" }), { "x-forwarded-for": "203.0.113.80" });
    assert.equal(res.status, 200);
    const bad = await postFeedback(JSON.stringify({ ...feedbackFixture(9), answers: { items: ["airline"], worthIt: "" } }), { "x-forwarded-for": "203.0.113.80" });
    assert.equal(bad.status, 400);
    assert.equal((await json(bad)).error, "invalid_answers");
    // An iteration-1 row already in the store (written straight to the file, as the old API did).
    const store = createFileStore(process.env.DATA_FILE!);
    await store.upsertDFeedback({ ...feedbackFixture(10), answers: { items: ["airline"], worthIt: "" } });
    const body = await json(await app.request("/d-feedback", { headers: { "x-admin-key": ADMIN_KEY } }));
    const v2 = body.feedback.find((r: DFeedback) => r.id === feedbackFixture(8).id);
    const old = body.feedback.find((r: DFeedback) => r.id === feedbackFixture(10).id);
    assert.equal(v2.offerVersion, "v2");
    assert.deepEqual(old.answers.items, ["airline"]);
    assert.equal("offerVersion" in old, false);
  });

  test("supabase: before the offer_version migration, rows are saved without that column, never lost", async () => {
    const fb = { ...feedbackFixture(11), offerVersion: "v2" as const };
    const a = fakeSupabase(["offer_version"]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const storeA = createSupabaseStore({ url: "https://x.supabase.co", key: "k" }, a.client as any);
    await storeA.upsertDFeedback(fb);
    assert.equal(a.writes.length, 1);
    assert.equal("offer_version" in a.writes[0].row, false);
    assert.equal((a.writes[0].row.record as DFeedback).offerVersion, "v2", "the record keeps it");
    await storeA.upsertSignup({ ...addonSignupFixture(), offerVersion: "v2" });
    assert.equal(a.writes.length, 2);
    assert.equal("offer_version" in a.writes[1].row, false);
    assert.equal(a.writes[1].row.price_arm, "p499", "the other pack columns stay when only offer_version is missing");
    // None of the pack migrations applied: the sign-up is saved without every newer column.
    const b = fakeSupabase(["offer_version", "price_arm"]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const storeB = createSupabaseStore({ url: "https://x.supabase.co", key: "k" }, b.client as any);
    await storeB.upsertSignup({ ...addonSignupFixture(), offerVersion: "v2" });
    assert.equal(b.writes.length, 1);
    assert.deepEqual(Object.keys(b.writes[0].row).sort(), Object.keys(stripSignupColumns(signupToRow(addonSignupFixture()))).sort());
    assert.deepEqual(without({ a: 1, b: 2 }, "b"), { a: 1 });
  });
});

// ── Routes: flights ─────────────────────────────────────────────────────────

/** A client address of its own, so these tests never share a rate-limit bucket with the ones above. */
const FLIGHTS_IP = { "x-forwarded-for": "203.0.113.77" };

group("routes: flights", () => {
  const today = toISODate(new Date());
  const day = addDays(today, 10);
  const dayUrl = `/flights/day?from=JFK&to=LAX&date=${day}`;

  test("GET /flights/day with the generator: the shared schedule, cacheable for ten minutes, cached on the second call, kept next to DATA_FILE", async () => {
    routeDayCache.clear();
    const res = await app.request(dayUrl, { headers: FLIGHTS_IP });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "public, max-age=600");
    const body = await json(res);
    assert.equal(body.ok, true);
    assert.equal(body.cached, false);
    assert.ok(Math.abs(Date.parse(body.schedule.fetchedAt) - Date.now()) < 60_000, "fetchedAt is the server clock");
    assert.deepEqual(body.schedule, generatedSchedule({ origin: "JFK", destination: "LAX", date: day }, body.schedule.fetchedAt));
    // The US DOT figures ride beside the schedule, never inside it (the cached payload stays the provider's).
    assert.equal(isRouteOnTime(body.onTime), true);
    assert.deepEqual(body.onTime, onTimeForSchedule(body.schedule));
    const again = await json(await app.request(dayUrl, { headers: FLIGHTS_IP }));
    assert.equal(again.cached, true);
    assert.deepEqual(again.schedule, body.schedule);
    assert.deepEqual(again.onTime, body.onTime, "a cached day gets the figures too");
    // So does the route's turbulence history (NOAA MADIS), for the day's month.
    assert.equal(isRouteHistoryDay(body.routeHistory), true);
    assert.deepEqual(body.routeHistory, routeHistoryForSchedule(body.schedule));
    assert.deepEqual(again.routeHistory, body.routeHistory);
    // And the fares: the bundled table's bands for the route (no Aviasales keys in the tests: no recent fare, no link).
    assert.equal(isRouteFares(body.fares), true);
    assert.deepEqual(body.fares, await faresForSchedule(body.schedule));
    assert.equal(body.fares?.recent, null);
    assert.equal(body.fares?.search, null);
    const raw = JSON.parse(await readFile(join(tempDir, "routes", ROUTE_DAYS_FILE), "utf8"));
    assert.deepEqual(Object.keys(raw), [`JFK-LAX|${day}|generator`]);
    assert.deepEqual(raw[`JFK-LAX|${day}|generator`].payload, body.schedule);
  });

  test("a bad query → 400 with one code, never cacheable", async () => {
    const expect = async (query: string, error: string) => {
      const res = await app.request(`/flights/day${query}`, { headers: FLIGHTS_IP });
      assert.equal(res.status, 400, query);
      assert.deepEqual(await json(res), { ok: false, error });
      assert.equal(res.headers.get("cache-control"), "no-store");
    };
    await expect("", "invalid_from");
    await expect(`?from=jfk&to=LAX&date=${day}`, "invalid_from");
    await expect(`?from=JFK&to=ZZZ&date=${day}`, "unknown_to");
    await expect(`?from=JFK&to=JFK&date=${day}`, "same_airport");
    await expect("?from=JFK&to=LAX&date=2026-11", "invalid_date");
    await expect(`?from=JFK&to=LAX&date=${addDays(today, -2)}`, "date_out_of_range");
    await expect(`?from=JFK&to=LAX&date=${addDays(today, 332)}`, "date_out_of_range");
    const edge = await app.request(`/flights/day?from=JFK&to=LAX&date=${addDays(today, -1)}`, { headers: FLIGHTS_IP });
    assert.equal(edge.status, 200, "yesterday is still a day");
  });

  test("a provider that cannot answer → 502 provider_error, never cacheable", async () => {
    try {
      process.env.FLIGHT_PROVIDER = "fixture";
      const noFixture = [1, 2].map((n) => addDays(today, n)).find((d) => d !== FIXTURE_DAY) ?? "";
      let res = await app.request(`/flights/day?from=JFK&to=LAX&date=${noFixture}`, { headers: FLIGHTS_IP });
      assert.equal(res.status, 502);
      assert.deepEqual(await json(res), { ok: false, error: "provider_error" });
      assert.equal(res.headers.get("cache-control"), "no-store");
      process.env.FLIGHT_PROVIDER = "aerodatabox"; // and no AERODATABOX_API_KEY
      res = await app.request(dayUrl, { headers: FLIGHTS_IP });
      assert.equal(res.status, 502);
      assert.deepEqual(await json(res), { ok: false, error: "provider_error" });
    } finally {
      delete process.env.FLIGHT_PROVIDER;
    }
  });

  test("shares the per-IP rate limit → 429 with Retry-After", async () => {
    const headers = { "x-forwarded-for": "203.0.113.78" };
    for (let i = 0; i < RATE_LIMIT; i += 1) {
      const allowed = await app.request(dayUrl, { headers });
      assert.equal(allowed.status, 200, `request ${i + 1} is still allowed`);
    }
    const limited = await app.request(dayUrl, { headers });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.equal((await json(limited)).error, "rate_limited");
  });
});

// ── Airline on-time (BTS) ───────────────────────────────────────────────────

const BTS_FIXTURES = fileURLToPath(new URL("../fixtures/bts/", import.meta.url));

/** backend/fixtures/bts/tiny.csv counted with small floors (a route needs 3 flights, a carrier 2). */
async function tinyTable(input?: import("node:stream").Readable): Promise<{ table: OnTimeTable; agg: OnTimeAggregator; lines: number }> {
  const agg = new OnTimeAggregator();
  const lines = await aggregateCsv(input ?? createReadStream(join(BTS_FIXTURES, "tiny.csv")), agg);
  return { table: agg.table({ source: "fixture", minCarrierFlights: 2, minRouteFlights: 3 }), agg, lines };
}

group("on-time: the BTS precompute", () => {
  test("parseCsvLine reads BTS quoting: commas inside quotes, doubled quotes, empty and trailing fields, a field limit", () => {
    assert.deepEqual(parseCsvLine('2025,"AA","New York, NY",,1.00,'), ["2025", "AA", "New York, NY", "", "1.00", ""]);
    assert.deepEqual(parseCsvLine('"say ""hi""",x'), ['say "hi"', "x"]);
    assert.deepEqual(parseCsvLine(""), [""]);
    assert.deepEqual(parseCsvLine('a,"b, c",d,e', 2), ["a", "b, c"]);
  });

  test("on time is DOT's: arrived less than 15 minutes late; cancelled, diverted and unknown arrivals are not", () => {
    assert.equal(isOnTime({ arrDel15: "0.00", cancelled: "0.00", diverted: "0.00" }), true);
    assert.equal(isOnTime({ arrDel15: "1.00", cancelled: "0.00", diverted: "0.00" }), false);
    assert.equal(isOnTime({ arrDel15: "", cancelled: "1.00", diverted: "0.00" }), false);
    assert.equal(isOnTime({ arrDel15: "", cancelled: "0.00", diverted: "1.00" }), false);
    assert.equal(isOnTime({ arrDel15: "0.00", cancelled: "0.00", diverted: "1.00" }), false);
    assert.equal(isOnTime({ arrDel15: "", cancelled: "0.00", diverted: "0.00" }), false);
  });

  test("the count over the tiny fixture: industry, carriers past their floor and in every month, routes by direction past theirs", async () => {
    const { table, agg, lines } = await tinyTable();
    assert.equal(lines, 16);
    assert.equal(agg.skipped, 1, "the row without a carrier");
    assert.equal(agg.unknownArrivals, 1, "the flown row without an arrival indicator");
    assert.deepEqual(agg.monthsSeen(), ["2025-12", "2026-01"]);
    assert.equal(table.from, "2025-12");
    assert.equal(table.to, "2026-01");
    // 15 flights counted, 8 on time (a 14-minute arrival is on time; 15 minutes, cancelled and diverted are not).
    assert.deepEqual(table.industry, [53.3, 15], "the industry counts every carrier, NK and 9E too");
    assert.deepEqual(agg.partialCarriers(), ["9E", "NK"]);
    assert.deepEqual(table.carriers, { AA: [40, 5], DL: [50, 6] }, "9E is under the floor of 2; NK flew only in December");
    assert.deepEqual(table.routes, { "JFK-LAX": { AA: [40, 5], DL: [75, 4] } }, "LAX-JFK has 2 flights, under the floor of 3; NK has no network figure");
    assert.equal(table.minCarrierFlights, 2);
    assert.equal(table.minRouteFlights, 3);
    assert.match(table.definition, /less than 15 minutes/);
  });

  test("the ZIP reader finds the one CSV beside the readme and streams it to the same count", async () => {
    const zip = join(BTS_FIXTURES, "tiny.zip");
    assert.deepEqual((await listZip(zip)).map((m) => m.name).sort(), ["readme.html", "tiny.csv"]);
    const { name, stream } = await openZipCsv(zip);
    assert.equal(name, "tiny.csv");
    const fromZip = await tinyTable(stream);
    assert.deepEqual(fromZip.table, (await tinyTable()).table);
    await assert.rejects(openZipCsv(join(BTS_FIXTURES, "tiny.csv")), /not a ZIP archive/);
  });

  test("an empty count or a CSV without the columns is an error, not an empty table", async () => {
    assert.throws(() => new OnTimeAggregator().table({ source: "x" }), /no flights counted/);
    const { Readable } = await import("node:stream");
    await assert.rejects(aggregateCsv(Readable.from(['"Year","Month"\n', "2026,1\n"]), new OnTimeAggregator()), /no IATA_CODE_Reporting_Airline column/);
  });
});

group("on-time: the lookup", () => {
  test("routeOnTime keeps every network figure and only the routes asked for, once each", async () => {
    const { table } = await tinyTable();
    const block = routeOnTime(table, [["JFK", "LAX"], ["jfk", "lax"], ["BOS", "JFK"]]);
    assert.deepEqual(block, {
      source: "bts",
      from: "2025-12",
      to: "2026-01",
      industry: { pct: 53.3, flights: 15 },
      carriers: { AA: { pct: 40, flights: 5 }, DL: { pct: 50, flights: 6 } },
      routes: { "JFK-LAX": { AA: { pct: 40, flights: 5 }, DL: { pct: 75, flights: 4 } } },
    });
    assert.equal(isRouteOnTime(block), true);
    assert.equal(JSON.stringify(block).length < 400, true);
  });

  test("airlineOnTime: network and route, network only, none, and no figures at all", async () => {
    const block = routeOnTime((await tinyTable()).table, [["JFK", "LAX"]]);
    assert.deepEqual(airlineOnTime(block, "dl", "JFK", "LAX"), { network: 50, route: 75, industry: 53, period: "Dec 2025–Jan 2026" });
    assert.deepEqual(airlineOnTime(block, "DL", "LAX", "JFK"), { network: 50, route: null, industry: 53, period: "Dec 2025–Jan 2026" });
    assert.deepEqual(airlineOnTime(block, "NK", "JFK", "LAX"), { network: null, route: null, industry: 53, period: "Dec 2025–Jan 2026" });
    assert.deepEqual(airlineOnTime(block, "BA", "JFK", "LAX"), { network: null, route: null, industry: 53, period: "Dec 2025–Jan 2026" });
    assert.equal(airlineOnTime(null, "AA", "JFK", "LAX"), null);
    assert.equal(onTimePeriod("2026-09", "2026-09"), "Sep 2026");
  });

  test("isRouteOnTime turns away what is not the contract", async () => {
    const block = routeOnTime((await tinyTable()).table, [["JFK", "LAX"]]);
    assert.equal(isRouteOnTime(undefined), false);
    assert.equal(isRouteOnTime({ ...block, source: "other" }), false);
    assert.equal(isRouteOnTime({ ...block, from: "2025-13" }), false);
    assert.equal(isRouteOnTime({ ...block, industry: { pct: 120, flights: 3 } }), false);
    assert.equal(isRouteOnTime({ ...block, carriers: { AA: { pct: 80 } } }), false);
    assert.equal(isRouteOnTime({ ...block, routes: { "JFK-LAX": { AA: [80, 3] } } }), false);
  });

  test("the bundled table: twelve consecutive months, an industry figure, the large US carriers, routes past the floor", () => {
    const t = ON_TIME_TABLE;
    const [fy, fm] = t.from.split("-").map(Number) as [number, number];
    const [ty, tm] = t.to.split("-").map(Number) as [number, number];
    assert.equal((ty - fy) * 12 + (tm - fm) + 1, 12, `${t.from} to ${t.to}`);
    assert.ok(t.industry[0] > 50 && t.industry[0] < 95 && t.industry[1] > 5_000_000, `industry ${t.industry.join(", ")}`);
    for (const code of ["AA", "DL", "UA", "WN", "B6", "AS"]) assert.ok(t.carriers[code], `${code} has a network figure`);
    for (const [code, [pct, n]] of Object.entries(t.carriers)) assert.ok(pct >= 0 && pct <= 100 && n >= t.minCarrierFlights, code);
    for (const [route, byCarrier] of Object.entries(t.routes)) {
      assert.match(route, /^[A-Z]{3}-[A-Z]{3}$/);
      for (const [code, [, n]] of Object.entries(byCarrier)) assert.ok(n >= t.minRouteFlights && t.carriers[code], `${route} ${code}`);
    }
    assert.ok(t.routes["JFK-LAX"], "JFK-LAX has figures");
  });

  test("onTimeForSchedule: the day's routes from the bundled table; a broken table costs only the figures", () => {
    const schedule = generatedSchedule({ origin: "JFK", destination: "LAX", date: FIXTURE_DAY }, FETCHED_AT);
    const block = onTimeForSchedule(schedule)!;
    assert.equal(isRouteOnTime(block), true);
    assert.deepEqual(Object.keys(block.routes), ["JFK-LAX"]);
    assert.equal(block.from, ON_TIME_TABLE.from);
    assert.equal(block.to, ON_TIME_TABLE.to);
    for (const row of schedule.rows.filter((r) => ["AA", "DL", "B6"].includes(r.airline))) {
      assert.notEqual(airlineOnTime(block, row.airline, row.origin, row.destination)?.network ?? null, null, `${row.airline} ${row.number}`);
    }
    // The AeroDataBox fixture's rows name the operating carrier: Republic (YX) for an American or Delta regional flight.
    const adb = onTimeForSchedule(fixtureDay())!;
    for (const code of ["DL", "B6", "AA", "YX", "UA"]) assert.notEqual(airlineOnTime(adb, code, "JFK", "LAX")?.network ?? null, null, code);
    const quiet = console.error;
    console.error = () => {};
    try {
      assert.equal(onTimeForSchedule(schedule, { ...ON_TIME_TABLE, carriers: null } as unknown as OnTimeTable), undefined);
    } finally {
      console.error = quiet;
    }
  });
});

// ── Route history: the MADIS precompute ─────────────────────────────────────

/** A tiny NetCDF-3 classic file with MADIS's ACARS variable names (record variables only, as the archive's are). */
function tinyNetcdf(rows: Array<{ tail: string; o3: string; d3: string; t: number; alt: number; lat: number; lon: number; edr: number }>): Buffer {
  const parts: Buffer[] = [];
  const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); parts.push(b); };
  const name = (s: string) => { u32(s.length); parts.push(Buffer.from(s, "latin1"), Buffer.alloc((4 - (s.length % 4)) % 4)); };
  const STR = 9;
  const vars: Array<{ name: string; type: number; dims: number[]; size: number; fill?: number }> = [
    { name: "en_tailNumber", type: 2, dims: [0, 1], size: STR },
    { name: "origAirport", type: 2, dims: [0, 2], size: 3 },
    { name: "destAirport", type: 2, dims: [0, 2], size: 3 },
    { name: "timeObs", type: 6, dims: [0], size: 8 },
    { name: "altitude", type: 5, dims: [0], size: 4 },
    { name: "latitude", type: 5, dims: [0], size: 4 },
    { name: "longitude", type: 5, dims: [0], size: 4 },
    { name: "maxEDR", type: 5, dims: [0], size: 4, fill: 99999 },
  ];
  const vsize = (v: (typeof vars)[number]) => v.size + ((4 - (v.size % 4)) % 4);
  const recsize = vars.reduce((s, v) => s + vsize(v), 0);
  parts.push(Buffer.from("CDF\x01", "latin1"));
  u32(rows.length);
  u32(10); u32(3); name("recNum"); u32(0); name("tailLen"); u32(STR); name("codeLen"); u32(3);
  u32(0); u32(0); // no global attributes
  u32(11); u32(vars.length);
  // The header's size is needed for `begin`; lay it out once to measure, then again for real.
  const headerFor = (begin0: number) => {
    const saved = parts.length;
    let offset = begin0;
    for (const v of vars) {
      name(v.name); u32(v.dims.length); for (const d of v.dims) u32(d);
      if (v.fill !== undefined) { u32(12); u32(1); name("_FillValue"); u32(v.type); u32(1); const b = Buffer.alloc(4); b.writeFloatBE(v.fill); parts.push(b); } else { u32(0); u32(0); }
      u32(v.type); u32(vsize(v)); u32(offset);
      offset += vsize(v);
    }
    return saved;
  };
  const start = parts.length;
  headerFor(0);
  const headerLen = Buffer.concat(parts).length;
  parts.length = start;
  headerFor(headerLen);
  const data = Buffer.alloc(recsize * rows.length);
  rows.forEach((r, i) => {
    let p = i * recsize;
    const put = (s: string, len: number, pad: number) => { data.write(s.slice(0, len), p, "latin1"); p += pad; };
    put(r.tail, STR, vsize(vars[0])); put(r.o3, 3, 4); put(r.d3, 3, 4);
    data.writeDoubleBE(r.t, p); p += 8;
    for (const x of [r.alt, r.lat, r.lon, r.edr]) { data.writeFloatBE(x, p); p += 4; }
  });
  return Buffer.concat([...parts, data]);
}

/** Points along the great circle a → b, one a minute: climb, cruise at `top`, descent; `edr(i, n)` per point. */
function trackAlong(a: { lat: number; lon: number }, b: { lat: number; lon: number }, n: number, top: number, edr: (i: number, n: number) => number) {
  const rad = Math.PI / 180;
  const v = (lat: number, lon: number) => [Math.cos(lat * rad) * Math.cos(lon * rad), Math.cos(lat * rad) * Math.sin(lon * rad), Math.sin(lat * rad)];
  const p = v(a.lat, a.lon), q = v(b.lat, b.lon);
  const om = Math.acos(p[0] * q[0] + p[1] * q[1] + p[2] * q[2]);
  return Array.from({ length: n }, (_, i) => {
    const f = i / (n - 1);
    const s1 = Math.sin((1 - f) * om) / Math.sin(om), s2 = Math.sin(f * om) / Math.sin(om);
    const x = [0, 1, 2].map((k) => s1 * p[k] + s2 * q[k]);
    const climb = Math.min(1, i / 20, (n - 1 - i) / 20);
    return { lat: Math.asin(x[2]) / rad, lon: Math.atan2(x[1], x[0]) / rad, alt: 500 + climb * (top - 500), edr: edr(i, n) };
  });
}

group("route history: the MADIS precompute", () => {
  const airports = routeAirports();
  const JFK = airports.find((x) => x.code === "JFK")!;
  const LAX = airports.find((x) => x.code === "LAX")!;
  // 2026-01-15 13:00 UTC: 8 AM in New York, 5 AM in Los Angeles.
  const T0 = Date.UTC(2026, 0, 15, 13) / 1000;

  test("the NetCDF reader: record variables at their stride, strings cut at NUL, the fill value as NaN; extractHour keeps only readings with EDR", () => {
    const rows = [
      { tail: "FSL0000001", o3: "KJF", d3: "KLA", t: T0, alt: 10000, lat: 40.5, lon: -80, edr: 0.04 },
      { tail: "FSL0000001", o3: "KJF", d3: "KLA", t: T0 + 60, alt: 10010, lat: 40.4, lon: -80.2, edr: 99999 },
      { tail: "FSL2", o3: "KAT", d3: "KCH", t: T0 + 120, alt: 7000, lat: 33, lon: -82, edr: 0.12 },
    ];
    const nc = openNetcdf(tinyNetcdf(rows));
    assert.equal(nc.numrecs, 3);
    assert.deepEqual(readStrings(nc, "en_tailNumber"), ["FSL000000", "FSL000000", "FSL2"]);
    assert.deepEqual(readStrings(nc, "destAirport", [2, 0]), ["KCH", "KLA"]);
    const edr = readNumbers(nc, "maxEDR");
    assert.ok(Math.abs(edr[0] - 0.04) < 1e-6 && Number.isNaN(edr[1]) && Math.abs(edr[2] - 0.12) < 1e-6);
    assert.deepEqual([...readNumbers(nc, "timeObs", [2])], [T0 + 120]);
    const builder = new ReadingsBuilder();
    assert.equal(extractHour(gzipSync(tinyNetcdf(rows)), builder), 2);
    const r = builder.build();
    assert.deepEqual([r.length, r.codes.join(",")], [2, "KJF,KLA,KAT,KCH"]);
    assert.throws(() => openNetcdf(Buffer.from("not a netcdf file")), /NetCDF/);
    assert.throws(() => openNetcdf(tinyNetcdf(rows).subarray(0, 40)), /past the end/);
  });

  test("analyzeMonth: own trips by their whole cruise, a flight along the path by its stretch, time of day by direction, where bumps come", () => {
    const b = new ReadingsBuilder();
    const add = (tail: string, o3: string, d3: string, t0: number, pts: ReturnType<typeof trackAlong>) => pts.forEach((p, i) => b.add(tail, o3, d3, t0 + 60 * i, p.alt, p.lat, p.lon, p.edr));
    // Two own trips JFK → LAX ("KLA" could be LAX or LAS; the track says LAX): one smooth, one with a bump early in the cruise.
    add("FSL1", "KJF", "KLA", T0, trackAlong(JFK, LAX, 300, 11000, () => 0.03));
    add("FSL2", "KJF", "KLA", T0 + 3600, trackAlong(JFK, LAX, 300, 11000, (i) => (i === 40 ? 0.25 : 0.03)));
    // An overseas flight whose codes match no catalogue airport, cruising LAX → JFK along the whole path, smooth, at 9 PM in LA.
    add("FSL3", "EGL", "EGK", Date.UTC(2026, 0, 16, 5) / 1000, trackAlong(LAX, JFK, 300, 11500, () => 0.05));
    // The same tail again three hours after its first trip: a flight of its own, too short to have a cruise of 3 readings.
    add("FSL1", "KJF", "KLA", T0 + 300 * 60 + 3 * 3600, trackAlong(JFK, LAX, 2, 3000, () => 0.01));
    const m = analyzeMonth(b.build(), airports, ["JFK-LAX", "ATL-CHS"]);
    assert.equal(m.flights, 3);
    assert.equal(m.identified, 2);
    assert.deepEqual(m.national, [2, 1, 1]);
    const c = m.pairs["JFK-LAX"]!;
    assert.equal(c.length, CELLS);
    assert.deepEqual([c[C.n], c[C.smooth], c[C.calm], c[C.own]], [3, 2, 2, 2]);
    assert.deepEqual(c.slice(C.where, C.where + 3), [1, 0, 0], "the one bump came in the first third, going JFK → LAX");
    // JFK → LAX (A → B): both own trips set off in the morning in New York; LAX → JFK: the overseas flight, at 9 PM in LA (evening).
    assert.deepEqual(c.slice(C.ab, C.ab + 8), [0, 0, 2, 1, 0, 0, 0, 0]);
    assert.deepEqual(c.slice(C.ba, C.ba + 8), [0, 0, 0, 0, 0, 0, 1, 1]);
    assert.equal(m.pairs["ATL-CHS"], undefined, "a pair nobody flew along is left out");
  });

  test("checkMonth turns away counts that do not add up; buildTable sums by calendar month", () => {
    const good = { version: 1 as const, month: "2026-01", hours: { expected: 744, read: 744 }, national: [10, 9, 10] as [number, number, number], pairs: { "JFK-LAX": [3, 2, 2, 2, 1, 0, 0, 0, 0, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0] } };
    checkMonth(good, "2026-01.json");
    assert.throws(() => checkMonth(good, "2026-02.json"), /file name/);
    assert.throws(() => checkMonth({ ...good, pairs: { "LAX-JFK": good.pairs["JFK-LAX"] } }, "2026-01.json"), /pair key/);
    assert.throws(() => checkMonth({ ...good, pairs: { "JFK-LAX": [3, 2, 2, 2, 0, 0, 0, ...good.pairs["JFK-LAX"].slice(7)] } }, "2026-01.json"), /where/);
    assert.throws(() => checkMonth({ ...good, pairs: { "JFK-LAX": [...good.pairs["JFK-LAX"].slice(0, 7), 0, 0, 3, 1, ...good.pairs["JFK-LAX"].slice(11)] } }, "2026-01.json"), /window/);
    assert.throws(() => checkMonth({ ...good, pairs: { "JFK-LAX": [3, 2, 1, ...good.pairs["JFK-LAX"].slice(3)] } }, "2026-01.json"), /smooth ≤ calm/);
    const t = buildTable([good, { ...good, month: "2025-01" }, { ...good, month: "2026-02" }]);
    assert.deepEqual(t.months, ["2025-01", "2026-01", "2026-02"]);
    assert.deepEqual(t.national[0], [20, 18, 20]);
    assert.equal(t.pairs["JFK-LAX"]![0]![C.n], 6);
    assert.equal(t.pairs["JFK-LAX"]![2], null);
    assert.deepEqual(JSON.parse(tableText(t)), t);
    assert.equal(isRouteHistoryDay(routeHistoryDay(t as unknown as RouteHistoryTable, [["JFK", "LAX"]], "2027-01-10")), true);
  });

  test("analyzeEnds: a takeoff's first readings near the origin, a landing's last near the destination, by local hour; too far, too high or too few is not counted", () => {
    const b = new ReadingsBuilder();
    const add = (tail: string, o3: string, d3: string, t0: number, pts: ReturnType<typeof trackAlong>) => pts.forEach((p, i) => b.add(tail, o3, d3, t0 + 60 * i, p.alt, p.lat, p.lon, p.edr));
    // JFK → LAX from 8 AM in New York: a bump in the climb (reading 3, about 20 nm out and low), a smooth landing about 10 AM in LA.
    add("FSL1", "KJF", "KLA", T0, trackAlong(JFK, LAX, 300, 11000, (i) => (i === 3 ? 0.25 : 0.03)));
    // The same, smooth, an hour later; and one with a light bump on the approach (EDR 0.15: not smooth, still calm).
    add("FSL2", "KJF", "KLA", T0 + 3600, trackAlong(JFK, LAX, 300, 11000, () => 0.03));
    add("FSL3", "KJF", "KLA", T0 + 7200, trackAlong(JFK, LAX, 300, 11000, (i, n) => (i === n - 2 ? 0.15 : 0.03)));
    // Readings that start at cruise (the climb unreported) and end at cruise: neither end counted.
    add("FSL4", "KJF", "KLA", T0, trackAlong(JFK, LAX, 300, 11000, () => 0.03).slice(30, 270));
    // Two readings only near the airport: too few for a departure.
    add("FSL5", "KJF", "KLA", T0, trackAlong(JFK, LAX, 300, 11000, () => 0.03).slice(3, 270));
    const ends = analyzeEnds(b.build(), airports);
    const jfk = ends["JFK"]!;
    const lax = ends["LAX"]!;
    assert.equal(jfk.length, AIRPORT_CELLS);
    const morning = 3; // window 1, three cells a window
    assert.deepEqual(jfk.slice(A.dep + morning, A.dep + morning + 3), [3, 2, 2], "three morning departures, two smooth, two calm");
    assert.equal(jfk.reduce((s, x) => s + x, 0), 7, "nothing else counted at JFK");
    assert.deepEqual(lax.slice(A.arr + morning, A.arr + morning + 3), [3, 2, 3], "three morning landings, one with a light bump");
    assert.equal(ends["LAS"], undefined, "KLA resolved by distance to LAX");
  });

  test("weatherCounts: one routine report an hour, by local window; gusts, 15 knots, thunderstorms; other months and missing values left out", () => {
    const csv = [
      "station,valid,sknt,gust,wxcodes",
      "JFK,2026-01-15 13:51,16.00,24.00,-RA", // 8:51 AM in New York: morning, windy, gusty
      "JFK,2026-01-15 13:59,30.00,40.00,TS", // a second report in the same UTC hour: ignored
      "JFK,2026-01-15 20:51,8.00,M,VCTS", // 3:51 PM: afternoon, a thunderstorm nearby
      "JFK,2026-01-16 03:51,M,M,M", // 10:51 PM: overnight, nothing reported but the hour
      "JFK,2026-02-01 13:51,20.00,30.00,M", // another month
      "garbage",
    ].join("\n");
    const c = weatherCounts(csv, "America/New_York", "2026-01")!;
    assert.equal(c.length, WEATHER_CELLS);
    assert.deepEqual(c.slice(4, 8), [1, 1, 1, 0], "morning");
    assert.deepEqual(c.slice(8, 12), [1, 0, 0, 1], "afternoon");
    assert.deepEqual(c.slice(0, 4), [1, 0, 0, 0], "overnight");
    assert.equal(c[12 + WX.hours], 0);
    assert.equal(weatherCounts(csv, "America/New_York", "2026-03"), null);
    const url = new URL(weatherUrl("JFK", "2026-12"));
    assert.deepEqual([url.searchParams.get("year2"), url.searchParams.get("month2"), url.searchParams.getAll("data").join()], ["2027", "1", "sknt,gust,wxcodes"]);
  });

  test("checkMonth and buildTable with takeoff and landing counts and weather: checked, summed by calendar month, added up across airports", () => {
    const pairs = { "JFK-LAX": [3, 2, 2, 2, 1, 0, 0, 0, 0, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0] };
    const jfk = new Array<number>(AIRPORT_CELLS).fill(0);
    jfk.splice(A.dep + 3, 3, 40, 30, 38);
    jfk.splice(A.arr + 6, 3, 35, 10, 30);
    const wx = new Array<number>(WEATHER_CELLS).fill(0);
    wx.splice(4, 4, 300, 60, 90, 2);
    const good = { version: 1 as const, month: "2026-01", hours: { expected: 744, read: 744 }, national: [10, 9, 10] as [number, number, number], pairs, airports: { JFK: jfk, LAX: jfk }, weather: { JFK: wx } };
    checkMonth(good, "2026-01.json");
    assert.throws(() => checkMonth({ ...good, airports: { JFK: jfk.slice(1) } }, "2026-01.json"), /counts/);
    assert.throws(() => checkMonth({ ...good, airports: { JFK: [...jfk.slice(0, 3), 1, 2, 1, ...jfk.slice(6)] } }, "2026-01.json"), /smooth ≤ calm/);
    assert.throws(() => checkMonth({ ...good, weather: { JFK: [1, 2, 0, 0, ...wx.slice(4)] } }, "2026-01.json"), /weather hours/);
    const t = buildTable([good, { ...good, month: "2025-01" }, { version: 1, month: "2026-02", hours: { expected: 672, read: 672 }, national: [1, 1, 1], pairs }]);
    assert.equal(t.airports!["JFK"]![0]![A.dep + 3], 80);
    assert.equal(t.airports!["JFK"]![1], null);
    assert.equal(t.airportsNational![0]![A.dep + 3], 160, "JFK and LAX added up");
    assert.equal(t.weather!["JFK"]![0]![4 + WX.gust], 120);
    assert.deepEqual(JSON.parse(tableText(t)), t);
    const table = t as unknown as RouteHistoryTable;
    const fig = airportFigures(table, "JFK", 1)!;
    assert.deepEqual([fig.months, fig.departures?.flights, fig.departures?.smoothPct, fig.arrivals?.flights, fig.weather?.[1]?.gustPct], [[1], 80, 75, 70, 20]);
    assert.equal(airportFigures(table, "JFK", 2)?.months.length, 3, "February has none of its own: the neighbours are added");
    const day = routeHistoryDay(table, [["JFK", "LAX"]], "2027-01-10");
    assert.deepEqual(Object.keys(day.airports ?? {}), ["JFK", "LAX"]);
    assert.equal(day.airportsNational?.departures?.flights, 160);
    assert.equal(isRouteHistoryDay(day), true);
    assert.equal(isRouteHistoryDay({ ...day, airports: { JFK: { ...fig, departures: { ...fig.departures, smoothPct: 140 } } } }), false);
  });

  test("planMonths: the last complete month unless it is in; an explicit range rebuilt; nothing unfinished or too long", () => {
    assert.deepEqual(planMonths("", "2026-12-03", new Set()), ["2026-11"]);
    assert.deepEqual(planMonths("", "2026-12-03", new Set(["2026-11"])), []);
    assert.deepEqual(planMonths("2026-01", "2026-12-03", new Set(["2026-01"])), ["2026-01"]);
    assert.deepEqual(planMonths("2025-11..2026-02", "2026-12-03", new Set()), ["2025-11", "2025-12", "2026-01", "2026-02"]);
    assert.throws(() => planMonths("2026-12", "2026-12-03", new Set()), /not over yet/);
    assert.throws(() => planMonths("2026-05..2026-01", "2026-12-03", new Set()), /backwards/);
    assert.throws(() => planMonths("2023-01..2025-06", "2026-12-03", new Set()), /at most/);
    assert.throws(() => planMonths("26-1", "2026-12-03", new Set()), /expected/);
  });
});

// ── Route history: the lookup ───────────────────────────────────────────────

group("route history: the lookup", () => {
  test("the bundled table: months in order, alphabetical pair keys, counts in the shape the API reads", () => {
    const t = ROUTE_HISTORY_TABLE;
    assert.equal(t.version, 1);
    assert.ok(t.months.length >= 1 && t.months.every((m, i) => /^\d{4}-\d{2}$/.test(m) && (i === 0 || m > t.months[i - 1]!)), t.months.join());
    assert.equal(t.national.length, 12);
    assert.ok(Object.keys(t.pairs).length > 1000, `${Object.keys(t.pairs).length} pairs`);
    for (const [pk, row] of Object.entries(t.pairs)) {
      assert.match(pk, /^[A-Z]{3}-[A-Z]{3}$/);
      assert.ok(pk.slice(0, 3) < pk.slice(4), pk);
      assert.equal(row.length, 12, pk);
      for (const cell of row) if (cell) assert.ok(cell.length === CELLS && cell[C.smooth]! <= cell[C.calm]! && cell[C.calm]! <= cell[C.n]!, pk);
    }
    assert.ok(t.pairs["JFK-LAX"]?.some((c) => (c?.[C.n] ?? 0) >= 30), "JFK-LAX has a month with figures");
    // Takeoff and landing: most catalogue US airports measured, and weather reports for nearly all of them.
    assert.ok(t.airports && Object.keys(t.airports).length >= 60, `${Object.keys(t.airports ?? {}).length} airports`);
    assert.ok(t.weather && Object.keys(t.weather).length >= 80, `${Object.keys(t.weather ?? {}).length} airports with weather`);
    assert.equal(t.airportsNational?.length, 12);
    for (const [code, row] of Object.entries(t.airports)) {
      assert.match(code, /^[A-Z]{3}$/);
      for (const cell of row) if (cell) for (let k = 0; k < AIRPORT_CELLS; k += 3) assert.ok(cell[k + 1]! <= cell[k + 2]! && cell[k + 2]! <= cell[k]!, code);
    }
    assert.ok(airportFigures(t, "ATL", 1)?.departures && airportFigures(t, "ATL", 1)?.arrivals, "ATL has January takeoffs and landings");
  });

  test("routeHistoryForSchedule: the day's routes for its month from the bundled table; a broken table costs only the history", () => {
    const month = Number(ROUTE_HISTORY_TABLE.months[0]!.slice(5));
    const date = `2027-${String(month).padStart(2, "0")}-15`;
    const schedule = generatedSchedule({ origin: "JFK", destination: "LAX", date }, FETCHED_AT);
    const day = routeHistoryForSchedule(schedule)!;
    assert.equal(isRouteHistoryDay(day), true);
    assert.equal(day.month, month);
    assert.deepEqual(Object.keys(day.routes), ["JFK-LAX"]);
    assert.ok((day.routes["JFK-LAX"]?.flights ?? 0) >= 30);
    assert.deepEqual(Object.keys(day.airports ?? {}).sort(), ["JFK", "LAX"]);
    assert.ok((day.airports?.["JFK"]?.departures?.flights ?? 0) >= 30);
    const quiet = console.error;
    console.error = () => {};
    try {
      assert.equal(routeHistoryForSchedule(schedule, { ...ROUTE_HISTORY_TABLE, national: null } as unknown as RouteHistoryTable), undefined);
    } finally {
      console.error = quiet;
    }
  });
});

// ── Fares (US DOT ticket survey, Aviasales) ─────────────────────────────────

const DB1C_HEADER =
  "ItinID,MktID,MktCoupons,SchFlYear,SchFlMonth,Origin,Dest,Passengers,MktAmount,PurchaseWindowGroup,Nonstop";
function db1cLine(origin: string, dest: string, amount: number, window = "2290", month = "2026-01", nonstop = "1"): string {
  const [y, m] = month.split("-");
  return `1,1,1,${y},${Number(m)},${origin},${dest},1.00,${amount.toFixed(2)},${window},${nonstop}`;
}

/** A made-up table: JFK-LAX with a January cell for 22–90 days, the year's three windows; BOS-DCA thin. */
function madeUpFareTable(): FareTable {
  const row: Array<FareCell | 0> = new Array(FARE_ROW_LENGTH).fill(0);
  row[fareCellIndex(null, null)] = [900, 200, 300, 450];
  row[fareCellIndex(0, null)] = [300, 350, 450, 640];
  row[fareCellIndex(1, null)] = [400, 220, 290, 380];
  row[fareCellIndex(2, null)] = [200, 180, 230, 310];
  row[fareCellIndex(1, 1)] = [120, 160, 210, 270];
  row[fareCellIndex(0, 1)] = [MIN_TICKETS - 1, 1, 2, 3];
  const thin: Array<FareCell | 0> = new Array(FARE_ROW_LENGTH).fill(0);
  thin[fareCellIndex(1, null)] = [MIN_TICKETS - 1, 100, 120, 140];
  return { source: "bts-db1c", from: "2025-09", to: "2026-08", minFare: 25, routes: { "JFK-LAX": row, "BOS-DCA": thin } };
}

group("fares", () => {
  test("FareCounter: nonstop tickets between catalogue airports in the period, by route, window and month; award tickets out", () => {
    const counter = new FareCounter(new Set(["JFK", "LAX", "BOS"]), "2025-09", "2026-08");
    counter.header(DB1C_HEADER);
    for (let i = 0; i < 100; i++) counter.add(db1cLine("JFK", "LAX", 200 + 2 * i));
    counter.add(db1cLine("JFK", "LAX", 5.6)); // award
    counter.add(db1cLine("JFK", "LAX", 300, "2290", "2026-01", "0")); // one stop
    counter.add(db1cLine("JFK", "SFO", 300)); // SFO not in the set
    counter.add(db1cLine("JFK", "LAX", 300, "2290", "2026-09")); // after the period
    counter.add(db1cLine("JFK", "LAX", 300, "Null")); // no window
    counter.add(db1cLine("JFK", "LAX", 900, "21UP")); // the misspelt window: within 21 days
    counter.add(db1cLine("LAX", "JFK", 3000, "91UP", "2025-12"));
    assert.equal(counter.stats.rows, 107);
    assert.equal(counter.stats.counted, 102);
    assert.equal(counter.stats.award, 1);
    assert.equal(counter.stats.outside, 1);
    const table = counter.table();
    assert.deepEqual(Object.keys(table.routes), ["JFK-LAX"], "LAX-JFK's one ticket is too few: the route is dropped");
    const row = table.routes["JFK-LAX"]!;
    assert.equal(row.length, FARE_ROW_LENGTH);
    const jan = row[fareCellIndex(1, 1)] as FareCell;
    assert.equal(jan[0], 100);
    // Fares 200, 202, … 398: the middle half 250–350, the median about 300 (bins of $5).
    assert.ok(Math.abs(jan[1] - 250) <= 5 && Math.abs(jan[2] - 300) <= 5 && Math.abs(jan[3] - 350) <= 5, String(jan));
    assert.deepEqual(row[fareCellIndex(1, null)], jan, "one month: the year's window cell is the month's");
    assert.equal(row[fareCellIndex(0, 1)], 0, "one ticket within 21 days: too few, so 0");
    assert.equal((row[fareCellIndex(null, null)] as FareCell)[0], 101);
    assert.equal(row[fareCellIndex(2, 1)], 0);
    // Above $2,500 reads as $2,500.
    const high = new Uint32Array(501);
    high[500] = 3;
    assert.deepEqual(cellOf(high), [3, 2500, 2500, 2500]);
    assert.throws(() => new FareCounter(new Set(), "2025-09", "2026-08").add(db1cLine("JFK", "LAX", 300)), /before the header/);
    assert.throws(() => new FareCounter(new Set(), "2025-09", "2026-08").header("ItinID,Origin"), /no Dest column/);
  });

  test("cellOf: tickets and the 25th, 50th and 75th percentiles, linear within a $5 bin", () => {
    const h = new Uint32Array(501);
    h[20] = 10; // $100–105
    h[40] = 10; // $200–205
    h[60] = 20; // $300–305
    assert.deepEqual(cellOf(h), [40, 105, 205, 303]);
  });

  test("fareWindowFor and routeFares: BTS's windows; the month's cell with enough tickets, else the year's; null routes", () => {
    assert.deepEqual([0, 21, 22, 90, 91, 300].map(fareWindowFor), [0, 0, 1, 1, 2, 2]);
    const table = madeUpFareTable();
    const jan = routeFares(table, "jfk", "lax", 1)!;
    assert.equal(isRouteFares(jan), true);
    assert.deepEqual(jan.windows[1], { tickets: 120, low: 160, median: 210, high: 270, scope: "month" });
    assert.deepEqual(jan.windows[0], { tickets: 300, low: 350, median: 450, high: 640, scope: "year" }, "the month is thin: the year");
    assert.equal(jan.windows[2]?.scope, "year");
    assert.equal(fareBandFor(jan, 30)?.median, 210);
    assert.equal(fareBandFor(jan, 5)?.median, 450);
    assert.equal(fareBandFor(null, 30), null);
    assert.equal(fareBandSource(jan, jan.windows[1]!), "US DOT ticket survey, January 2026");
    assert.equal(fareBandSource(routeFares(table, "JFK", "LAX", 10)!, jan.windows[1]!), "US DOT ticket survey, October 2025");
    assert.equal(fareBandSource(jan, jan.windows[0]!), "US DOT ticket survey, Sep 2025–Aug 2026");
    assert.equal(routeFares(table, "LAX", "JFK", 1), null, "no such route");
    assert.equal(routeFares(table, "BOS", "DCA", 1), null, "too few tickets anywhere");
    assert.equal(routeFares(table, "JFK", "LAX", 13), null);
    assert.equal(isRouteFares({ ...jan, windows: [null, null] }), false);
    assert.equal(isRouteFares({ ...jan, recent: { price: 100, airline: "AA", flightNumber: "1", departure: "x", foundOn: null, link: "javascript:x" } }), false);
    assert.equal(isRouteFares({ ...jan, search: "http://example.com" }), false);
  });

  test("lowestByDay and aviasalesSearchLink: the route's own nonstops, the lowest a day, when found, the marker on the link", () => {
    const row = (o: string, d: string, price: number, at: string, extra: Record<string, unknown> = {}) => ({
      origin_airport: o,
      destination_airport: d,
      price,
      airline: "AA",
      flight_number: 117,
      departure_at: at,
      transfers: 0,
      link: "/search/JFK0512LAX1?t=x&search_date=29112026&expected_price=161",
      ...extra,
    });
    const days = lowestByDay(
      [
        row("JFK", "LAX", 200, "2026-12-05T08:00:00-05:00"),
        row("JFK", "LAX", 161, "2026-12-05T18:31:00-05:00"),
        row("EWR", "LAX", 99, "2026-12-05T07:00:00-05:00"),
        row("JFK", "LAX", 50, "2026-12-06T07:00:00-05:00", { transfers: 1 }),
        row("JFK", "LAX", 80, "2026-12-07T07:00:00-05:00", { link: "https://elsewhere.example/x" }),
        row("JFK", "LAX", 0, "2026-12-08T07:00:00-05:00"),
        null,
      ],
      "JFK",
      "LAX",
      "123456",
    );
    assert.deepEqual([...days.keys()], ["2026-12-05"]);
    assert.deepEqual(days.get("2026-12-05"), {
      price: 161,
      airline: "AA",
      flightNumber: "117",
      departure: "2026-12-05T18:31",
      foundOn: "2026-11-29",
      link: "https://www.aviasales.com/search/JFK0512LAX1?t=x&search_date=29112026&expected_price=161&marker=123456",
    });
    assert.equal(lowestByDay("nope", "JFK", "LAX", null).size, 0);
    assert.equal(aviasalesSearchLink("JFK", "LAX", "2026-12-05", "123456"), "https://www.aviasales.com/search/JFK0512LAX1?marker=123456");
    assert.equal(aviasalesSearchLink("JFK", "LAX", "2026-12-05", null), "https://www.aviasales.com/search/JFK0512LAX1");
    assert.equal(aviasalesSearchLink("jfk", "LAX", "2026-12-05", null), null);
  });

  test("AviasalesFares: one request per route and month, kept for hours; a failure kept briefly; no token, no request", async () => {
    let now = 1_000_000;
    const asked: string[] = [];
    let fail = false;
    const fetchDouble = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      asked.push(url);
      assert.equal((init?.headers as Record<string, string>)["X-Access-Token"], "t0ken");
      if (fail) return new Response("no", { status: 500 });
      return Response.json({
        success: true,
        data: [
          { origin_airport: "JFK", destination_airport: "LAX", price: 161, airline: "AA", flight_number: "117", departure_at: "2026-12-05T18:31:00-05:00", transfers: 0, link: "/search/JFK0512LAX1?search_date=29112026" },
        ],
      });
    }) as typeof fetch;
    const fares = new AviasalesFares(() => ({ token: "t0ken", marker: "42" }), { fetch: fetchDouble, now: () => now });
    assert.equal((await fares.lowestFor("JFK", "LAX", "2026-12-05"))?.price, 161);
    assert.equal(await fares.lowestFor("JFK", "LAX", "2026-12-06"), null);
    assert.equal(asked.length, 1, "the month's answer serves every day of it");
    assert.match(asked[0]!, /departure_at=2026-12&/);
    assert.match(asked[0]!, /direct=true/);
    assert.doesNotMatch(asked[0]!, /t0ken/, "the token travels in the header, not the URL");
    now += 4 * 60 * 60_000;
    fail = true;
    const quiet = console.warn;
    console.warn = () => {};
    try {
      assert.equal(await fares.lowestFor("JFK", "LAX", "2026-12-05"), null, "after the cache: asked again, and it failed");
      assert.equal(asked.length, 2);
      fail = false;
      assert.equal(await fares.lowestFor("JFK", "LAX", "2026-12-05"), null, "the failure is kept briefly");
      assert.equal(asked.length, 2);
      now += 11 * 60_000;
      assert.equal((await fares.lowestFor("JFK", "LAX", "2026-12-05"))?.price, 161);
      assert.equal(asked.length, 3);
    } finally {
      console.warn = quiet;
    }
    assert.equal(fares.searchLink("JFK", "LAX", "2026-12-05"), "https://www.aviasales.com/search/JFK0512LAX1?marker=42");
    const none = new AviasalesFares(() => null, { fetch: fetchDouble });
    assert.equal(await none.lowestFor("JFK", "LAX", "2026-12-05"), null);
    assert.equal(none.searchLink("JFK", "LAX", "2026-12-05"), null);
    assert.equal(asked.length, 3);
  });

  test("faresForSchedule: the table's bands with the day's recent fare and link; the recent fare alone; nothing → undefined", async () => {
    const schedule = generatedSchedule({ origin: "JFK", destination: "LAX", date: "2027-01-15" }, FETCHED_AT);
    const recent = { price: 161, airline: "AA", flightNumber: "117", departure: "2027-01-15T18:31", foundOn: null, link: "https://www.aviasales.com/search/x" };
    const source = { lowestFor: async () => recent, searchLink: () => "https://www.aviasales.com/search/JFK1501LAX1" };
    const day = (await faresForSchedule(schedule, madeUpFareTable(), source))!;
    assert.equal(isRouteFares(day), true);
    assert.equal(day.windows[1]?.scope, "month");
    assert.deepEqual(day.recent, recent);
    assert.equal(day.search, "https://www.aviasales.com/search/JFK1501LAX1");
    const other = generatedSchedule({ origin: "LAX", destination: "JFK", date: "2027-01-15" }, FETCHED_AT);
    const alone = (await faresForSchedule(other, madeUpFareTable(), source))!;
    assert.deepEqual(alone.windows, [null, null, null]);
    assert.equal(alone.recent?.price, 161);
    const nothing = { lowestFor: async () => null, searchLink: () => null };
    assert.equal(await faresForSchedule(other, madeUpFareTable(), nothing), undefined);
    const throwing = { lowestFor: async () => { throw new Error("down"); }, searchLink: () => null };
    const quiet = console.warn;
    console.warn = () => {};
    try {
      assert.equal((await faresForSchedule(schedule, madeUpFareTable(), throwing))?.recent, null);
    } finally {
      console.warn = quiet;
    }
  });

  test("the bundled table: twelve months, catalogue routes, every row FARE_ROW_LENGTH cells, JFK-LAX in every window", () => {
    assert.equal(FARE_TABLE.source, "bts-db1c");
    const [fy, fm] = FARE_TABLE.from.split("-").map(Number) as [number, number];
    const [ty, tm] = FARE_TABLE.to.split("-").map(Number) as [number, number];
    assert.equal((ty - fy) * 12 + (tm - fm) + 1, 12);
    const routes = Object.keys(FARE_TABLE.routes);
    assert.ok(routes.length >= 1000, `${routes.length} routes`);
    for (const route of routes) {
      assert.match(route, /^[A-Z]{3}-[A-Z]{3}$/);
      const row = FARE_TABLE.routes[route]!;
      assert.equal(row.length, FARE_ROW_LENGTH);
      for (const cell of row) if (cell) assert.ok(cell[0] > 0 && cell[1] <= cell[2] && cell[2] <= cell[3], `${route} ${String(cell)}`);
    }
    for (let month = 1; month <= 12; month++) {
      const fares = routeFares(FARE_TABLE, "JFK", "LAX", month)!;
      assert.ok(fares.windows.every((b) => b && b.scope === "month"), `JFK-LAX month ${month}`);
      assert.ok(fares.windows[0]!.median > fares.windows[2]!.median, "booking late costs more on JFK-LAX");
    }
  });
});

// ── Airport weather (NWS, Open-Meteo) ───────────────────────────────────────

group("weather", () => {
  const NWS_HOURLY = {
    properties: {
      updateTime: "2026-12-03T01:08:21+00:00",
      periods: [
        { startTime: "2026-12-04T23:00:00-05:00", temperature: 40, temperatureUnit: "F", windSpeed: "5 mph", windDirection: "W", shortForecast: "Mostly Cloudy", probabilityOfPrecipitation: { value: 10 } },
        { startTime: "2026-12-05T00:00:00-05:00", temperature: 5, temperatureUnit: "C", windSpeed: "10 to 15 mph", windDirection: "NW", shortForecast: "Chance Rain Showers", probabilityOfPrecipitation: { value: 40 } },
        { startTime: "2026-12-05T01:00:00-05:00", temperature: 39, temperatureUnit: "F", windSpeed: "0 mph", windDirection: "", shortForecast: "Clear", probabilityOfPrecipitation: { value: null } },
        { startTime: "not a time", temperature: 39 },
        { startTime: "2026-12-07T01:00:00-05:00", temperature: 30, temperatureUnit: "F", windSpeed: "3 mph", windDirection: "S", shortForecast: "Sunny" },
      ],
    },
  };
  // 05:00Z/PT2H covers 00:00-01:59 local (UTC-5); 37.04 km/h = 23 mph.
  const NWS_GRID = { properties: { windGust: { uom: "wmoUnit:km_h-1", values: [{ validTime: "2026-12-05T05:00:00+00:00/PT2H", value: 37.04 }, { validTime: "bad", value: 99 }] } } };
  const OPEN_METEO = {
    hourly: {
      time: ["2026-12-05T13:00", "2026-12-05T14:00", "2026-12-06T09:00", "bad"],
      temperature_2m: [50.4, 49.6, null, 40],
      weather_code: [61, 95, 3, 0],
      wind_speed_10m: [12.2, 18, 4, 1],
      wind_direction_10m: [315, 180, 90, 0],
      wind_gusts_10m: [25.1, 0, 6, 2],
      precipitation_probability: [70, 90, null, 0],
    },
  };

  test("parseNws: local hours, °C converted, the top of a wind range, gusts from the raw grid, bad periods skipped", () => {
    const w = parseNws("JFK", NWS_HOURLY, NWS_GRID);
    assert.equal(w.source, "nws");
    assert.equal(w.issuedAt, "2026-12-03T01:08:21+00:00");
    assert.deepEqual(w.hours.map((h) => h.time), ["2026-12-04T23:00", "2026-12-05T00:00", "2026-12-05T01:00", "2026-12-07T01:00"]);
    const [late, midnight, one] = w.hours;
    assert.deepEqual(late, { time: "2026-12-04T23:00", condition: "Mostly cloudy", tempF: 40, windMph: 5, windFrom: "W", gustMph: null, precipPct: 10 });
    assert.equal(midnight!.tempF, 41);
    assert.equal(midnight!.windMph, 15);
    assert.equal(midnight!.gustMph, 23);
    assert.equal(midnight!.condition, "Chance rain showers");
    assert.equal(one!.gustMph, 23);
    assert.equal(one!.windFrom, null);
    assert.equal(one!.precipPct, null);
    assert.throws(() => parseNws("JFK", { properties: { periods: [] } }, null));
    // Without the raw grid the forecast stands, with no gusts.
    assert.ok(parseNws("JFK", NWS_HOURLY, null).hours.every((h) => h.gustMph === null));
  });

  test("isoDurationMs: NWS durations", () => {
    assert.equal(isoDurationMs("PT1H"), 3_600_000);
    assert.equal(isoDurationMs("P1DT6H"), 30 * 3_600_000);
    assert.equal(isoDurationMs("P2D"), 48 * 3_600_000);
    assert.equal(isoDurationMs("nonsense"), 0);
  });

  test("parseOpenMeteo: WMO codes in words, compass points, missing values skipped or null", () => {
    const w = parseOpenMeteo("LHR", OPEN_METEO, "2026-12-03T06:00:00.000Z");
    assert.equal(w.source, "open-meteo");
    assert.equal(w.issuedAt, "2026-12-03T06:00:00.000Z");
    assert.deepEqual(w.hours, [
      { time: "2026-12-05T13:00", condition: "Light rain", tempF: 50, windMph: 12, windFrom: "NW", gustMph: 25, precipPct: 70 },
      { time: "2026-12-05T14:00", condition: "Thunderstorms", tempF: 50, windMph: 18, windFrom: "S", gustMph: null, precipPct: 90 },
    ]);
    assert.throws(() => parseOpenMeteo("LHR", {}, ""));
  });

  test("weatherForAirports: NWS for US airports, Open-Meteo abroad, cut to the day and the next, kept per process", async () => {
    clearWeatherCache();
    const calls: string[] = [];
    const fake = async (url: string) => {
      calls.push(url);
      const body = url.includes("/points/") ? { properties: { gridId: "OKX", gridX: 42, gridY: 40 } } : url.endsWith("/forecast/hourly") ? NWS_HOURLY : url.includes("/gridpoints/") ? NWS_GRID : OPEN_METEO;
      return new Response(JSON.stringify(body), { status: 200 });
    };
    const now = Date.parse("2026-12-03T06:00:00Z");
    const r = await weatherForAirports(["JFK", "LHR", "ZZZ"], "2026-12-05", now, fake);
    assert.deepEqual(r.JFK!.hours.map((h) => h.time), ["2026-12-05T00:00", "2026-12-05T01:00"]);
    assert.equal(r.LHR!.source, "open-meteo");
    assert.equal(r.LHR!.hours.length, 2);
    assert.equal(r.ZZZ, null);
    assert.equal(calls.filter((u) => u.startsWith("https://api.weather.gov/points/")).length, 1);
    assert.equal(calls.filter((u) => u.startsWith("https://api.open-meteo.com/")).length, 1);
    assert.ok(calls.every((u) => !u.includes("key=")), "no key in any call");
    const before = calls.length;
    await weatherForAirports(["JFK", "LHR"], "2026-12-06", now + 60_000, fake);
    assert.equal(calls.length, before, "a second request within 30 minutes is answered from memory");
    // A failure is null, kept only briefly.
    clearWeatherCache();
    const quiet = console.warn;
    console.warn = () => {};
    try {
      const down = async () => new Response("no", { status: 503 });
      assert.equal((await weatherForAirports(["DEN"], "2026-12-05", now, down)).DEN, null);
      let asked = 0;
      const up = async (url: string) => {
        asked++;
        return fake(url);
      };
      assert.equal((await weatherForAirports(["DEN"], "2026-12-05", now + 60_000, up)).DEN, null, "kept for a minute");
      assert.equal(asked, 0);
      assert.ok((await weatherForAirports(["DEN"], "2026-12-05", now + 6 * 60_000, up)).DEN);
    } finally {
      console.warn = quiet;
      clearWeatherCache();
    }
  });

  test("validateWeatherQuery: 1–4 catalogue airports, a date from yesterday to 8 days ahead", () => {
    const now = new Date("2026-12-03T12:00:00Z");
    assert.deepEqual(validateWeatherQuery({ airports: "jfk, LAX,JFK", date: "2026-12-05" }, now), { ok: true, query: { airports: ["JFK", "LAX"], date: "2026-12-05" } });
    for (const [airports, date] of [["", "2026-12-05"], ["JFK,LAX,DEN,ORD,ATL", "2026-12-05"], ["ZZZ", "2026-12-05"], ["JFK", "2026-12-12"], ["JFK", "2026-12-01"], ["JFK", "12/05/2026"]] as const) {
      assert.equal(validateWeatherQuery({ airports, date }, now).ok, false, `${airports} ${date}`);
    }
    assert.equal(validateWeatherQuery({ airports: "JFK", date: "2026-12-11" }, now).ok, true);
    assert.equal(MAX_AIRPORTS, 4);
  });

  test("GET /weather/day: 400 on a bad query; 200 with each airport (null where the source failed) and a short public cache", async () => {
    const bad = await app.request("/weather/day?airports=ZZZ&date=2026-12-05");
    assert.equal(bad.status, 400);
    assert.equal(bad.headers.get("Cache-Control"), "no-store");
    clearWeatherCache();
    const realFetch = globalThis.fetch;
    const quiet = console.warn;
    console.warn = () => {};
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("open-meteo")) return new Response("down", { status: 500 });
      const body = url.includes("/points/") ? { properties: { gridId: "OKX", gridX: 42, gridY: 40 } } : url.endsWith("/forecast/hourly") ? NWS_HOURLY : NWS_GRID;
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    try {
      const date = addDays(new Date().toISOString().slice(0, 10), 2);
      const res = await app.request(`/weather/day?airports=JFK,LHR&date=${date}`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as WeatherDayResponse;
      assert.equal(body.ok, true);
      assert.equal(body.airports!.JFK!.source, "nws");
      assert.equal(body.airports!.LHR, null);
      assert.equal(res.headers.get("Cache-Control"), "public, max-age=60");
    } finally {
      globalThis.fetch = realFetch;
      console.warn = quiet;
      clearWeatherCache();
    }
  });

  test("shared weather helpers: the hour a moment falls in, wind in words, compass points", () => {
    const w = parseOpenMeteo("LHR", OPEN_METEO, "");
    assert.equal(weatherAt(w, "2026-12-05", "13:45")?.condition, "Light rain");
    assert.equal(weatherAt(w, "2026-12-05", "15:10"), null);
    assert.equal(weatherAt(null, "2026-12-05", "13:00"), null);
    assert.equal(windText({ windMph: 3, windFrom: "N", gustMph: null }), "Light wind");
    assert.equal(windText({ windMph: 12, windFrom: "NW", gustMph: 25 }), "Wind NW 12 mph, gusts to 25");
    assert.equal(windText({ windMph: 12, windFrom: null, gustMph: 14 }), "Wind 12 mph");
    assert.equal(compassFrom(359), "N");
    assert.equal(compassFrom(225), "SW");
    assert.equal(compassFrom(null), null);
    assert.equal(compassWords("NW"), "North-west");
    assert.equal(compassWords("WSW"), "West-south-west");
    assert.equal(wmoCondition(2), "Partly cloudy");
    assert.match(weatherSourceLine("nws", "2026-12-03T06:01:48+00:00"), /^Forecast: US National Weather Service · updated Dec 3, 6:01 AM UTC$/);
  });
});

// ── Routes: no storage ──────────────────────────────────────────────────────

group("routes: no storage", () => {
  test("without DATA_FILE storage is none → 503 not_configured", async () => {
    delete process.env.DATA_FILE;
    assert.deepEqual(await json(await app.request("/health")), { ok: true, storage: "none" });
    const save = await post(JSON.stringify(fixture()));
    assert.equal(save.status, 503);
    assert.deepEqual(await json(save), { ok: false, storage: "none", error: "not_configured" });
    const list = await app.request("/responses", { headers: { "x-admin-key": ADMIN_KEY } });
    assert.equal(list.status, 503);
    assert.deepEqual(await json(list), { ok: false, storage: "none", responses: [], error: "not_configured" });
    const signup = await postSignup(JSON.stringify(signupFixture()));
    assert.equal(signup.status, 503);
    assert.deepEqual(await json(signup), { ok: false, storage: "none", error: "not_configured" });
    const signups = await app.request("/signups", { headers: { "x-admin-key": ADMIN_KEY } });
    assert.equal(signups.status, 503);
    assert.deepEqual(await json(signups), { ok: false, storage: "none", signups: [], error: "not_configured" });
    const feedback = await postFeedback(JSON.stringify(feedbackFixture()));
    assert.equal(feedback.status, 503);
    assert.deepEqual(await json(feedback), { ok: false, storage: "none", error: "not_configured" });
    const feedbackList = await app.request("/d-feedback", { headers: { "x-admin-key": ADMIN_KEY } });
    assert.equal(feedbackList.status, 503);
    assert.deepEqual(await json(feedbackList), { ok: false, storage: "none", feedback: [], error: "not_configured" });
  });

  test("without storage GET /flights/day still answers, from memory alone", async () => {
    routeDayCache.clear();
    const url = `/flights/day?from=JFK&to=LAX&date=${addDays(toISODate(new Date()), 12)}`;
    const first = await json(await app.request(url, { headers: FLIGHTS_IP }));
    assert.equal(first.ok, true);
    assert.equal(first.cached, false);
    const second = await json(await app.request(url, { headers: FLIGHTS_IP }));
    assert.equal(second.cached, true);
    assert.deepEqual(second.schedule, first.schedule);
  });
});

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  tempDir = await mkdtemp(join(tmpdir(), "preflight-backend-test-"));
  try {
    // Routes: configure the environment first, then import the app (it reads NODE_ENV at import time).
    process.env.NODE_ENV = "test";
    process.env.ADMIN_KEY = ADMIN_KEY;
    process.env.DATA_FILE = join(tempDir, "routes", "responses.json");
    process.env.RATE_LIMIT_PER_MINUTE = String(RATE_LIMIT);
    for (const name of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SECRET_KEY"]) {
      delete process.env[name];
    }
    // Never a live schedule provider: an exported key must not spend AeroDataBox units in the tests.
    for (const name of ["FLIGHT_PROVIDER", "AERODATABOX_API_KEY", "AERODATABOX_HOST", "FLIGHT_PROVIDER_ROUTE_DAYS_PER_HOUR"]) {
      delete process.env[name];
    }
    // Nor a live Travelpayouts call.
    for (const name of ["TRAVELPAYOUTS_TOKEN", "TRAVELPAYOUTS_MARKER"]) delete process.env[name];
    ({ app } = await import("../src/app"));

    const failed = await run();
    process.exitCode = failed > 0 ? 1 : 0;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
