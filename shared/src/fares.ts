/*
 * Version D's real fares (docs/REAL_DATA.md, "Status: fares"). Two sources, both shown as what they are, never
 * as a live price:
 *
 * - What travellers paid: the US DOT's Origin and Destination Survey (BTS DB1C, a 40% sample of every domestic
 *   ticket, published monthly). backend/scripts/fares precomputes, for each nonstop route between the catalogue's
 *   US airports, the middle half of the one-way fares paid (25th to 75th percentile, and the median), by how far
 *   ahead the ticket was bought (BTS's three purchase windows) and by month of travel. Award tickets (under
 *   MIN_FARE: taxes only) are left out; the survey does not record the cabin, so premium seats are in it, which is
 *   why the page shows the middle half rather than a minimum.
 * - The lowest fare seen recently for the day: the Aviasales Data API (Travelpayouts), a cache of fares found by
 *   Aviasales users' searches, kept 2 to 7 days. One fare for one flight, when anyone searched the day lately.
 *
 * Pure: no fetch, no Node APIs. The table stays on the server; a day carries its route's cells (RouteFares).
 */
const MONTH_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;

/** Fares below this many dollars are award tickets (the government's taxes only) and are left out. */
export const MIN_FARE = 25;
/** A cell needs this many tickets in the sample to be shown. */
export const MIN_TICKETS = 40;

/** BTS's purchase windows: within 21 days of the flight, 22 to 90 days ahead, 91 days or more. */
export type FareWindow = 0 | 1 | 2;
export const FARE_WINDOWS: readonly FareWindow[] = [0, 1, 2];

/** The purchase window a ticket bought `daysUntil` days before the flight falls in (BTS's 21AP, 2290, 91UP). */
export function fareWindowFor(daysUntil: number): FareWindow {
  if (!(daysUntil > 21)) return 0;
  return daysUntil <= 90 ? 1 : 2;
}

/** "booked within 3 weeks of the flight" … for the sentence "Travellers who booked … paid". */
export const FARE_WINDOW_WORDS: Readonly<Record<FareWindow, string>> = {
  0: "within 3 weeks of the flight",
  1: "3 weeks to 3 months ahead",
  2: "more than 3 months ahead",
};

/** One cell of the table: tickets in the sample, then the 25th, 50th and 75th percentile fares, whole dollars. */
export type FareCell = readonly [tickets: number, p25: number, p50: number, p75: number];

/**
 * Where a route's cells sit in its row: 0 every ticket; 1–3 by purchase window (all months); then by month of
 * travel and window, 4 + 3 × (month − 1) + window. An empty cell is 0.
 */
export const FARE_ROW_LENGTH = 40;
export function fareCellIndex(window: FareWindow | null, month: number | null): number {
  if (window === null) return 0;
  if (month === null) return 1 + window;
  return 4 + 3 * (month - 1) + window;
}

export interface FareTable {
  source: "bts-db1c";
  /** "YYYY-MM": the first and last months of travel in the table. */
  from: string;
  to: string;
  minFare: number;
  /** Directional routes between catalogue airports, "JFK-LAX" → FARE_ROW_LENGTH cells. */
  routes: Record<string, ReadonlyArray<FareCell | 0>>;
}

/** A band as the page shows it: the middle half and the median of what travellers paid. */
export interface FareBand {
  tickets: number;
  low: number;
  median: number;
  high: number;
  /** "month": tickets for this month of travel; "year": the whole table's period (the month had too few). */
  scope: "month" | "year";
}

/** The lowest fare Aviasales users found lately for the day, nonstop, one way. */
export interface RecentFare {
  price: number;
  /** The operating airline's IATA code and the flight number, as Aviasales gives them. */
  airline: string;
  flightNumber: string;
  /** Local departure, "YYYY-MM-DDTHH:MM". */
  departure: string;
  /** "YYYY-MM-DD": when it was found, when Aviasales says. */
  foundOn: string | null;
  /** The Aviasales search for the day, with our partner marker. */
  link: string;
}

/** What a route-day carries: its route's bands for the day's month of travel, and the recent fare when there is one. */
export interface RouteFares {
  source: "bts-db1c";
  from: string;
  to: string;
  route: string;
  /** Month of travel, 1–12. */
  month: number;
  /** By purchase window (FareWindow); null where the sample is too small even over the year. */
  windows: [FareBand | null, FareBand | null, FareBand | null];
  recent: RecentFare | null;
  /** The Aviasales search for the day with our partner marker, when the API has the keys; else null. */
  search: string | null;
}

/** "JFK-LAX". */
export function fareRouteKey(origin: string, destination: string): string {
  return `${origin.trim().toUpperCase()}-${destination.trim().toUpperCase()}`;
}

function bandOf(cell: FareCell | 0 | undefined, scope: FareBand["scope"]): FareBand | null {
  if (!cell || cell[0] < MIN_TICKETS) return null;
  const [tickets, low, median, high] = cell;
  return { tickets, low, median, high, scope };
}

/**
 * The route's bands for travel in `month` (1–12): each window's month cell when it has MIN_TICKETS, else the
 * window over the table's year; null when the table has no such nonstop route, or none of its cells do.
 */
export function routeFares(table: FareTable, origin: string, destination: string, month: number): RouteFares | null {
  const route = fareRouteKey(origin, destination);
  const row = table.routes[route];
  if (!row || !(month >= 1 && month <= 12)) return null;
  const windows = FARE_WINDOWS.map((w) => bandOf(row[fareCellIndex(w, month)], "month") ?? bandOf(row[fareCellIndex(w, null)], "year")) as RouteFares["windows"];
  if (windows.every((b) => b === null)) return null;
  return { source: "bts-db1c", from: table.from, to: table.to, route, month, windows, recent: null, search: null };
}

/** The band for a ticket bought `daysUntil` days ahead, or null. */
export function fareBandFor(fares: RouteFares | null | undefined, daysUntil: number): FareBand | null {
  return fares?.windows[fareWindowFor(daysUntil)] ?? null;
}

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** "Sep 2025–Aug 2026". */
export function farePeriod(from: string, to: string): string {
  const label = (m: string) => {
    const x = MONTH.exec(m);
    return x ? `${MONTH_LONG[Number(x[2]) - 1].slice(0, 3)} ${x[1]}` : m;
  };
  return from === to ? label(from) : `${label(from)}–${label(to)}`;
}

/**
 * Where the band comes from, for the line under it: "US DOT ticket survey, December 2025" for a month cell
 * (the table's month of that name), "US DOT ticket survey, Sep 2025–Aug 2026" for the year.
 */
export function fareBandSource(fares: RouteFares, band: FareBand): string {
  if (band.scope === "year") return `US DOT ticket survey, ${farePeriod(fares.from, fares.to)}`;
  const [fy, fm] = fares.from.split("-").map(Number) as [number, number];
  const year = fares.month >= fm ? fy : fy + 1;
  return `US DOT ticket survey, ${MONTH_LONG[fares.month - 1]} ${year}`;
}

/** "$222–$377". */
export function fareRangeText(band: FareBand): string {
  return `$${band.low}–$${band.high}`;
}

/** The sentence under the range: who paid it. */
export function fareBandWords(fares: RouteFares, band: FareBand, daysUntil: number): string {
  const window = FARE_WINDOW_WORDS[fareWindowFor(daysUntil)];
  const when = band.scope === "month" ? ` for ${MONTH_LONG[fares.month - 1]} travel` : "";
  return `Half of travellers who booked this nonstop ${window}${when} paid between these, one way; the typical fare was $${band.median}.`;
}

/** How the band is worked out, for a footnote. */
export const FARE_BAND_DEFINITION =
  "The middle half of one-way fares paid on this nonstop route, taxes included, from the US DOT's 40% sample of domestic tickets. Award tickets are left out; the survey does not record the cabin.";

/** "AA 117". */
export function recentFareFlight(recent: RecentFare): string {
  return `${recent.airline} ${recent.flightNumber}`;
}

function isBand(value: unknown): value is FareBand {
  if (!value || typeof value !== "object") return false;
  const b = value as Record<string, unknown>;
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  return num(b.tickets) && num(b.low) && num(b.median) && num(b.high) && (b.scope === "month" || b.scope === "year");
}

function isRecent(value: unknown): value is RecentFare {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.price === "number" &&
    r.price > 0 &&
    typeof r.airline === "string" &&
    typeof r.flightNumber === "string" &&
    typeof r.departure === "string" &&
    (r.foundOn === null || typeof r.foundOn === "string") &&
    typeof r.link === "string" &&
    r.link.startsWith("https://")
  );
}

/** A RouteFares as the browser receives it, checked field by field (an older API sends none). */
export function isRouteFares(value: unknown): value is RouteFares {
  if (!value || typeof value !== "object") return false;
  const f = value as Record<string, unknown>;
  return (
    f.source === "bts-db1c" &&
    typeof f.from === "string" &&
    typeof f.to === "string" &&
    typeof f.route === "string" &&
    typeof f.month === "number" &&
    Array.isArray(f.windows) &&
    f.windows.length === 3 &&
    f.windows.every((b) => b === null || isBand(b)) &&
    (f.recent === null || isRecent(f.recent)) &&
    (f.search === null || (typeof f.search === "string" && f.search.startsWith("https://")))
  );
}
